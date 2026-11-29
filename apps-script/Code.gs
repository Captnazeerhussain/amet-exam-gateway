/**
 * Run this helper once inside the Apps Script editor to authorize MailApp
 * before deploying as a Web App so background doPost() email alerts succeed.
 */
function authorizeEmailAlerts() {
  MailApp.getRemainingDailyQuota();
  Logger.log('Email alerts authorized for ' + Session.getEffectiveUser().getEmail());
}

/**
 * Neutralize spreadsheet formula injection (CWE-1236) on untrusted text cells.
 * @param {*} val
 * @return {string}
 */
function sanitizeSheetText_(val) {
  const text = String(val === undefined || val === null ? '' : val);
  if (/^[=+\-@\t\r]/.test(text)) {
    return "'" + text;
  }
  return text;
}

/**
 * Coerce a numeric input to a non-negative integer, returning 0 on NaN/Infinity.
 * @param {*} v
 * @return {number}
 */
function toSafeInt_(v) {
  var n = Number(v);
  return isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

/**
 * Ensure a sheet exists in the spreadsheet and has its header row on row 1.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {string} name
 * @param {string[]} headers
 * @return {GoogleAppsScript.Spreadsheet.Sheet}
 */
function ensureSheet_(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

const STRIKE_ALERT_THROTTLE_SEC_ = 60;
const LOCKOUT_ALERT_THROTTLE_SEC_ = 600;
const MAX_ALERT_EMAILS_PER_HOUR_ = 60;
// Informational rows: logged to the sheets, never e-mailed and never promoted to LatestReason.
// GOOGLE_SIGNIN marks an exempt Google sign-in pause, so it must not look like a violation.
const INFORMATIONAL_EVENTS_ = ['HEARTBEAT', 'GOOGLE_SIGNIN'];

/**
 * @param {string} rawEventType unsanitized event type from the payload
 * @return {boolean} true when the event is informational rather than a violation
 */
function isInformationalEvent_(rawEventType) {
  return INFORMATIONAL_EVENTS_.indexOf(String(rawEventType || '')) !== -1;
}

/**
 * Enforce a global hourly e-mail budget so forged webhook traffic cannot exhaust
 * the MailApp daily quota and hide genuine alerts.
 * @param {GoogleAppsScript.Cache.Cache} cache
 * @return {boolean} true when another e-mail may be sent this hour.
 */
function takeAlertBudget_(cache) {
  const hourKey = 'alert_budget_' + new Date().toISOString().slice(0, 13);
  const used = toSafeInt_(cache.get(hourKey));
  if (used >= MAX_ALERT_EMAILS_PER_HOUR_) {
    return false;
  }
  cache.put(hourKey, String(used + 1), 3700);
  return true;
}

/**
 * Send a throttled examiner email alert for STRIKE (1/min/session) or LOCKOUT (1/10min/session).
 * @param {Object} payload
 */
function notifyExaminer_(payload) {
  const eventType = String(payload.eventType || '');
  if (eventType !== 'STRIKE' && eventType !== 'LOCKOUT') {
    return;
  }

  const recipient = Session.getEffectiveUser().getEmail();
  if (!recipient) {
    return;
  }

  const sessionId = String(payload.sessionId || '');
  const rollId = String(payload.rollId || 'UNKNOWN');
  const studentName = String(payload.studentName || 'Unknown Student');
  const cache = CacheService.getScriptCache();
  const cacheKey = ('alert_' + eventType + '_' + sessionId + '_' + rollId).slice(0, 200);

  if (cache.get(cacheKey)) {
    return;
  }
  cache.put(
    cacheKey,
    '1',
    eventType === 'LOCKOUT' ? LOCKOUT_ALERT_THROTTLE_SEC_ : STRIKE_ALERT_THROTTLE_SEC_
  );
  if (!takeAlertBudget_(cache)) {
    Logger.log('Hourly alert e-mail budget exhausted; alert logged to sheet only.');
    return;
  }

  const subject = '[MALPRACTICE ALERT] ' + studentName + ' (' + rollId + ') - ' + eventType;
  const lines = [
    'Automated Exam Proctor Alert',
    '============================',
    'Event Type: ' + eventType,
    'Exam Title: ' + String(payload.examTitle || ''),
    'Student: ' + studentName + ' (' + rollId + ')',
    'Device Type: ' + String(payload.deviceType || ''),
    'Reason: ' + String(payload.reason || ''),
    'Strikes: ' + String(payload.strikes ?? 0),
    'Locked Out: ' + (payload.locked ? 'YES' : 'NO'),
    'Camera OK: ' + String(payload.cameraOk ?? ''),
    'Mic Spikes: ' + String(payload.micSpikes ?? 0),
    'Timestamp: ' + String(payload.timestamp || new Date().toISOString()),
    'Session ID: ' + sessionId,
  ];

  const emailOptions = {};
  if (payload.snapshotBase64 && typeof payload.snapshotBase64 === 'string') {
    try {
      const b64Data = payload.snapshotBase64
        .replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '')
        .trim();
      if (b64Data) {
        const safeRoll = rollId.replace(/[^a-zA-Z0-9_-]/g, '_');
        const blob = Utilities.newBlob(
          Utilities.base64Decode(b64Data),
          'image/jpeg',
          'malpractice-' + safeRoll + '.jpg'
        );
        emailOptions.attachments = [blob];
      }
    } catch (blobErr) {
      Logger.log('Snapshot decode failed: ' + blobErr);
    }
  }

  try {
    if (emailOptions.attachments) {
      MailApp.sendEmail(recipient, subject, lines.join('\n'), emailOptions);
    } else {
      MailApp.sendEmail(recipient, subject, lines.join('\n'));
    }
  } catch (err) {
    Logger.log('MailApp.sendEmail failed: ' + err);
  }
}

/**
 * Return true when a roll number already has a claim or summary row for this exam.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {string} rollId
 * @param {string} examTitle
 * @return {boolean}
 */
function isRollAlreadyClaimed_(ss, rollId, examTitle) {
  const checks = [
    { name: 'Proctor_Claims', rollCol: 1, titleCol: 2, width: 5 },
    { name: 'Proctor_Summary', rollCol: 0, titleCol: 2, width: 11 },
  ];
  for (let c = 0; c < checks.length; c += 1) {
    const sheet = ss.getSheetByName(checks[c].name);
    if (!sheet || sheet.getLastRow() < 2) {
      continue;
    }
    const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, checks[c].width).getValues();
    for (let i = 0; i < rows.length; i += 1) {
      if (
        sanitizeSheetText_(String(rows[i][checks[c].rollCol] || '').trim()) === rollId &&
        sanitizeSheetText_(String(rows[i][checks[c].titleCol] || '').trim()) === examTitle
      ) {
        return true;
      }
    }
  }
  return false;
}

