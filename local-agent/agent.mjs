#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const configDir = path.join(os.homedir(), '.baijiahao-autopush');
const configPath = path.join(configDir, 'device.json');
const windowsConfigPath = path.join(configDir, 'device.dpapi');
const identityScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'identity.js');
const agentDir = path.dirname(identityScript);
const browserCommand = process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser';
const maxInput = 8192;
let stopping = false;

function event(state, message, extra = {}) {
  console.log(JSON.stringify({ state, message, ...extra }));
}

function serviceUrl(value) {
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || !['http:', 'https:'].includes(url.protocol)) throw new Error('服务地址无效');
  if (url.protocol !== 'https:' && !loopback) throw new Error('非本机服务必须使用 HTTPS');
  return url.toString().replace(/\/$/, '');
}

function validatedConfig(data) {
  if (!data || typeof data !== 'object' || typeof data.url !== 'string' || typeof data.token !== 'string') throw new Error('缺少服务地址或设备令牌');
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(data.token)) throw new Error('设备令牌格式无效');
  return { url: serviceUrl(data.url.trim()), token: data.token };
}

async function readInput() {
  let data = '';
  for await (const chunk of process.stdin) {
    data += chunk;
    if (data.length > maxInput) throw new Error('输入过长');
  }
  return JSON.parse(data);
}

async function promptConfig() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('交互配置需要终端；桌面客户端请使用 --stdin-json');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const url = await rl.question('服务地址: ');
    rl.pause();
    process.stderr.write('设备令牌（输入不会回显）: ');
    let token = '';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    try {
      token = await new Promise((resolve, reject) => {
        let value = '';
        const onData = chunk => {
          const text = chunk.toString('utf8');
          for (const char of text) {
            if (char === '\u0003') { cleanup(); reject(new Error('已取消')); return; }
            if (char === '\r' || char === '\n') { cleanup(); resolve(value); return; }
            if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
            else if (char >= ' ' && value.length < 256) value += char;
          }
        };
        const cleanup = () => process.stdin.off('data', onData);
        process.stdin.on('data', onData);
      });
    } finally {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stderr.write('\n');
    }
    return { url, token };
  } finally { rl.close(); }
}

async function saveConfig(config) {
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(configDir);
  if (!st.isDirectory() || st.isSymbolicLink() || (process.platform !== 'win32' && (st.mode & 0o077) !== 0)) throw new Error('设备配置目录权限不安全');
  if (process.platform === 'win32') {
    try {
      await fs.lstat(configPath);
      throw new Error('发现旧版明文设备配置，请先撤销旧设备并安全删除该文件');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const value = process.platform === 'win32'
    ? await windowsProtect(Buffer.from(JSON.stringify(config), 'utf8'), 'protect')
    : Buffer.from(JSON.stringify(config), 'utf8');
  const target = process.platform === 'win32' ? windowsConfigPath : configPath;
  const temp = path.join(configDir, `.device-${randomBytes(12).toString('hex')}`);
  try {
    const handle = await fs.open(temp, 'wx', 0o600);
    try { await handle.writeFile(value); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(temp, target);
  } finally { await fs.unlink(temp).catch(() => {}); }
}

async function loadConfig() {
  const target = process.platform === 'win32' ? windowsConfigPath : configPath;
  const st = await fs.lstat(target);
  if (!st.isFile() || st.isSymbolicLink() || (process.platform !== 'win32' && (st.mode & 0o077) !== 0)) throw new Error('设备配置文件权限不安全');
  if (st.size > maxInput * 4) throw new Error('设备配置文件过大');
  const stored = await fs.readFile(target);
  const data = process.platform === 'win32' ? await windowsProtect(stored, 'unprotect') : stored;
  return validatedConfig(JSON.parse(data.toString('utf8')));
}

async function windowsProtect(data, operation) {
  const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT;
  if (!systemRoot || !path.isAbsolute(systemRoot)) throw new Error('无法找到 Windows 系统目录');
  const executable = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const helper = path.join(agentDir, 'windows-dpapi.ps1');
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, operation], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false,
    });
    let output = '';
    let settled = false;
    const timer = setTimeout(() => { child.kill(); finish(new Error('Windows 设备凭据操作超时')); }, 15000);
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(result);
    }
    child.stdout.on('data', chunk => {
      output += chunk.toString('ascii');
      if (output.length > maxInput * 8) { child.kill(); finish(new Error('Windows 设备凭据数据无效')); }
    });
    child.once('error', () => finish(new Error('无法访问 Windows 设备凭据保护')));
    child.once('close', code => {
      const encoded = output.trim();
      if (code !== 0 || !encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return finish(new Error('Windows 设备凭据无法加密或读取，请重新配对'));
      finish(null, Buffer.from(encoded, 'base64'));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(data.toString('base64'));
  });
}

