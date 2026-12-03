import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const keychainService = 'cn.baijiahao.autopush.desktop';
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const secret = /^[A-Za-z0-9_-]{43,128}$/;

function context(input) {
  if (!input || typeof input.serviceUrl !== 'string' || typeof input.userId !== 'string' ||
      !identifier.test(input.userId) || typeof input.sessionToken !== 'string' ||
      !/^[A-Za-z0-9_-]{32,256}$/.test(input.sessionToken)) throw new Error('工作台登录状态无效');
  const url = new URL(input.serviceUrl);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) throw new Error('服务地址无效');
  const base = url.toString().replace(/\/$/, '');
  if (base !== input.serviceUrl) throw new Error('服务地址无效');
  const key = createHash('sha256').update(JSON.stringify([base, input.userId])).digest('hex');
  return { base, key, userId: input.userId, sessionToken: input.sessionToken };
}

async function helper(executable, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false });
    const chunks = [];
    let size = 0;
    let settled = false;
    const timer = setTimeout(() => { child.kill(); finish(new Error('本机凭据操作超时')); }, 30000);
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    }
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > 65536) { child.kill(); finish(new Error('本机凭据数据无效')); }
      else chunks.push(chunk);
    });
    child.once('error', () => finish(new Error('无法访问系统凭据存储')));
    child.once('close', code => finish(null, { code, output: Buffer.concat(chunks) }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function dpapi(data, operation) {
  const root = process.env.SystemRoot || process.env.SYSTEMROOT;
  if (!root || !path.isAbsolute(root)) throw new Error('无法找到 Windows 系统目录');
  const executable = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = await helper(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(directory, 'windows-dpapi.ps1'), operation], data.toString('base64'));
  const encoded = result.output.toString('ascii').trim();
  if (result.code !== 0 || !encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('无法访问 Windows 本机凭据');
  return Buffer.from(encoded, 'base64');
}

async function windowsFile(key) {
  const parent = path.join(os.homedir(), '.baijiahao-autopush');
  const dir = path.join(parent, 'desktop-credentials');
  for (const folder of [parent, dir]) {
    await fs.mkdir(folder, { recursive: true });
    const stat = await fs.lstat(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('本机凭据目录不安全');
  }
  return path.join(dir, `${key}.dpapi`);
}

async function readStored(key) {
  if (process.platform === 'darwin') {
    const result = await helper(path.join(directory, 'keychain-helper'), ['read', keychainService, key]);
    if (result.code === 3) return null;
    if (result.code === 5) throw new Error('无法访问钥匙串，请解锁并允许应用访问后重试');
    if (result.code !== 0) throw new Error('无法读取钥匙串中的本机凭据');
    return result.output;
  }
  if (process.platform === 'win32') {
    const filename = await windowsFile(key);
    let stat;
    try { stat = await fs.lstat(filename); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) throw new Error('本机凭据文件无效');
    return dpapi(await fs.readFile(filename), 'unprotect');
  }
  throw new Error('当前系统不支持安全保存本机凭据');
}

async function createStored(key, data) {
  if (process.platform === 'darwin') {
    const result = await helper(path.join(directory, 'keychain-helper'), ['create', keychainService, key], data);
    if (result.code === 4) return false;
    if (result.code === 5) throw new Error('无法访问钥匙串，请解锁并允许应用访问后重试');
    if (result.code !== 0) throw new Error('无法保存钥匙串中的本机凭据');
    return true;
  }
  if (process.platform === 'win32') {
    const filename = await windowsFile(key);
    const encrypted = await dpapi(data, 'protect');
    const temporary = path.join(path.dirname(filename), `.new-${randomBytes(24).toString('hex')}`);
    const file = await fs.open(temporary, 'wx', 0o600);
    try {
      try { await file.writeFile(encrypted); await file.sync(); } finally { await file.close(); }
      try { await fs.link(temporary, filename); }
      catch (error) { if (error.code === 'EEXIST') return false; throw error; }
      return true;
    } finally { await fs.unlink(temporary).catch(() => {}); }
  }
  throw new Error('当前系统不支持安全保存本机凭据');
}

function parseCredential(data) {
  let value;
  try { value = JSON.parse(data.toString('utf8')); } catch { throw new Error('本机凭据损坏，请联系管理员处理'); }
  if (!value || !secret.test(value.token || '') || !secret.test(value.installationId || '')) throw new Error('本机凭据损坏，请联系管理员处理');
  return value;
}

async function credential(key, create) {
  let saved = await readStored(key);
  if (!saved && create) {
    const value = { token: randomBytes(32).toString('base64url'), installationId: randomBytes(32).toString('base64url') };
    if (await createStored(key, Buffer.from(JSON.stringify(value)))) return value;
    saved = await readStored(key);
  }
  if (!saved) throw new Error('请先连接这台电脑');
  return parseCredential(saved);
}

async function request(ctx, endpoint, payload, deviceToken) {
  const headers = { authorization: `Bearer ${ctx.sessionToken}` };
  if (deviceToken) headers['x-device-token'] = deviceToken;
  if (payload !== undefined) headers['content-type'] = 'application/json';
  let response;
  try {
    response = await fetch(ctx.base + endpoint, { method: payload === undefined ? 'GET' : 'POST', headers,
      body: payload === undefined ? undefined : JSON.stringify(payload), redirect: 'error', signal: AbortSignal.timeout(10000) });
  } catch { throw new Error('无法连接工作台，请检查网络'); }
  if (!response.ok) {
    const error = new Error(response.status === 401 || response.status === 403 ? '登录或本机凭据已失效，请重新连接' :
      response.status === 503 ? '本机账号连接暂未开放' : '本机账号连接失败，请稍后重试');
    error.status = response.status;
    throw error;
  }
  return response.json();
}

async function authenticate(input) {
  const ctx = context(input);
  const user = await request(ctx, '/api/auth/me');
  if (user.id !== ctx.userId) throw new Error('工作台登录已变化，请重试');
  return ctx;
}

export async function desktopCapability(input) {
  const ctx = await authenticate(input);
  const result = await request(ctx, '/api/desktop/capability');
  return { enabled: result?.enabled === true };
}

// This callback is for trusted local-agent code only; never expose it to a renderer.
export async function withDesktopJobCredentials(input, callback) {
  if (typeof callback !== 'function' || typeof input?.assertContext !== 'function') throw new Error('本机任务接口不可用');
  await input.assertContext();
  const ctx = await authenticate(input);
  await input.assertContext();
  const saved = await credential(ctx.key, false);
  const key = createHash('sha256').update('desktop-job-journal-v1\0').update(saved.token).update('\0')
    .update(saved.installationId).update('\0').update(ctx.key).digest();
  const journalId = createHash('sha256').update(ctx.key).update('\0').update(saved.installationId).digest('hex');
  const post = async (endpoint, payload) => {
    if (!/^\/api\/desktop\/jobs\/(?:claim|claim\/abandon|[A-Za-z0-9_-]{1,128}\/(?:state|closed))$/.test(endpoint)) {
      throw new Error('本机任务请求无效');
    }
    await input.assertContext();
    const result = await request(ctx, endpoint, payload, saved.token);
    await input.assertContext();
    return result;
  };
  try { return await callback({ journalId, key, post }); }
  finally { key.fill(0); }
}

export async function registerDesktop(input) {
  const ctx = await authenticate(input);
  const name = typeof input.deviceName === 'string' ? input.deviceName.trim() : '';
  if (!name || name.length > 100) throw new Error('电脑名称无效');
  const capability = await request(ctx, '/api/desktop/capability');
  if (capability?.enabled !== true) throw new Error('本机账号连接暂未开放');
  const saved = await credential(ctx.key, true);
  const result = await request(ctx, '/api/desktop/installation', { installation_id: saved.installationId, name }, saved.token);
  if (!identifier.test(result.device_id || '')) throw new Error('本机连接结果无效');
  return { deviceId: result.device_id };
}

export async function observeDesktopIdentity(input) {
  const ctx = await authenticate(input);
  const identity = input.identity;
  if (!identity || identity.kind !== 'baijiahao_id_sha256_v1' || !/^[a-f0-9]{64}$/.test(identity.value || '') ||
      !/^百家号 ID 尾号 \d{4}$/.test(identity.display_name || '')) throw new Error('无法确认百家号身份');
  const saved = await credential(ctx.key, false);
  const result = await request(ctx, '/api/desktop/identity/observe', identity, saved.token);
  if (!secret.test(result.candidate_revision || '') || (result.matched_account &&
      (!identifier.test(result.matched_account.id || '') || typeof result.matched_account.label !== 'string'))) throw new Error('账号核对结果无效');
  return { candidateRevision: result.candidate_revision, matchedAccount: result.matched_account || null };
}

export async function confirmDesktopIdentity(input) {
  const ctx = await authenticate(input);
  if (input.reviewed !== true || !secret.test(input.candidateRevision || '') ||
      (input.accountId != null && !identifier.test(input.accountId)) ||
      (input.label != null && (typeof input.label !== 'string' || input.label.length > 100))) throw new Error('请先核对百家号身份');
  const saved = await credential(ctx.key, false);
  const result = await request(ctx, '/api/desktop/identity/confirm', {
    candidate_revision: input.candidateRevision, account_id: input.accountId || null, label: input.label || '', reviewed: true,
  }, saved.token);
  if (!identifier.test(result.account_id || '') || typeof result.label !== 'string') throw new Error('账号连接结果无效');
  return { accountId: result.account_id, label: result.label };
}