function isRollAlreadySubmitted_(ss, rollId, examTitle) {
  const sheet = ss.getSheetByName('Proctor_Events');
  if (!sheet || sheet.getLastRow() < 2) {
    return false;
  }
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 7).getValues();
  for (let i = 0; i < rows.length; i += 1) {
    if (
      sanitizeSheetText_(String(rows[i][2] || '').trim()) === rollId &&
      sanitizeSheetText_(String(rows[i][4] || '').trim()) === examTitle &&
      String(rows[i][6] || '').trim() === 'SUBMITTED'
    ) {
      return true;
    }
  }
  return false;
}

// The whole question title must be a roll-number label, so exam questions that merely
// mention "roll" or "register" are never read as one.
const ROLL_QUESTION_RE_ = /^\s*((your|candidate|student|university)\s+)?(reg(d|ister|istration)?|roll)\.?\s*(number|num|no\.?|id)\s*[*:]*\s*$/i;

/**
 * Compare roll numbers the way the class list does: ignore case, spaces and - _ / .
 * @param {*} val
 * @return {string}
 */
function normalizeRoll_(val) {
  return String(val === undefined || val === null ? '' : val)
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[\s\-_\/.']+/g, '');
}

/**
 * Run this once in the Apps Script editor so every form submission is noted and the
 * exam page can close itself. Running it again changes nothing.
 */
function installSubmitTrigger() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ensureSheet_(ss, 'Proctor_Submissions', ['SubmittedAt', 'RollID']);
  const installed = ScriptApp.getProjectTriggers().some(function (trigger) {
    return trigger.getHandlerFunction() === 'onExamFormSubmit';
  });
  if (!installed) {
    ScriptApp.newTrigger('onExamFormSubmit').forSpreadsheet(ss).onFormSubmit().create();
  }
  Logger.log('Submission trigger is installed.');
}

