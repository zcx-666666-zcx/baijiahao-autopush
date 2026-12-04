'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createVerifiedIdentityStore } = require('../verified-identity.cjs');

const key = crypto.randomBytes(32);
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const bytes = Buffer.concat([cipher.update(value), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
  },
  decryptString(bytes) {
    const cipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
  },
};

test('only the verified token recovers its own user, including after restart', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bjh-identity-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const first = 'a'.repeat(40), second = 'b'.repeat(40);
  const store = createVerifiedIdentityStore({ directory, safeStorage });
  assert.equal(await store.bind(first, 'user-1'), true);
  const bytes = await fs.readFile(path.join(directory, 'verified-identity.bin'));
  assert.equal(bytes.includes(first), false);
  const restored = createVerifiedIdentityStore({ directory, safeStorage });
  assert.equal(await restored.lookup(first), 'user-1');
  assert.equal(await restored.lookup(second), null);
  assert.equal(await restored.bind(second, 'user-2'), true);
  assert.equal(await restored.lookup(first), null);
  assert.equal(await restored.clear(first), false);
  assert.equal(await restored.lookup(second), 'user-2');
  assert.equal(await restored.clear(second), true);
  assert.equal(await restored.lookup(second), null);
});

test('unavailable encryption, invalid inputs and corrupt records fail closed', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bjh-identity-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const token = 'a'.repeat(40);
  const store = createVerifiedIdentityStore({ directory, safeStorage });
  assert.equal(await store.bind('bad', 'user-1'), false);
  assert.equal(await store.bind(token, '../other'), false);
  const unavailable = createVerifiedIdentityStore({ directory, safeStorage: { isEncryptionAvailable: () => false } });
  assert.equal(await unavailable.bind(token, 'user-1'), false);
  assert.deepEqual(await fs.readdir(directory), []);
  await fs.writeFile(path.join(directory, 'verified-identity.bin'), 'corrupt');
  assert.equal(await store.lookup(token), null);
});
