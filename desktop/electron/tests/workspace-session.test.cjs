'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createSessionStore } = require('../workspace-session.cjs');

const key = crypto.randomBytes(32);
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(value), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
  },
  decryptString(value) {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
    decipher.setAuthTag(value.subarray(12, 28));
    return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString();
  },
};

test('encrypted session is restored and old logout cannot remove a newer login', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bjh-session-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createSessionStore({ directory, safeStorage });
  const first = 'a'.repeat(40), second = 'b'.repeat(40);
  assert.equal(await store.save(first), true);
  const contents = await fs.readFile(path.join(directory, 'workspace-session.bin'));
  assert.equal(contents.includes(first), false);
  assert.equal(await createSessionStore({ directory, safeStorage }).restore(), first);
  assert.equal(await store.save(second), true);
  assert.equal(await store.clear(first), false);
  assert.equal(await store.restore(), second);
  assert.equal(await store.clear(second), true);
  assert.equal(await store.restore(), null);
});

test('unavailable encryption and corrupt files do not expose or restore a session', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bjh-session-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const unavailable = createSessionStore({ directory, safeStorage: { isEncryptionAvailable: () => false } });
  assert.equal(await unavailable.save('a'.repeat(40)), false);
  assert.deepEqual(await fs.readdir(directory), []);
  await fs.writeFile(path.join(directory, 'workspace-session.bin'), 'corrupt');
  assert.equal(await createSessionStore({ directory, safeStorage }).restore(), null);
});