/**
 * Installable on-form-submit trigger: note which roll number has just submitted.
 * @param {GoogleAppsScript.Events.SheetsOnFormSubmit} e
 */
function onExamFormSubmit(e) {
  const answers = (e && e.namedValues) || {};
  const titles = Object.keys(answers).filter(function (title) {
    return ROLL_QUESTION_RE_.test(title);
  });
  let rollId = '';
  for (let i = 0; i < titles.length && !rollId; i += 1) {
    rollId = normalizeRoll_([].concat(answers[titles[i]])[0]);
  }
  if (!rollId) {
    Logger.log('No answered roll number question found (for example "REG Number" or "Roll No").');
    return;
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = ensureSheet_(SpreadsheetApp.getActiveSpreadsheet(), 'Proctor_Submissions', [
      'SubmittedAt',
      'RollID',
    ]);
    // The leading apostrophe keeps the roll as text, so leading zeros survive.
    sheet.appendRow([new Date().toISOString(), "'" + rollId]);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
}

/**
 * Return true when the roll number submitted the form at or after the given time.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {string} rollId
 * @param {number} sinceMs
 * @return {boolean}
 */
function hasSubmissionSince_(ss, rollId, sinceMs) {
  const sheet = ss.getSheetByName('Proctor_Submissions');
  const wanted = normalizeRoll_(rollId);
  if (!wanted || !sheet || sheet.getLastRow() < 2) {
    return false;
  }
  return sheet
    .getRange(2, 1, sheet.getLastRow() - 1, 2)
    .getValues()
    .some(function (row) {
      return normalizeRoll_(row[1]) === wanted && new Date(row[0]).getTime() >= sinceMs;
    });
}

/**
 * Return true when this session claimed this roll and the form was submitted afterwards.
 * Both times come from Google's clock.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {string} rollId
 * @param {string} sessionId
 * @return {boolean}
 */
function isSessionSubmitted_(ss, rollId, sessionId) {
  const claims = ss.getSheetByName('Proctor_Claims');
  const wanted = normalizeRoll_(rollId);
  if (!wanted || !sessionId || !claims || claims.getLastRow() < 2) {
    return false;
  }
  const rows = claims.getRange(2, 1, claims.getLastRow() - 1, 4).getValues();
  for (let i = 0; i < rows.length; i += 1) {
    if (String(rows[i][3]) === sessionId && normalizeRoll_(rows[i][1]) === wanted) {
      return hasSubmissionSince_(ss, wanted, new Date(rows[i][0]).getTime());
    }
  }
  return false;
}

/**
 * GET ?action=status&rollId=...&sessionId=... answers {submitted} and writes nothing.
 * Atomic single-use claim via GET ?action=claim&rollId=...&examTitle=...&sessionId=...[&resume=1]
 * The claim is recorded in Proctor_Claims under the script lock, so two devices racing
 * with the same roll number cannot both be admitted. resume=1 is sent only after the
 * invigilator entered the Teacher Unlock Key on the student device; it is logged as RESUME.
 * To free a roll number manually, delete its rows from Proctor_Submissions, Proctor_Claims,
 * Proctor_Summary and Proctor_Events.
 * @param {GoogleAppsScript.Events.DoGet} e
 */
function doGet(e) {
  const params = (e && e.parameter) || {};
  if (params.action === 'status') {
    const submitted = isSessionSubmitted_(
      SpreadsheetApp.getActiveSpreadsheet(),
      String(params.rollId || '').trim(),
      sanitizeSheetText_(String(params.sessionId || '').trim())
    );
    return ContentService.createTextOutput(
      JSON.stringify({ ok: true, submitted: submitted })
    ).setMimeType(ContentService.MimeType.JSON);
  }
  if (params.action !== 'claim') {
    return ContentService.createTextOutput(JSON.stringify({ ok: true })).setMimeType(
      ContentService.MimeType.JSON
    );
  }

  const rollId = sanitizeSheetText_(String(params.rollId || '').trim());
  const examTitle = sanitizeSheetText_(String(params.examTitle || '').trim());
  const sessionId = sanitizeSheetText_(String(params.sessionId || '').trim());
  const isResume = params.resume === '1';
  if (!rollId || !examTitle) {
    return ContentService.createTextOutput(
      JSON.stringify({ ok: false, allowed: false, reason: 'MISSING_PARAMS' })
    ).setMimeType(ContentService.MimeType.JSON);
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    if (isRollAlreadySubmitted_(ss, rollId, examTitle) || hasSubmissionSince_(ss, rollId, 0)) {
      return ContentService.createTextOutput(
        JSON.stringify({ ok: false, allowed: false, reason: 'FORM_ALREADY_SUBMITTED' })
      ).setMimeType(ContentService.MimeType.JSON);
    }
    if (!isResume && isRollAlreadyClaimed_(ss, rollId, examTitle)) {
      return ContentService.createTextOutput(
        JSON.stringify({ ok: false, allowed: false, reason: 'KEY_ALREADY_USED' })
      ).setMimeType(ContentService.MimeType.JSON);
    }
    const claimsSheet = ensureSheet_(ss, 'Proctor_Claims', [
      'ClaimedAt',
      'RollID',
      'ExamTitle',
      'SessionID',
      'ClaimType',
    ]);
    claimsSheet.appendRow([
      new Date().toISOString(),
      rollId,
      examTitle,
      sessionId,
      isResume ? 'RESUME' : 'CLAIM',
    ]);
    SpreadsheetApp.flush();
    return ContentService.createTextOutput(
      JSON.stringify({ ok: true, allowed: true })
    ).setMimeType(ContentService.MimeType.JSON);
  } finally {
    lock.releaseLock();
  }
}

/**
 * HTTP POST webhook endpoint receiving proctor telemetry events.
 * @param {GoogleAppsScript.Events.DoPost} e
 */
function doPost(e) {
  let data;
  try {
    const raw = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Invalid JSON payload');
    }
  } catch (parseErr) {
    return ContentService.createTextOutput(
      JSON.stringify({ ok: false, error: 'INVALID_JSON' })
    ).setMimeType(ContentService.MimeType.JSON);
  }

  const rawTimestamp = String(data.timestamp || new Date().toISOString());
  const rawSessionId = String(data.sessionId || '').trim();
  const rawRollId = String(data.rollId || '').trim();
  const rawStudentName = String(data.studentName || '').trim();
  const rawExamTitle = String(data.examTitle || '').trim();
  const rawDeviceType = String(data.deviceType || '');
  const rawEventType = String(data.eventType || '');
  const rawReason = String(data.reason || '');

  const timestamp = sanitizeSheetText_(rawTimestamp);
  const sessionId = sanitizeSheetText_(rawSessionId);
  const rollId = sanitizeSheetText_(rawRollId);
  const studentName = sanitizeSheetText_(rawStudentName);
  const examTitle = sanitizeSheetText_(rawExamTitle);
  const deviceType = sanitizeSheetText_(rawDeviceType);
  const eventType = sanitizeSheetText_(rawEventType);
  const reason = sanitizeSheetText_(rawReason);

  const strikes = toSafeInt_(data.strikes);
  const locked = Boolean(data.locked);
  const cameraOk = data.cameraOk === undefined ? '' : Boolean(data.cameraOk);
  const micSpikes = data.micSpikes === undefined ? '' : toSafeInt_(data.micSpikes);

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);

  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();

    const eventsSheet = ensureSheet_(ss, 'Proctor_Events', [
      'Timestamp',
      'SessionID',
      'RollID',
      'StudentName',
      'ExamTitle',
      'DeviceType',
      'EventType',
      'Strikes',
      'Locked',
      'Reason',
      'CameraOK',
      'MicSpikes',
    ]);
    eventsSheet.appendRow([
      timestamp,
      sessionId,
      rollId,
      studentName,
      examTitle,
      deviceType,
      eventType,
      strikes,
      locked,
      reason,
      cameraOk,
      micSpikes,
    ]);

    const summarySheet = ensureSheet_(ss, 'Proctor_Summary', [
      'RollID',
      'StudentName',
      'ExamTitle',
      'DeviceType',
      'StartedAt',
      'LastHeartbeatAt',
      'Heartbeats',
      'Strikes',
      'LockedOut',
      'LatestReason',
      'SessionID',
    ]);

    const lastRow = summarySheet.getLastRow();
    let targetRow = -1;
    if (lastRow >= 2) {
      const rows = summarySheet.getRange(2, 1, lastRow - 1, 11).getValues();
      for (let i = 0; i < rows.length; i += 1) {
        const rowSessionId = sanitizeSheetText_(String(rows[i][10] || '').trim());
        if (sessionId) {
          if (rowSessionId === sessionId) {
            targetRow = i + 2;
            break;
          }
        } else if (
          sanitizeSheetText_(String(rows[i][0] || '').trim()) === rollId &&
          sanitizeSheetText_(String(rows[i][2] || '').trim()) === examTitle
        ) {
          targetRow = i + 2;
          break;
        }
      }
    }

    if (targetRow === -1) {
      const lockedOut =
        locked || rawEventType === 'LOCKOUT' ? 'YES' : rawEventType === 'UNLOCK' ? 'UNLOCKED' : 'NO';
      summarySheet.appendRow([
        rollId,
        studentName,
        examTitle,
        deviceType,
        timestamp,
        rawEventType === 'HEARTBEAT' ? timestamp : '',
        rawEventType === 'HEARTBEAT' ? 1 : 0,
        strikes,
        lockedOut,
        reason || (isInformationalEvent_(rawEventType) ? '' : eventType),
        sessionId,
      ]);
    } else {
      const existing = summarySheet.getRange(targetRow, 1, 1, 11).getValues()[0];
      const nextName = studentName || sanitizeSheetText_(String(existing[1] || '').trim());
      const nextDevice = deviceType || sanitizeSheetText_(String(existing[3] || ''));
      const startedAt = sanitizeSheetText_(String(existing[4] || '')) || timestamp;
      const lastHeartbeatAt =
        rawEventType === 'HEARTBEAT' ? timestamp : sanitizeSheetText_(String(existing[5] || ''));
      const heartbeats = toSafeInt_(existing[6]) + (rawEventType === 'HEARTBEAT' ? 1 : 0);
      const maxStrikes = Math.max(toSafeInt_(existing[7]), strikes);
      let lockedOut = existing[8] || 'NO';
      if (locked || rawEventType === 'LOCKOUT') {
        lockedOut = 'YES';
      } else if (rawEventType === 'UNLOCK') {
        lockedOut = 'UNLOCKED';
      }
      let latestReason = sanitizeSheetText_(String(existing[9] || ''));
      if (reason) {
        latestReason = reason;
      } else if (eventType && !isInformationalEvent_(rawEventType)) {
        latestReason = eventType;
      }

      summarySheet
        .getRange(targetRow, 1, 1, 11)
        .setValues([
          [
            rollId,
            nextName,
            examTitle,
            nextDevice,
            startedAt,
            lastHeartbeatAt,
            heartbeats,
            maxStrikes,
            lockedOut,
            latestReason,
            sessionId || sanitizeSheetText_(String(existing[10] || '').trim()),
          ],
        ]);
    }

    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }

  notifyExaminer_({
    timestamp: rawTimestamp,
    sessionId: rawSessionId,
    rollId: rawRollId,
    studentName: rawStudentName,
    examTitle: rawExamTitle,
    deviceType: rawDeviceType,
    eventType: rawEventType,
    strikes,
    locked,
    reason: rawReason,
    cameraOk,
    micSpikes,
    snapshotBase64: data.snapshotBase64,
  });

  return ContentService.createTextOutput(JSON.stringify({ ok: true })).setMimeType(
    ContentService.MimeType.JSON
  );
}
