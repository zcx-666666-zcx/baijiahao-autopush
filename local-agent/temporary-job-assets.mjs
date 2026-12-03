import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export async function ownedTemporaryFolder(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) ||
      !/^baijiahao-job-[A-Za-z0-9]+$/.test(path.basename(value)) ||
      await fs.realpath(path.dirname(value)) !== await fs.realpath(os.tmpdir())) {
    throw new Error('任务素材目录无效');
  }
  let stat;
  try { stat = await fs.lstat(value); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('任务素材目录无效');
  return value;
}

export async function removeTemporaryAssets(assets) {
  const folder = await ownedTemporaryFolder(assets?.folder);
  if (folder) await fs.rm(folder, { recursive: true, force: true });
}
