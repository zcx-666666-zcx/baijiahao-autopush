'use strict';

const { createHash, createPublicKey, verify } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { spawn } = require('node:child_process');

const FEED = 'https://zhanhui.cloud/baijiahao/releases/windows/latest.json';
const RELEASE_PATH = '/baijiahao/releases/windows/';
const MAX_BYTES = 600 * 1024 * 1024;

function manifestPayload(item) {
  return Buffer.from(`baijiahao-update-v1\n${item.version}\n${item.url}\n${item.sha256}\n${item.size}\n`, 'utf8');
}
function versionParts(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/.test(value)) throw new Error('版本号无效');
  return value.split('.').map(Number);
}
function validateManifest(item, publicKey, currentVersion) {
  if (!publicKey) throw new Error('更新服务尚未配置');
  const current = versionParts(currentVersion);
  const next = versionParts(item?.version);
  let url;
  try { url = new URL(item.url); } catch { throw new Error('更新地址无效'); }
  if (url.origin !== 'https://zhanhui.cloud' || !url.pathname.startsWith(RELEASE_PATH) ||
      !/^[-a-zA-Z0-9._/]+\.zip$/.test(url.pathname) || url.search || url.hash || url.username || url.password ||
      !/^[a-f0-9]{64}$/.test(item.sha256 || '') || !Number.isSafeInteger(item.size) || item.size < 1 || item.size > MAX_BYTES ||
      typeof item.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(item.signature)) throw new Error('更新信息无效');
  let trusted = false;
  try { trusted = createPublicKey(publicKey).asymmetricKeyType === 'ed25519' && verify(null, manifestPayload(item), publicKey, Buffer.from(item.signature, 'base64')); } catch {}
  if (!trusted) throw new Error('更新签名校验失败');
  const compare = next.findIndex((value, index) => value !== current[index]);
  if (compare >= 0 && next[compare] < current[compare]) throw new Error('拒绝安装旧版本');
  return { version: item.version, url: url.href, sha256: item.sha256, size: item.size, available: compare >= 0 };
}

async function checkWindowsUpdate({ publicKey, currentVersion, fetchImpl = fetch }) {
  if (!publicKey) return { available: false, configured: false };
  const response = await fetchImpl(FEED, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('无法获取更新信息');
  const length = Number(response.headers.get('content-length'));
  if (length > 16384) throw new Error('更新信息过大');
  const reader = response.body.getReader();
  let bytes = 0;
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 16384) { await reader.cancel(); throw new Error('更新信息过大'); }
    chunks.push(Buffer.from(value));
  }
  let item;
  try { item = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('更新信息无效'); }
  return { ...validateManifest(item, publicKey, currentVersion), configured: true };
}

async function downloadWindowsUpdate(release, destination, fetchImpl = fetch) {
  const response = await fetchImpl(release.url, { redirect: 'error', signal: AbortSignal.timeout(600000) });
  if (!response.ok || !response.body) throw new Error('下载更新失败');
  const hash = createHash('sha256');
  let bytes = 0;
  const meter = new Transform({ transform(chunk, _encoding, callback) {
    bytes += chunk.length;
    if (bytes > release.size) return callback(new Error('更新文件大小不符'));
    hash.update(chunk); callback(null, chunk);
  } });
  try {
    await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
    if (bytes !== release.size || hash.digest('hex') !== release.sha256) throw new Error('更新文件校验失败');
  } catch (error) { await fs.rm(destination, { force: true }); throw error; }
}

async function launchWindowsInstaller({ archive, release, workspace, pid = process.pid }) {
  if (process.platform !== 'win32') throw new Error('仅支持 Windows 更新');
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = path.join(__dirname, 'windows-update-install.ps1');
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Archive', archive, '-Workspace', workspace, '-Version', release.version, '-Sha256', release.sha256, '-AppPid', String(pid)],
  { detached: true, stdio: 'ignore', windowsHide: true });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.unref();
}

module.exports = { FEED, manifestPayload, validateManifest, checkWindowsUpdate, downloadWindowsUpdate, launchWindowsInstaller };
