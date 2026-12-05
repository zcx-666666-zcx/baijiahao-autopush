'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const https = require('node:https');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { URL } = require('node:url');

const FEED = 'https://zhanhui.cloud/baijiahao/releases/windows/studio/latest.json';
const ALLOWED_HOST = 'zhanhui.cloud';
const ALLOWED_PREFIX = '/baijiahao/releases/windows/studio/';

function compareVersions(left, right) {
  const a = String(left || '').split('.').map(part => Number.parseInt(part, 10) || 0);
  const b = String(right || '').split('.').map(part => Number.parseInt(part, 10) || 0);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index++) {
    const delta = (a[index] || 0) - (b[index] || 0);
    if (delta > 0) return 1;
    if (delta < 0) return -1;
  }
  return 0;
}

function requestJson(urlText) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlText);
    if (url.protocol !== 'https:' || url.hostname !== ALLOWED_HOST) {
      reject(new Error('更新地址无效'));
      return;
    }
    const transport = url.protocol === 'https:' ? https : http;
    const request = transport.get(url, { headers: { Accept: 'application/json' } }, response => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        requestJson(new URL(response.headers.location, url).href).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`更新清单不可用（${response.statusCode}）`));
        return;
      }
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('更新清单格式无效'));
        }
      });
    });
    request.on('error', () => reject(new Error('无法连接更新服务')));
    request.setTimeout(20000, () => {
      request.destroy();
      reject(new Error('检查更新超时'));
    });
  });
}

function downloadFile(urlText, destination, expectedSize, onProgress) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlText);
    if (url.protocol !== 'https:' || url.hostname !== ALLOWED_HOST || !url.pathname.startsWith(ALLOWED_PREFIX)) {
      reject(new Error('更新包地址无效'));
      return;
    }
    const file = fs.createWriteStream(destination);
    const request = https.get(url, response => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        file.close();
        fs.unlink(destination, () => {});
        downloadFile(new URL(response.headers.location, url).href, destination, expectedSize, onProgress).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        file.close();
        fs.unlink(destination, () => {});
        response.resume();
        reject(new Error(`下载失败（${response.statusCode}）`));
        return;
      }
      const total = Number(response.headers['content-length'] || expectedSize || 0);
      let received = 0;
      response.on('data', chunk => {
        received += chunk.length;
        if (total > 0) onProgress(Math.max(0, Math.min(100, Math.round((received / total) * 100))));
      });
      response.pipe(file);
      file.on('finish', () => file.close(error => {
        if (error) reject(new Error('保存更新包失败'));
        else resolve(received);
      }));
    });
    request.on('error', () => {
      file.close();
      fs.unlink(destination, () => {});
      reject(new Error('下载更新包失败'));
    });
    request.setTimeout(10 * 60 * 1000, () => {
      request.destroy();
      file.close();
      fs.unlink(destination, () => {});
      reject(new Error('下载更新包超时'));
    });
  });
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, ...options });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('error', () => reject(new Error('无法执行更新命令')));
    child.on('exit', code => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || '更新命令失败'));
    });
  });
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new Error('更新清单无效');
  const version = String(manifest.version || '').trim();
  const url = String(manifest.url || '').trim();
  const sha256 = String(manifest.sha256 || '').trim().toLowerCase();
  const size = Number(manifest.size || 0);
  const commit = String(manifest.commit || '').trim();
  const label = String(manifest.label || '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('更新版本无效');
  if (!sha256 || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('更新校验值无效');
  if (!Number.isFinite(size) || size < 1024 * 1024) throw new Error('更新包大小无效');
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname !== ALLOWED_HOST || !parsed.pathname.startsWith(ALLOWED_PREFIX)) {
    throw new Error('更新包地址无效');
  }
  if (!parsed.pathname.endsWith('.zip')) throw new Error('更新包格式无效');
  return { version, url, sha256, size, commit, label };
}

