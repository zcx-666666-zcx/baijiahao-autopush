import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ID = /^[a-f0-9]{64}$/;
const LIMIT = 256 * 1024;

export async function withJournal(id, key, callback) {
  if (!ID.test(id || '') || !Buffer.isBuffer(key) || key.length !== 32) throw new Error('本机任务记录不可用');
  const parent = path.join(os.homedir(), '.baijiahao-autopush');
  const dir = path.join(parent, 'desktop-journals');
  for (const folder of [parent, dir]) {
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o077))) {
      throw new Error('本机任务记录目录不安全');
    }
  }
  const filename = path.join(dir, `${id}.journal`);
  const lock = path.join(dir, `${id}.lock`);
  try { await fs.mkdir(lock, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('本机任务记录正被使用或上次未正常退出，请人工核查'); throw error; }
  try {
    async function read() {
      let stat;
      try { stat = await fs.lstat(filename); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > LIMIT || stat.size < 29 ||
          (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error('本机任务记录损坏，请人工核查');
      const data = await fs.readFile(filename);
      try {
        if (data[0] !== 1) throw new Error();
        const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(1, 13));
        cipher.setAAD(Buffer.from(id));
        cipher.setAuthTag(data.subarray(13, 29));
        return JSON.parse(Buffer.concat([cipher.update(data.subarray(29)), cipher.final()]).toString('utf8'));
      } catch { throw new Error('本机任务记录损坏或凭据已更换，请人工核查'); }
    }
    async function write(record) {
      const data = Buffer.from(JSON.stringify(record));
      if (data.length > LIMIT - 29) throw new Error('本机任务记录过大');
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(Buffer.from(id));
      const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
      const payload = Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), encrypted]);
      const temporary = path.join(dir, `.journal-${randomBytes(24).toString('hex')}`);
      const file = await fs.open(temporary, 'wx', 0o600);
      try {
        try { await file.writeFile(payload); await file.sync(); } finally { await file.close(); }
        await fs.rename(temporary, filename);
        if (process.platform !== 'win32') {
          const folder = await fs.open(dir, 'r');
          try { await folder.sync(); } finally { await folder.close(); }
        }
      } finally { await fs.unlink(temporary).catch(() => {}); }
    }
    return await callback({ read, write });
  } finally { await fs.rmdir(lock); }
}
