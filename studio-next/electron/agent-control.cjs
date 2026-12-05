'use strict';

const net = require('node:net');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomBytes, timingSafeEqual } = require('node:crypto');

const MAX_REQUEST = 65536;
const WORLD = 142001;

function isWebUrl(value) {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password; }
  catch { return false; }
}
function isBaijiahao(value) {
  try { const url = new URL(value); return url.hostname === 'baijiahao.baidu.com' || url.hostname.endsWith('.baijiahao.baidu.com'); }
  catch { return true; }
}
function codeValue(value) { return JSON.stringify(value).replace(/</g, '\\u003c'); }

async function startAgentControl({ directory, getTabs, getActive, navigate, isBusy, acquireWrite, homeUrl, onActivity = () => {} }) {
  const secret = randomBytes(32).toString('hex');
  const nonce = randomBytes(16).toString('hex');
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\zhanhui-studio-${nonce}` : path.join(os.tmpdir(), `zhy-${nonce.slice(0, 16)}.sock`);
  const metadata = path.join(directory, `agent-${nonce}.json`);
  const sockets = new Set();
  let active = false;
  let closed = false;
  const server = net.createServer(socket => {
    if (sockets.size >= 8 || closed) { socket.destroy(); return; }
    sockets.add(socket);
    let buffer = Buffer.alloc(0), received = false;
    socket.setTimeout(15000, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', chunk => {
      if (received) { socket.destroy(); return; }
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_REQUEST) { socket.destroy(); return; }
      const end = buffer.indexOf(10);
      if (end < 0) return;
      received = true;
      if (end !== buffer.length - 1) { socket.destroy(); return; }
      let request;
      try { request = JSON.parse(buffer.subarray(0, end).toString('utf8')); }
      catch { socket.end('{"ok":false,"error":"请求格式无效"}\n'); return; }
      const supplied = typeof request?.token === 'string' && /^[a-f0-9]{64}$/.test(request.token) ? Buffer.from(request.token, 'hex') : null;
      if (!supplied || !timingSafeEqual(supplied, Buffer.from(secret, 'hex'))) { socket.end('{"ok":false,"error":"认证失败"}\n'); return; }
      if (active) { socket.end('{"ok":false,"error":"另一个操作正在进行"}\n'); return; }
      active = true;
      const activity = (phase, value) => {
        if (!['navigate', 'snapshot', 'click', 'fill', 'scroll'].includes(request.action) || typeof request.tabId !== 'string' || request.tabId.length > 128) return;
        try { onActivity({ tabId: request.tabId, action: request.action, phase, ...(request.action === 'scroll' && typeof value?.performed === 'boolean' ? { performed: value.performed } : {}) }); } catch {}
      };
      activity('started');
      void handle(request).then(value => { activity('completed', value); socket.end(`${JSON.stringify({ ok: true, value })}\n`); })
        .catch(error => { activity('failed'); socket.end(`${JSON.stringify({ ok: false, error: error.message || '操作失败' })}\n`); })
        .finally(() => { active = false; });
    });
  });
  server.on('error', () => {});

  function isHome(value) { return typeof homeUrl === 'string' && homeUrl.startsWith('file:') && value === homeUrl; }
  function getTab(id, allowHome = false) {
    if (typeof id !== 'string' || id.length > 128) throw new Error('标签页无效');
    const tab = getTabs().find(item => item.id === id);
    if (!tab || tab.id !== getActive() || tab.view.webContents.isDestroyed()) throw new Error('请先切换到目标标签页');
    const url = tab.view.webContents.getURL();
    if (!isWebUrl(url) && !(allowHome && isHome(url))) throw new Error('只支持普通网页');
    return tab;
  }
  function check(tab, version, allowHome = false) {
    if (closed || getActive() !== tab.id || tab.documentVersion !== version || tab.view.webContents.isDestroyed()) throw new Error('页面已切换，请重新读取');
    const url = tab.view.webContents.getURL();
    if (!isWebUrl(url) && !(allowHome && isHome(url))) throw new Error('页面已切换，请重新读取');
  }
  async function handle(request) {
    if (closed) throw new Error('控制通道已关闭');
    if (request.action === 'list') {
      return getTabs().filter(tab => !tab.view.webContents.isDestroyed() && (isWebUrl(tab.view.webContents.getURL()) || isHome(tab.view.webContents.getURL()))).map(tab => ({ id: tab.id, active: tab.id === getActive(), title: tab.view.webContents.getTitle().slice(0, 200), url: isHome(tab.view.webContents.getURL()) ? '' : tab.view.webContents.getURL() }));
    }
    const tab = getTab(request.tabId, request.action === 'navigate'), web = tab.view.webContents, version = tab.documentVersion;
    if (request.action === 'navigate') {
      if (isBusy()) throw new Error('发布准备进行中，暂不能通过控制通道操作');
      if (typeof request.url !== 'string' || request.url.length > 4096 || !isWebUrl(request.url)) throw new Error('网址无效');
      check(tab, version, true);
      if (typeof acquireWrite !== 'function') throw new Error('页面写入保护不可用');
      const release = acquireWrite();
      if (typeof release !== 'function') throw new Error('页面写入保护不可用');
      try {
        check(tab, version, true);
        await navigate(tab.id, request.url);
      } finally { release(); }
      return { accepted: true };
    }
    if (request.action === 'scroll') {
      if (!['up', 'down'].includes(request.direction) || !Number.isInteger(request.pixels) || request.pixels < 1 || request.pixels > 1200) throw new Error('滚动方向或距离无效');
      if (isBusy() || isBaijiahao(web.getURL())) throw new Error('当前页面不能通过通用控制通道修改');
      const currentUrl = web.getURL();
      check(tab, version);
      if (typeof acquireWrite !== 'function') throw new Error('页面写入保护不可用');
      const release = acquireWrite();
      if (typeof release !== 'function') throw new Error('页面写入保护不可用');
      let dispatched = false;
      try {
        check(tab, version);
        if (isBusy() || isBaijiahao(web.getURL()) || web.getURL() !== currentUrl) throw new Error('页面或发布状态已变化，请重新读取');
        const params = codeValue({ url: currentUrl, delta: request.direction === 'up' ? -request.pixels : request.pixels });
        const source = `(() => {
          const request = ${params};
          if (location.href !== request.url) return { error: '页面已切换，请重新读取' };
          const target = document.scrollingElement;
          if (!target) return { error: '无法识别页面滚动区域' };
          const before = target.scrollTop;
          target.scrollTo({ top: before + request.delta, behavior: 'instant' });
          const after = target.scrollTop;
          const performed = after !== before;
          if (performed) {
            try {
              const host = document.createElement('div');
              host.style.cssText = 'all:initial!important;position:fixed!important;right:16px!important;bottom:16px!important;z-index:2147483647!important;pointer-events:none!important';
              const shadow = host.attachShadow({mode:'closed'});
              const label = document.createElement('span');
              label.style.cssText = 'display:block;padding:6px 9px;border-radius:4px;background:#175d51;color:white;font:12px/1.3 system-ui,sans-serif;box-shadow:0 2px 6px #0004';
              label.textContent = request.delta < 0 ? '向上滚动' : '向下滚动';
              shadow.append(label); document.documentElement.append(host); setTimeout(() => host.remove(), 1800);
            } catch {}
          }
          return { performed, before, after };
        })()`;
        dispatched = true;
        const result = await web.executeJavaScriptInIsolatedWorld(WORLD, [{ code: source }], true);
        check(tab, version);
        if (result?.error) throw new Error(result.error);
        if (typeof result?.performed !== 'boolean' || !Number.isFinite(result.before) || !Number.isFinite(result.after)) throw new Error('页面未返回滚动结果');
        return result;
      } catch (error) {
        if (dispatched) throw new Error('滚动结果不确定，请先核对页面');
        throw error;
      } finally { release(); }
    }
    if (!['snapshot', 'click', 'fill'].includes(request.action)) throw new Error('操作不可用');
    if (request.action !== 'snapshot' && (isBusy() || isBaijiahao(web.getURL()))) throw new Error('当前页面不能通过通用控制通道修改');
    if (request.action !== 'snapshot' && (!Number.isInteger(request.ref) || request.ref < 1 || request.ref > 200 || typeof request.snapshotId !== 'string' || !/^[a-f0-9]{32}$/.test(request.snapshotId))) throw new Error('页面引用无效，请重新读取');
    if (request.action === 'fill' && (typeof request.value !== 'string' || request.value.length > 10000)) throw new Error('输入内容无效');
    const snapshotId = request.action === 'snapshot' ? randomBytes(16).toString('hex') : request.snapshotId;
    const input = { action: request.action, ref: request.ref, value: request.value, snapshotId, url: web.getURL() };
    const source = stage => `(() => {
      const request = ${codeValue({ ...input, stage })};
      const visible = node => { const rect = node.getBoundingClientRect(), style = getComputedStyle(node); return node.isConnected && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth && style.visibility === 'visible' && style.display !== 'none'; };
      const showAction = (node, label) => {
        try {
          let marker = globalThis.__zhanhuiMarker;
          if (!marker?.host?.isConnected) {
            const host = document.createElement('div');
            host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;overflow:hidden!important';
            const shadow = host.attachShadow({mode:'closed'});
            const style = document.createElement('style');
            style.textContent = ':host{all:initial}.marker{position:fixed;left:0;top:0;pointer-events:none;transition:transform .18s ease,opacity .2s ease;opacity:0;filter:drop-shadow(0 2px 3px #0006)}.pointer{width:17px;height:22px;background:#0b8f78;clip-path:polygon(0 0,0 100%,34% 73%,56% 100%,70% 92%,48% 66%,85% 66%);border:0}.label{position:absolute;top:19px;left:12px;white-space:nowrap;max-width:180px;padding:4px 8px;border-radius:4px;background:#175d51;color:white;font:12px/1.3 system-ui,sans-serif}';
            const cursor = document.createElement('div'); cursor.className = 'marker';
            const pointer = document.createElement('div'); pointer.className = 'pointer';
            const text = document.createElement('span'); text.className = 'label';
            cursor.append(pointer,text); shadow.append(style,cursor); document.documentElement.append(host);
            marker = globalThis.__zhanhuiMarker = {host,cursor,text,timer:null};
          }
          clearTimeout(marker.timer);
          const rect = node.getBoundingClientRect();
          const x = Math.max(0, Math.min(innerWidth - 1, rect.left + rect.width / 2));
          const y = Math.max(0, Math.min(innerHeight - 1, rect.top + rect.height / 2));
          marker.text.textContent = label;
          marker.cursor.style.transform = 'translate(' + x + 'px,' + y + 'px)';
          marker.cursor.style.opacity = '1';
          marker.timer = setTimeout(() => { marker.host.remove(); if (globalThis.__zhanhuiMarker === marker) delete globalThis.__zhanhuiMarker; }, 1800);
        } catch {}
      };
      if (request.action === 'snapshot') {
        const refs = new Map();
        const nodes = [...document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[contenteditable="true"]')].filter(visible).slice(0,200);
        const items = nodes.map((node,index) => { refs.set(index+1,node); const label = node.getAttribute('aria-label') || node.getAttribute('placeholder') || node.innerText || node.getAttribute('title') || ''; return {ref:index+1,tag:node.tagName.toLowerCase(),role:node.getAttribute('role') || '',label:label.trim().slice(0,200),disabled:!!node.disabled}; });
        globalThis.__zhanhuiRefs = { id: request.snapshotId, refs };
        return { snapshotId:request.snapshotId, title:document.title.slice(0,200), text:(document.body?.innerText || '').slice(0,12000), items };
      }
      const state = globalThis.__zhanhuiRefs;
      const node = state?.id === request.snapshotId ? state.refs.get(request.ref) : null;
      if (location.href !== request.url || !node || !visible(node) || node.disabled) return {error:'页面引用已失效，请重新读取'};
      if (request.action === 'click') {
        if (node.tagName === 'A') { try { const url = new URL(node.href); if (!['http:','https:'].includes(url.protocol) || url.username || url.password) return {error:'链接不可操作'}; } catch { return {error:'链接不可操作'}; } }
        const rect = node.getBoundingClientRect();
        const x = Math.max(0, Math.min(innerWidth - 1, rect.left + rect.width / 2));
        const y = Math.max(0, Math.min(innerHeight - 1, rect.top + rect.height / 2));
        const hit = document.elementFromPoint(x,y);
        if (!hit || (hit !== node && !node.contains(hit))) return {error:'控件被遮挡，请重新读取'};
        if (request.stage === 'preview') { showAction(node,'点击'); return {ready:true}; }
        node.click(); return {performed:true};
      }
      const tag = node.tagName;
      const type = (node.getAttribute('type') || 'text').toLowerCase();
      const autocomplete = (node.getAttribute('autocomplete') || '').toLowerCase();
      if (tag !== 'TEXTAREA' && !(tag === 'INPUT' && ['text','search','url','email','tel'].includes(type))) return {error:'此控件不支持输入'};
      if (/password|one-time-code|cc-|credit-card/.test(autocomplete)) return {error:'此控件不支持输入'};
      const setter = Object.getOwnPropertyDescriptor(tag === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype, 'value')?.set;
      if (!setter || node.readOnly) return {error:'此控件不支持输入'};
      if (request.stage === 'preview') { showAction(node,'填写'); return {ready:true}; }
      setter.call(node,request.value); node.dispatchEvent(new Event('input',{bubbles:true})); node.dispatchEvent(new Event('change',{bubbles:true}));
      return {performed:node.value === request.value};
    })()`;
    check(tab, version);
    let result, dispatched = false;
    try {
      if (request.action === 'snapshot') {
        result = await web.executeJavaScriptInIsolatedWorld(WORLD, [{ code: source('read') }], false);
      } else {
        const preview = await web.executeJavaScriptInIsolatedWorld(WORLD, [{ code: source('preview') }], false);
        if (preview?.error) throw new Error(preview.error);
        if (!preview?.ready) throw new Error('页面未返回结果');
        await new Promise(resolve => setTimeout(resolve, 250));
        check(tab, version);
        if (isBusy() || isBaijiahao(web.getURL()) || web.getURL() !== input.url) throw new Error('页面或发布状态已变化，请重新读取');
        if (typeof acquireWrite !== 'function') throw new Error('页面写入保护不可用');
        const release = acquireWrite();
        if (typeof release !== 'function') throw new Error('页面写入保护不可用');
        try {
          check(tab, version);
          if (isBaijiahao(web.getURL()) || web.getURL() !== input.url) throw new Error('页面已切换，请重新读取');
          dispatched = true;
          result = await web.executeJavaScriptInIsolatedWorld(WORLD, [{ code: source('commit') }], true);
        } finally { release(); }
      }
      check(tab, version);
    } catch (error) {
      if (dispatched) throw new Error('操作结果不确定，页面可能已变化，请先核实，不要直接重试');
      throw error;
    }
    if (result?.error) throw new Error(result.error);
    if (!result) throw new Error('页面未返回结果');
    return result;
  }

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(endpoint, () => { server.removeListener('error', reject); resolve(); }); });
  try {
    if (process.platform !== 'win32') await fs.chmod(endpoint, 0o600);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(metadata, JSON.stringify({ version: 1, endpoint, token: secret, pid: process.pid }), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    server.close();
    if (process.platform !== 'win32') await fs.unlink(endpoint).catch(() => {});
    throw error;
  }
  return {
    metadata,
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(() => resolve()));
      await fs.unlink(metadata).catch(() => {});
      if (process.platform !== 'win32') await fs.unlink(endpoint).catch(() => {});
    }
  };
}

module.exports = { startAgentControl };