function createUpdater({ app, publish, assertCanInstall }) {
  let state = { phase: 'idle', version: app.getVersion(), message: '' };
  let busy = false;
  let pending = null;
  const set = update => {
    state = { ...state, ...update };
    publish(state);
  };

  function workspaceRoot() {
    if (process.platform !== 'win32') throw new Error('当前系统请使用安装包更新');
    if (!app.isPackaged) throw new Error('开发版本不能安装更新');
    const exe = process.execPath;
    const unpacked = path.dirname(exe);
    if (path.basename(unpacked).toLowerCase() !== 'win-unpacked') throw new Error('当前安装方式不支持便携更新');
    return path.dirname(path.dirname(unpacked));
  }

  async function fetchManifest() {
    return validateManifest(await requestJson(FEED));
  }

  async function check() {
    const manifest = await fetchManifest();
    if (compareVersions(manifest.version, app.getVersion()) <= 0) {
      pending = null;
      set({ phase: 'current', latest: manifest.version, message: '', progress: 0 });
      return state;
    }
    pending = manifest;
    set({ phase: 'available', latest: manifest.version, message: '', progress: 0 });
    return state;
  }

  async function download() {
    if (!pending || state.phase !== 'available') throw new Error('请先检查新版本');
    const manifest = pending;
    const root = workspaceRoot();
    const staging = path.join(root, `.studio-update-${manifest.version}`);
    await fsp.rm(staging, { recursive: true, force: true });
    await fsp.mkdir(staging, { recursive: true });
    const zipPath = path.join(staging, path.basename(new URL(manifest.url).pathname));
    set({ phase: 'downloading', latest: manifest.version, progress: 0, message: '' });
    const received = await downloadFile(manifest.url, zipPath, manifest.size, progress => {
      set({ phase: 'downloading', latest: manifest.version, progress, message: '' });
    });
    if (received !== manifest.size) throw new Error('更新包大小与清单不一致');
    const digest = await sha256File(zipPath);
    if (digest !== manifest.sha256) throw new Error('更新包校验失败');
    pending = { ...manifest, zipPath, staging };
    set({ phase: 'downloaded', latest: manifest.version, progress: 100, message: '' });
    return state;
  }

  async function install() {
    assertCanInstall();
    if (!pending?.zipPath || state.phase !== 'downloaded') throw new Error('请先下载并验证更新');
    const manifest = pending;
    const root = workspaceRoot();
    const folderName = manifest.label || `Zhanhui-Studio-${manifest.version}${manifest.commit ? `-${manifest.commit}` : ''}`;
    const target = path.join(root, folderName);
    await fsp.rm(target, { recursive: true, force: true });
    await fsp.mkdir(target, { recursive: true });
    await run('tar', ['-xf', manifest.zipPath, '-C', target]);
    const exe = path.join(target, 'win-unpacked', 'Zhanhui-Studio.exe');
    await fsp.access(exe);
    const bat = path.join(root, 'Open-Studio.bat');
    await fsp.writeFile(bat, `@echo off\r\nstart "" "${exe}"\r\n`, 'utf8');
    const starter = path.join(manifest.staging, 'launch-update.cmd');
    await fsp.writeFile(starter, `@echo off\r\ntimeout /t 2 /nobreak >nul\r\nstart "" "${exe}"\r\n`, 'utf8');
    spawn('cmd.exe', ['/c', starter], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    app.quit();
    return state;
  }

  async function runAction(action) {
    if (busy) throw new Error('更新操作正在进行');
    if (process.platform !== 'win32') throw new Error('当前系统暂未开放远程更新');
    if (!app.isPackaged) throw new Error('开发版本不能安装更新');
    busy = true;
    try {
      if (action === 'check') {
        set({ phase: 'checking', message: '', progress: 0 });
        return await check();
      }
      if (action === 'download') return await download();
      if (action === 'apply') {
        set({ phase: 'checking', message: '', progress: 0 });
        await check();
        if (state.phase !== 'available') return state;
        await download();
        assertCanInstall();
        return await install();
      }
      if (action === 'install') return await install();
      throw new Error('操作不可用');
    } catch (error) {
      if (state.phase === 'downloaded' && pending?.zipPath) throw error;
      pending = state.phase === 'downloaded' ? pending : null;
      set({
        phase: 'error',
        message: ['请先检查新版本', '请先下载并验证更新', '请先保存或关闭正在编辑的内容，再安装更新', '操作正在进行，请完成后再安装更新'].includes(error.message)
          ? error.message
          : (error.message || '更新失败，请检查网络或稍后重试')
      });
      throw error;
    } finally {
      busy = false;
    }
  }

  return {
    state: () => state,
    check: () => runAction('check'),
    download: () => runAction('download'),
    apply: () => runAction('apply'),
    install: () => runAction('install')
  };
}

module.exports = { createUpdater, FEED };
