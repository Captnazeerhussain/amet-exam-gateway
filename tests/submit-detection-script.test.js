import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

import { createProctorBackendServer } from '../server/proctor-backend.js';

const source = fs.readFileSync(new URL('../apps-script/Code.gs', import.meta.url), 'utf8');

/** Load Code.gs with in-memory stand-ins for the Google services it uses. */
function loadScript() {
  const sheets = new Map();
  const triggers = [];
  const logs = [];
  let now = Date.parse('2026-11-29T08:00:00Z');
  const makeSheet = () => {
    const rows = [];
    return {
      rows,
      appendRow(row) {
        // Real Sheets stores a leading apostrophe as "this is text" and does not return it.
        rows.push(row.map((v) => (typeof v === 'string' ? v.replace(/^'/, '') : v)));
      },
      setFrozenRows() {},
      getLastRow: () => rows.length,
      getRange: (r, c, count, width) => ({
        getValues: () => rows.slice(r - 1, r - 1 + count).map((x) => x.slice(c - 1, c - 1 + width)),
        setValues: (values) => {
          values.forEach((rowValues, rowIndex) => {
            const target = r - 1 + rowIndex;
            if (!rows[target]) {
              rows[target] = [];
            }
            rowValues.forEach((value, colIndex) => {
              rows[target][c - 1 + colIndex] = value;
            });
          });
        },
      }),
    };
  };
  const spreadsheet = {
    getSheetByName: (name) => sheets.get(name) || null,
    insertSheet(name) {
      sheets.set(name, makeSheet());
      return sheets.get(name);
    },
  };
  class FakeDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
  }
  const context = {
    Date: FakeDate,
    SpreadsheetApp: { getActiveSpreadsheet: () => spreadsheet, flush() {} },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    ContentService: {
      MimeType: { JSON: 'json' },
      createTextOutput: (text) => ({ setMimeType: () => JSON.parse(text) }),
    },
    ScriptApp: {
      getProjectTriggers: () => triggers.map((name) => ({ getHandlerFunction: () => name })),
      newTrigger: (name) => ({
        forSpreadsheet: () => ({ onFormSubmit: () => ({ create: () => triggers.push(name) }) }),
      }),
    },
    Logger: { log: (message) => logs.push(message) },
  };
  vm.runInNewContext(source, context);
  const get = (parameter) => context.doGet({ parameter });
  return {
    context,
    sheets,
    triggers,
    logs,
    advance: (ms) => {
      now += ms;
    },
    claim: (rollId, sessionId, extra = {}) =>
      get({ action: 'claim', rollId, sessionId, examTitle: 'Trial', ...extra }),
    status: (rollId, sessionId) => get({ action: 'status', rollId, sessionId }),
    submit: (namedValues) => context.onExamFormSubmit({ namedValues }),
    post: (body) => context.doPost({ postData: { contents: JSON.stringify(body) } }),
  };
}

test('installSubmitTrigger creates exactly one form-submit trigger', () => {
  const script = loadScript();
  script.context.installSubmitTrigger();
  script.context.installSubmitTrigger();
  assert.deepEqual(script.triggers, ['onExamFormSubmit']);
});

test('status turns to submitted after that roll submits the form', () => {
  const script = loadScript();
  script.claim('261NS1A1401', 's1');
  assert.equal(script.status('261NS1A1401', 's1').submitted, false);
  script.advance(60000);
  script.submit({ Name: ['Riya'], 'REG Number': ['261ns1a 14-01'] });
  assert.equal(script.status('261NS1A1401', 's1').submitted, true);
});

test('common spellings of the roll number question are recognised', () => {
  for (const title of ['Roll No', 'Reg. No.', 'Register Number', 'Registration Number *', 'Your Roll Number:']) {
    const script = loadScript();
    script.claim('R-01', 's1');
    script.submit({ [title]: ['R01'] });
    assert.equal(script.status('R-01', 's1').submitted, true, title);
  }
});

test('exam questions that mention roll or register are not read as roll numbers', () => {
  const script = loadScript();
  script.claim('R-01', 's1');
  script.submit({
    'What reduces the roll of a ship?': ['R01'],
    'The register tonnage number of a vessel is': ['R01'],
  });
  assert.equal(script.status('R-01', 's1').submitted, false);
  assert.match(script.logs.join(' '), /roll number question/i);
});

test('another roll submitting does not close this exam', () => {
  const script = loadScript();
  script.claim('R-01', 's1');
  script.submit({ 'REG Number': ['R-02'] });
  assert.equal(script.status('R-01', 's1').submitted, false);
});

test('a leading zero in a roll number is kept', () => {
  const script = loadScript();
  script.claim('0012', 's1');
  script.submit({ 'Roll No': ['12'] });
  assert.equal(script.status('0012', 's1').submitted, false);
  script.submit({ 'Roll No': ['0012'] });
  assert.equal(script.status('0012', 's1').submitted, true);
});

test('status is never submitted for a session that did not claim that roll', () => {
  const script = loadScript();
  script.claim('R-01', 's1');
  script.submit({ 'Roll No': ['R-01'] });
  assert.equal(script.status('R-01', 'other').submitted, false);
  assert.equal(script.status('R-02', 's1').submitted, false);
  assert.equal(script.status('R-01', '').submitted, false);
});

test('a submission older than the claim does not count', () => {
  const script = loadScript();
  script.claim('R-09', 'warmup');
  script.submit({ 'Roll No': ['R-01'] });
  script.advance(60000);
  // Written directly: the claim request itself now refuses a roll that has submitted.
  script.sheets.get('Proctor_Claims').appendRow([new script.context.Date().toISOString(), 'R-01', 'Trial', 's1', 'CLAIM']);
  assert.equal(script.status('R-01', 's1').submitted, false);
});

test('a roll that has submitted cannot claim again, even with the resume key', () => {
  const script = loadScript();
  script.claim('R-01', 's1');
  script.submit({ 'Roll No': ['r01'] });
  const again = script.claim('R-01', 's2', { resume: '1' });
  assert.equal(again.allowed, false);
  assert.equal(again.reason, 'FORM_ALREADY_SUBMITTED');
});

test('a Google sign-in pause is logged as information and never promoted to a violation', () => {
  const script = loadScript();
  const session = { sessionId: 's1', rollId: 'R-01', examTitle: 'Trial', studentName: 'Riya' };
  script.post({ ...session, eventType: 'START', reason: 'INVIGILATOR_RESUME', strikes: 0 });

  // MailApp/Session/Cache are deliberately absent from this sandbox: an alert attempt would throw.
  script.post({ ...session, eventType: 'GOOGLE_SIGNIN', strikes: 0, attempts: 1, graceSeconds: 90 });

  const events = script.sheets.get('Proctor_Events').rows;
  assert.equal(events.at(-1)[6], 'GOOGLE_SIGNIN', 'the detour is recorded for the invigilator');
  assert.equal(events.at(-1)[7], 0, 'the detour carries no strikes');

  const summary = script.sheets.get('Proctor_Summary').rows.at(-1);
  assert.equal(summary[7], 0, 'no strike is added');
  assert.equal(summary[8], 'NO', 'the pause must not lock the candidate out');
  assert.equal(summary[9], 'INVIGILATOR_RESUME', 'LatestReason still names the real last reason');
});

test('the local backend answers status the same way', async () => {
  const backend = createProctorBackendServer();
  await new Promise((resolve) => backend.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${backend.server.address().port}/api`;
  const get = async (query) => (await fetch(`${base}/webhook?${query}`)).json();
  try {
    await get('action=claim&rollId=R-01&examTitle=T&sessionId=s1');
    assert.equal((await get('action=status&rollId=R-01&sessionId=s1')).submitted, false);
    await fetch(`${base}/submit`, { method: 'POST', body: JSON.stringify({ rollId: 'r01' }) });
    assert.equal((await get('action=status&rollId=R-01&sessionId=s1')).submitted, true);
    assert.equal((await get('action=status&rollId=R-01&sessionId=zz')).submitted, false);
    const again = await get('action=claim&rollId=R-01&examTitle=T&sessionId=s2&resume=1');
    assert.equal(again.reason, 'FORM_ALREADY_SUBMITTED');
  } finally {
    backend.server.close();
  }
});