async function callDevice(config, endpoint, payload) {
  const url = new URL(config.url + endpoint);
  const headers = { authorization: `Bearer ${config.token}` };
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(url, { method: payload === undefined ? 'GET' : 'POST', headers, body: payload === undefined ? undefined : JSON.stringify(payload), redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!res.ok) {
    const error = new Error(res.status === 401 || res.status === 403 ? '设备令牌已失效或撤销' : '服务暂不可用');
    error.status = res.status;
    throw error;
  }
  return await res.json();
}

async function inspectIdentity() {
  const script = await fs.readFile(identityScript, 'utf8');
  return await new Promise((resolve, reject) => {
    const child = spawn(browserCommand, ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    let done = false;
    const timer = setTimeout(() => { child.kill(); finish(new Error('身份核验超时，请检查浏览器任务空间')); }, 90000);
    function finish(error, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    }
    const collect = chunk => { output = (output + chunk.toString()).slice(-32768); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', () => finish(new Error('无法启动 ego-browser')));
    child.once('close', code => {
      const line = output.split(/\r?\n/).find(value => value.startsWith('LOCAL_IDENTITY_RESULT '));
      if (code !== 0 || !line) return finish(new Error('身份核验失败，请确认已登录百家号'));
      try {
        const data = JSON.parse(line.slice('LOCAL_IDENTITY_RESULT '.length));
        if (!data.ok || data.kind !== 'baijiahao_id_sha256_v1' || !/^[a-f0-9]{64}$/.test(data.value || '')) return finish(new Error(data.error === 'space_close_failed' ? '任务空间未确认关闭，请在浏览器检查' : '无法唯一确认百家号身份'));
        if (!/^百家号 ID 尾号 \d{4}$/.test(data.display_name || '')) return finish(new Error('身份核验结果无效'));
        finish(null, { kind: data.kind, value: data.value, display_name: data.display_name });
      } catch { finish(new Error('身份核验结果无效')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(script);
  });
}

async function bindIdentity() {
  const config = await loadConfig();
  const info = await callDevice(config, '/api/device/me');
  if (!info.account || typeof info.account.id !== 'string') throw new Error('请先在服务端将设备绑定百家号账号');
  if (!(await egoAvailable())) throw new Error('未检测到可用的 ego-browser');
  const identity = await inspectIdentity();
  await callDevice(config, `/api/device/accounts/${encodeURIComponent(info.account.id)}/identity`, identity);
  event('identity_pending', `已读取${identity.display_name}，请前往服务端核对并确认绑定。`);
}

async function egoAvailable() {
  return await new Promise(resolve => {
    const child = spawn(browserCommand, ['skill'], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    let settled = false;
    const finish = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => { child.kill(); finish(false); }, 10000);
    child.once('error', () => finish(false));
    child.once('exit', code => finish(code === 0));
  });
}

function matchesIdentity(actual, expected) {
  return actual?.kind === 'baijiahao_id_sha256_v1' && actual.kind === expected?.kind &&
    /^[a-f0-9]{64}$/.test(actual.value || '') && actual.value === expected.value;
}

async function downloadAssets(config, job) {
  if (!Array.isArray(job.assets) || job.assets.length !== 4) throw new Error('需要四张按顺序排列的图片');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'baijiahao-local-'));
  await fs.chmod(dir, 0o700);
  try {
    const images = [];
    for (const asset of job.assets) {
      if (!/^[a-zA-Z0-9_-]{1,80}$/.test(asset.id || '') || !/^[a-f0-9]{64}$/.test(asset.sha256 || '')) throw new Error('素材信息无效');
      const res = await fetch(config.url + `/api/device/jobs/${encodeURIComponent(job.id)}/assets/${encodeURIComponent(asset.id)}`, { headers: { authorization: `Bearer ${config.token}` }, redirect: 'error', signal: AbortSignal.timeout(30000) });
      const type = res.headers.get('content-type')?.split(';')[0];
      const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }[type];
      if (!res.ok || !ext || type !== asset.content_type || Number(res.headers.get('content-length') || 0) > 10 * 1024 * 1024) throw new Error('素材下载失败');
      const chunks = []; let size = 0;
      for await (const chunk of res.body) { size += chunk.length; if (size > 10 * 1024 * 1024) throw new Error('素材过大'); chunks.push(chunk); }
      const bytes = Buffer.concat(chunks);
      if (createHash('sha256').update(bytes).digest('hex') !== asset.sha256) throw new Error('素材校验失败');
      const file = path.join(dir, `${images.length}${ext}`);
      await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
      images.push(file);
    }
    return { dir, images };
  } catch (error) { await fs.rm(dir, { recursive: true, force: true }); throw error; }
}

async function runBrowserJob(config, job, imageFiles) {
  const nonce = randomBytes(32).toString('hex');
  let submitting = false; let clicked = false; let receipt = null; let used = false; let spaceClosed = false;
  const server = http.createServer(async (req, res) => {
    const key = Buffer.from(req.headers.authorization || ''); const want = Buffer.from(`Bearer ${nonce}`);
    if (req.method !== 'POST' || req.url !== '/commit' || key.length !== want.length || !timingSafeEqual(key, want) || used) { res.writeHead(403); return res.end(); }
    used = true;
    let data = '';
    try {
      for await (const chunk of req) { data += chunk; if (data.length > 2048) throw new Error('too large'); }
      const observed = JSON.parse(data);
      if (!matchesIdentity(observed, job.expected_identity) || stopping) throw new Error('identity mismatch');
      submitting = true;
      await callDevice(config, `/api/device/jobs/${encodeURIComponent(job.id)}/state`, { state: 'submitting', details: { observed_identity: { kind: observed.kind, value: observed.value } } });
      res.writeHead(200); res.end('ok');
    } catch { res.writeHead(403); res.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  let script;
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(agentDir, 'atomic', 'steps.json'), 'utf8'));
    const bridge = await fs.readFile(path.join(agentDir, 'bridge.js'), 'utf8');
    const prelude = await fs.readFile(path.join(agentDir, 'atomic', 'prelude.js'), 'utf8');
    const paragraphs = String(job.body || '').split(/\n\s*\n/).map(x => x.trim()).filter(Boolean);
    if (paragraphs.length !== 4 || typeof job.title !== 'string' || !job.title.trim()) throw new Error('需要标题和四段正文');
    const escaped = paragraphs.map(text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;'));
    const parts = [bridge, `const A = ${JSON.stringify({ title: job.title, paras: escaped, image_files: imageFiles })};`, 'try {', prelude];
    parts.push(`const initialIdentity = await readBoundIdentity(); if (initialIdentity.kind !== ${JSON.stringify(job.expected_identity.kind)} || initialIdentity.value !== ${JSON.stringify(job.expected_identity.value)}) throw new Error('身份不匹配');`);
    for (const step of manifest.steps) {
      if (step.id === 'f4_close_task_space') continue;
      if (step.id === 'f3b_click_publish') parts.push(`const observed = await readBoundIdentity(); const permit = await fetch('http://127.0.0.1:${port}/commit', {method:'POST',headers:{authorization:'Bearer ${nonce}','content-type':'application/json'},body:JSON.stringify(observed),signal:AbortSignal.timeout(20000)}); if (!permit.ok) throw new Error('提交门禁未通过');`);
      parts.push(`{\n${await fs.readFile(path.join(agentDir, 'atomic', 'steps', step.file), 'utf8')}\n}`);
    }
    parts.push("} catch (error) { console.log('LOCAL_PREPARE_ERROR'); } finally { try { await nativeTask.finish({keep:[]}); let closed = false; for (let i=0; i<10; i++) { if (!(await listTaskSpaces()).some(space => space.id === nativeTask.spaceId)) { closed = true; break; } await new Promise(resolve => setTimeout(resolve, 200)); } console.log(closed ? 'LOCAL_SPACE_CLOSED' : 'LOCAL_SPACE_CLOSE_FAILED'); } catch { console.log('LOCAL_SPACE_CLOSE_FAILED'); } }");
    script = parts.join('\n');
  } catch (error) { server.close(); throw error; }
  return await new Promise((resolve, reject) => {
    const child = spawn(browserCommand, ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let output = ''; let finished = false;
    const timer = setTimeout(() => child.kill(), 10 * 60 * 1000);
    const stop = () => child.kill();
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    const collect = chunk => { output = (output + chunk.toString()).slice(-32768); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const finish = error => {
      if (finished) return; finished = true;
      clearTimeout(timer); server.close(); process.off('SIGINT', stop); process.off('SIGTERM', stop);
      clicked = output.includes('LOCAL_CLICKED'); spaceClosed = output.includes('LOCAL_SPACE_CLOSED');
      const line = output.split(/\r?\n/).find(value => value.startsWith('LOCAL_RECEIPT '));
      if (line) { try { receipt = JSON.parse(line.slice('LOCAL_RECEIPT '.length)); } catch {} }
      if (error && !submitting) reject(error); else resolve({ submitting, clicked, receipt, spaceClosed });
    };
    child.once('error', () => finish(new Error('无法启动 ego-browser')));
    child.once('close', () => finish());
    child.stdin.on('error', () => {}); child.stdin.end(script);
  });
}

async function executeJob(config, job) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(job.id || '') || !job.expected_identity) throw new Error('任务数据无效');
  let files; let result;
  try {
    files = await downloadAssets(config, job);
    result = await runBrowserJob(config, job, files.images);
    let state = result.submitting ? 'unknown' : 'failed';
    let details = { browser_closed: result.spaceClosed };
    if (result.submitting && result.clicked && result.receipt?.publish_confirmed && /^https:\/\/baijiahao\.baidu\.com\//.test(result.receipt.url || '') && ['success_url', 'success_text'].includes(result.receipt.evidence)) {
      state = 'confirmed'; details = { ...details, ...result.receipt };
    }
    await callDevice(config, `/api/device/jobs/${encodeURIComponent(job.id)}/state`, { state, error: state === 'unknown' ? '发布结果待人工核实，禁止重复提交' : state === 'failed' ? '发布准备失败，请检查本机浏览器和账号' : '', details });
    event(state, state === 'unknown' ? '发布结果待人工核实，禁止重复提交。' : state === 'confirmed' ? '平台已确认提交。' : '发布准备失败。');
  } catch {
    if (!result) {
      try { await callDevice(config, `/api/device/jobs/${encodeURIComponent(job.id)}/state`, { state: 'failed', error: '本机准备失败，请检查设备和素材', details: { browser_closed: !files } }); } catch {}
    }
    event('job_attention', '任务状态需要人工检查，系统不会自动重复提交。');
  } finally {
    if (files && !result?.submitting) await fs.rm(files.dir, { recursive: true, force: true });
  }
}

async function configure() {
  const raw = process.argv.includes('--stdin-json') ? await readInput() : await promptConfig();
  const config = validatedConfig(raw);
  await callDevice(config, '/api/device/me');
  await saveConfig(config);
  event('configured', '设备已连接。');
}

// These functions run in the trusted application process; never expose a
// device token or this module directly to an embedded web page.
export async function configureDevice(input, expectedUserId) {
  if (typeof expectedUserId !== 'string' || !expectedUserId) throw new Error('无法确认当前登录用户');
  const config = validatedConfig(input);
  const info = await callDevice(config, '/api/device/me');
  if (typeof info.user_id !== 'string' || info.user_id !== expectedUserId) {
    throw new Error('设备与当前登录用户不匹配，请重新配对');
  }
  await saveConfig(config);
  return info;
}

export async function getDeviceInfo(expectedUrl) {
  const config = await loadConfig();
  if (typeof expectedUrl !== 'string' || config.url !== expectedUrl) {
    throw new Error('设备连接的服务地址不匹配，请重新配对');
  }
  return callDevice(config, '/api/device/me');
}

export async function reportDeviceIdentity(identity, context) {
  if (!identity || identity.kind !== 'baijiahao_id_sha256_v1' ||
      !/^[a-f0-9]{64}$/.test(identity.value || '') ||
      !/^百家号 ID 尾号 \d{4}$/.test(identity.display_name || '')) {
    throw new Error('无法确认百家号身份');
  }
  const config = await loadConfig();
  if (!context || typeof context.serviceUrl !== 'string' || config.url !== context.serviceUrl) {
    throw new Error('设备连接的服务地址不匹配，请重新配对');
  }
  const info = await callDevice(config, '/api/device/me');
  if (!info.account || typeof info.account.id !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,80}$/.test(info.account.id)) {
    throw new Error('请先将这台电脑连接到百家号账号');
  }
  if (!context || typeof context.userId !== 'string' || !context.userId ||
      info.user_id !== context.userId || info.device?.id !== context.deviceId ||
      info.account.id !== context.accountId) {
    throw new Error('设备或账号已更换，请重新识别百家号身份');
  }
  await callDevice(config, `/api/device/accounts/${encodeURIComponent(info.account.id)}/identity`, identity);
  return { display_name: identity.display_name };
}

async function run() {
  const config = await loadConfig();
  process.on('SIGTERM', () => { stopping = true; });
  process.on('SIGINT', () => { stopping = true; });
  while (!stopping) {
    try {
      const info = await callDevice(config, '/api/device/me');
      if (!(await egoAvailable())) event('browser_unavailable', '未检测到可用的 ego-browser，请先安装并启动 ego-lite。');
      else if (!info.account?.identity_verified) event('identity_required', '设备已连接，请先识别并确认百家号账号身份。', { device: info.device || null });
      else event('paused', '设备已连接；本机自动发布尚未完成实机验证，暂不领取任务。', { device: info.device || null });
    } catch (error) {
      if (error.status === 401 || error.status === 403) { event('device_revoked', '设备令牌已失效或撤销，请重新配对。'); return; }
      event('offline', '服务连接失败，将稍后重试。');
    }
    for (let i = 0; i < 30 && !stopping; i++) await new Promise(resolve => setTimeout(resolve, 1000));
  }
  event('stopped', '本机执行器已停止。');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === 'configure') await configure();
    else if (process.argv[2] === 'run') await run();
    else if (process.argv[2] === 'identify') await bindIdentity();
    else throw new Error('用法：node local-agent/agent.mjs configure | identify | run');
  } catch (error) {
    event('error', error.message || '本机执行器启动失败。');
    process.exitCode = 1;
  }
}
