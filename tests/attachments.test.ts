import assert from 'node:assert/strict';
import test from 'node:test';
import { validateAttachments, type AttachmentInput, type AttachmentLimits } from '../shared/attachments';
import { SETTINGS_DEFAULTS } from '../shared/settings';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const limits: AttachmentLimits = {
  maxBytes: 1_000_000,
  maxTotalBytes: 5_000_000,
  maxCount: 10,
  allowedMime: SETTINGS_DEFAULTS.ALLOWED_MIME.split(',').map((s) => s.trim()),
  blockedExt: SETTINGS_DEFAULTS.BLOCKED_EXTENSIONS.split(',').map((s) => s.trim().toLowerCase()),
};
const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0]);
const att = (filename: string, contentType: string, bytes = zip): AttachmentInput => ({ filename, contentType, bytes, disposition: 'attachment' });

test('accepts a genuine .docx with its registered MIME type', () => {
  assert.doesNotThrow(() => validateAttachments([att('report.docx', DOCX)], limits));
  assert.doesNotThrow(() => validateAttachments([att('report.DOCX', `${DOCX}; name="r.docx"`)], limits));
});

test('rejects a .docx whose content is not a ZIP container', () => {
  const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0]);
  assert.throws(() => validateAttachments([att('report.docx', DOCX, exe)], limits), /not a valid Office Open XML/);
  assert.throws(() => validateAttachments([att('report.docx', 'application/zip', exe)], limits), /not a valid Office Open XML/);
  assert.throws(() => validateAttachments([att('report', DOCX, new Uint8Array())], limits), /not a valid Office Open XML/);
});

test('rejects macro-enabled Office files whatever the declared type', () => {
  for (const f of ['a.docm', 'a.dotm', 'a.xlsm', 'a.xlam', 'a.pptm']) {
    assert.throws(() => validateAttachments([att(f, 'application/zip')], limits), /Blocked extension/, f);
  }
  assert.throws(() => validateAttachments([att('a.docm', 'application/vnd.ms-word.document.macroEnabled.12')], limits), /Blocked extension/);
});

test('still rejects other Office types and octet-stream', () => {
  assert.throws(() => validateAttachments([att('a.doc', 'application/msword')], limits), /Disallowed MIME/);
  assert.throws(() => validateAttachments([att('a.docx', 'application/octet-stream')], limits), /Disallowed MIME/);
  assert.throws(() => validateAttachments([att('a.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')], limits), /Disallowed MIME/);
});

test('existing types are unaffected', () => {
  assert.doesNotThrow(() => validateAttachments([att('a.pdf', 'application/pdf', new Uint8Array([1])), att('a.zip', 'application/zip')], limits));
});
