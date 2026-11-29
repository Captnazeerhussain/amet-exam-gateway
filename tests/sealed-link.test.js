import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createExamEnvelope,
  decryptExamEnvelope,
  hashPin,
  parseEnvelopeMetadata,
} from '../src/core/crypto-gate.js';

const EXAM_PIN = 'EXM-SEAL-2026';

// Binary layout: version, flags, max strikes (2), salt (16), iv (12), unlock salt (16), unlock hash (32).
const UNLOCK_SALT_AT = 4 + 16 + 12;
const UNLOCK_HASH_AT = UNLOCK_SALT_AT + 16;

// A link made before settings were sealed. Exam key EXM-OLD-2026.
const OLD_LINK =
  'AgAAA3w44H-ehYNqj7LHpIpyr-2Oz1_zYXMwpWUpQqQP3GYossaZg3HgpMwbHZqsdNbLt2tdgsm0wpCuIOMB_B6CTaBGcZWOQDQFjQxBlb5-HMx3E2wpkflhZYDDACYoYnT1xaY51vu7RXoOH66JvdYUHeXAfeNvTBf5dY_63X76FKN3ESNP0Z8ZEW3odOinyZCjVQvKgi6-G5mOkijF1S4lHMqAyXQfeGI85PotszxZAOw19qrw';

const makeLink = () =>
  createExamEnvelope({
    title: 'Sealed',
    formUrl: 'https://docs.google.com/forms/d/e/1FAIpQLScSeal/viewform',
    webhookUrl: '',
    examPin: EXAM_PIN,
    unlockPin: 'TCH-SEAL-9999',
    maxStrikes: 3,
    lockMode: 'hard-lock',
    devicePolicy: 'phones-only',
  });

async function edit(change) {
  const bytes = Buffer.from(await makeLink(), 'base64url');
  await change(bytes);
  return bytes.toString('base64url');
}

const rejected = (token) =>
  assert.rejects(() => decryptExamEnvelope(token, EXAM_PIN), { message: 'INVALID_EXAM_PIN' });

test('an unedited link opens with the teacher settings', async () => {
  const opened = await decryptExamEnvelope(await makeLink(), EXAM_PIN);
  assert.equal(opened.maxStrikes, 3);
  assert.equal(opened.lockMode, 'hard-lock');
  assert.equal(opened.devicePolicy, 'phones-only');
});

test('a link with a swapped teacher key does not open', async () => {
  const token = await edit(async (bytes) => {
    const own = await hashPin('OWN-KEY-4821');
    Buffer.from(own.saltHex, 'hex').copy(bytes, UNLOCK_SALT_AT);
    Buffer.from(own.hashHex, 'hex').copy(bytes, UNLOCK_HASH_AT);
  });
  await rejected(token);
});

test('a link with more strikes allowed does not open', async () => {
  await rejected(await edit((bytes) => (bytes[3] = 200)));
});

test('a link switched to warn only or to all devices does not open', async () => {
  await rejected(await edit((bytes) => (bytes[1] ^= 1)));
  await rejected(await edit((bytes) => (bytes[1] ^= 2)));
});

test('a new link relabelled as the old unsealed kind does not open', async () => {
  await rejected(await edit((bytes) => (bytes[0] = 2)));
});

test('links made before sealing still open', async () => {
  assert.equal(parseEnvelopeMetadata(OLD_LINK).v, 2);
  const opened = await decryptExamEnvelope(OLD_LINK, 'EXM-OLD-2026');
  assert.equal(opened.title, 'Old Link');
  assert.equal(opened.maxStrikes, 3);
});
