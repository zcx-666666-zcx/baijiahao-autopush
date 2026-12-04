'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const { validateManifest, manifestPayload } = require('../windows-update.cjs');

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const key = publicKey.export({ type: 'spki', format: 'pem' });
function manifest() {
  const item = { version: '0.3.0', url: 'https://zhanhui.cloud/baijiahao/releases/windows/app-0.3.0.zip', sha256: 'a'.repeat(64), size: 1234 };
  return { ...item, signature: sign(null, manifestPayload(item), privateKey).toString('base64') };
}
test('accepts a signed newer Windows release', () => {
  assert.equal(validateManifest(manifest(), key, '0.2.0').version, '0.3.0');
});
test('rejects changed contents, foreign URLs, and rollback', () => {
  const valid = manifest();
  assert.throws(() => validateManifest({ ...valid, sha256: 'b'.repeat(64) }, key, '0.2.0'));
  assert.throws(() => validateManifest({ ...valid, url: 'https://example.com/app.zip' }, key, '0.2.0'));
  assert.throws(() => validateManifest(valid, key, '0.3.1'));
  assert.throws(() => validateManifest(valid, '', '0.2.0'));
});
