'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');

const TOKEN = /^[A-Za-z0-9_-]{32,256}$/;
const USER_ID = /^[A-Za-z0-9_-]{1,128}$/;
const digest = token => createHash('sha256').update('workspace-identity-v1\0').update(token).digest('hex');

function createVerifiedIdentityStore({ directory, safeStorage }) {
  const filename = path.join(directory, 'verified-identity.bin');
  let pending = Promise.resolve();
  const run = operation => {
    const next = pending.then(operation, operation);
    pending = next.catch(() => {});
    return next;
  };
  const read = async () => {
    try {
      if (!safeStorage.isEncryptionAvailable()) return null;
      const stat = await fs.stat(filename);
      if (!stat.isFile() || stat.size > 4096) return null;
      const record = JSON.parse(safeStorage.decryptString(await fs.readFile(filename)));
      if (record.version !== 1 || typeof record.userId !== 'string' || !USER_ID.test(record.userId) ||
          typeof record.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(record.tokenHash)) return null;
      return record;
    } catch { return null; }
  };
  const matches = (record, token) => record && typeof token === 'string' && TOKEN.test(token) &&
    timingSafeEqual(Buffer.from(record.tokenHash, 'hex'), Buffer.from(digest(token), 'hex'));
  return {
    // Call only after the server has authenticated this exact token and user.
    bind: (token, userId) => run(async () => {
      if (typeof token !== 'string' || !TOKEN.test(token) || typeof userId !== 'string' || !USER_ID.test(userId)) return false;
      let temporary;
      try {
        if (!safeStorage.isEncryptionAvailable()) throw new Error('Encryption unavailable');
        const encrypted = safeStorage.encryptString(JSON.stringify({ version: 1, userId, tokenHash: digest(token) }));
        await fs.mkdir(directory, { recursive: true });
        temporary = `${filename}.${randomBytes(12).toString('hex')}.tmp`;
        await fs.writeFile(temporary, encrypted, { mode: 0o600, flag: 'wx' });
        await fs.rename(temporary, filename);
        return true;
      } catch {
        if (temporary) await fs.rm(temporary, { force: true }).catch(() => {});
        await fs.rm(filename, { force: true }).catch(() => {});
        return false;
      }
    }),
    lookup: token => run(async () => {
      const record = await read();
      return matches(record, token) ? record.userId : null;
    }),
    clear: token => run(async () => {
      if (!matches(await read(), token)) return false;
      try { await fs.rm(filename, { force: true }); return true; }
      catch { return false; }
    }),
  };
}

module.exports = { createVerifiedIdentityStore };
