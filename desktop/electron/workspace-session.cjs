'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const TOKEN = /^[A-Za-z0-9_-]{32,256}$/;

function createSessionStore({ directory, safeStorage }) {
  const filename = path.join(directory, 'workspace-session.bin');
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
      const token = safeStorage.decryptString(await fs.readFile(filename));
      return TOKEN.test(token) ? token : null;
    } catch { return null; }
  };
  return {
    restore: () => run(read),
    save: token => run(async () => {
      if (typeof token !== 'string' || !TOKEN.test(token)) return false;
      let temporary;
      try {
        if (!safeStorage.isEncryptionAvailable()) throw new Error('Encryption unavailable');
        const encrypted = safeStorage.encryptString(token);
        await fs.mkdir(directory, { recursive: true });
        temporary = `${filename}.${randomBytes(12).toString('hex')}.tmp`;
        await fs.writeFile(temporary, encrypted, { mode: 0o600, flag: 'wx' });
        await fs.rename(temporary, filename);
        return true;
      } catch {
        if (temporary) await fs.rm(temporary, { force: true }).catch(() => {});
        // Never restore the previous user's session after a failed replacement.
        await fs.rm(filename, { force: true }).catch(() => {});
        return false;
      }
    }),
    clear: expected => run(async () => {
      if (typeof expected !== 'string' || !TOKEN.test(expected) || await read() !== expected) return false;
      try { await fs.rm(filename, { force: true }); return true; }
      catch { return false; }
    }),
  };
}

function registerSessionHandlers({ ipcMain, store, isWorkspace }) {
  ipcMain.handle('workspace:session-restore', event => isWorkspace(event) ? store.restore() : null);
  ipcMain.handle('workspace:session-save', (event, token) => isWorkspace(event) ? store.save(token) : false);
  ipcMain.handle('workspace:session-clear', (event, token) => isWorkspace(event) ? store.clear(token) : false);
}

module.exports = { createSessionStore, registerSessionHandlers };
