'use strict';

const { app, BrowserWindow, WebContentsView, ipcMain, dialog, session, safeStorage, nativeImage } = require('electron');
const { Worker } = require('node:worker_threads');
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createGeneration } = require('./generation.cjs');
const { autoUpdater } = require('electron-updater');
const { createUpdater } = require('./updater.cjs');
const { startAgentControl } = require('./agent-control.cjs');
const { verifyPublicArticle } = require('./publication-public-check.cjs');

function startupLog(message) {
  try {
    const line = `${new Date().toISOString()} ${message}\n`;
    fs.appendFileSync(path.join(app.getPath('userData'), 'startup.log'), line);
  } catch {}
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const home = pathToFileURL(path.join(__dirname, 'newtab.html')).href;
const tabs = new Map();
let currentTab;
let mainWindow;
let database;
let databaseError;
let nextRequest = 0;
const pending = new Map();
let pageBounds = { x: 0, y: 0, width: 0, height: 0 };
let browserPanelOpen = false;
let visibleTab = null;
let agentControl = null;
let agentControlBusy = false;
let agentWriteBusy = false;
let workStatus = { unsaved: false, busy: false };
let closePromptOpen = false;
let allowWindowClose = false;
const thumbnailCache = new Map();
const thumbnailPending = new Map();
let thumbnailActive = 0;
const thumbnailQueue = [];
async function makeThumbnail(id) {
  if (thumbnailPending.has(id)) return thumbnailPending.get(id);
  const request = (async () => {
    const image = await db('imagePath', id);
    if (thumbnailCache.has(image.digest)) {
      const cached = thumbnailCache.get(image.digest);
      thumbnailCache.delete(image.digest); thumbnailCache.set(image.digest, cached);
      return cached;
    }
    if (thumbnailActive >= 2) await new Promise(resolve => thumbnailQueue.push(resolve));
    else thumbnailActive++;
    try {
      const result = await nativeImage.createThumbnailFromPath(image.path, { width: 192, height: 192 });
      if (result.isEmpty()) throw new Error('无法显示图片缩略图');
      const data = result.toDataURL();
      thumbnailCache.set(image.digest, data);
      if (thumbnailCache.size > 64) thumbnailCache.delete(thumbnailCache.keys().next().value);
      return data;
    } finally {
      const next = thumbnailQueue.shift();
      if (next) next(); else thumbnailActive--;
    }
  })();
  thumbnailPending.set(id, request);
  try { return await request; } finally { thumbnailPending.delete(id); }
}
app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

function db(action, payload) {
  return new Promise((resolve, reject) => {
    if (databaseError) { reject(databaseError); return; }
    const id = ++nextRequest;
    pending.set(id, { resolve, reject });
    try { database.postMessage({ id, action, payload }); }
    catch (error) { pending.delete(id); reject(error); }
  });
}
function validWebUrl(value) {
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password; }
  catch { return false; }
}
function toUrl(value) {
  const input = String(value || '').trim();
  if (!input) return home;
  if (input.length > 4096 || /[\x00-\x1f\x7f]/.test(input)) throw new Error('网址无效');
  const candidate = /^(https?:\/\/|localhost(?::|\/|$)|[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[:/?#]|$))/i.test(input);
  if (!candidate) return `https://www.baidu.com/s?wd=${encodeURIComponent(input)}`;
  const url = /^https?:\/\//i.test(input) ? input : `https://${input}`;
  if (!validWebUrl(url)) throw new Error('只支持普通网页地址');
  return url;
}
function snapshot() {
  return { active: currentTab, tabs: [...tabs.values()].map(({ id, view }) => {
    const web = view.webContents, url = web.getURL();
    return { id, title: url === home ? '新标签页' : (web.getTitle() || '新标签页'), url: url === home ? '' : url,
      loading: web.isLoading(), back: web.navigationHistory.canGoBack(), forward: web.navigationHistory.canGoForward() };
  }) };
}
function notify() { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('browser:changed', snapshot()); }
function automationEvent(step, phase, message, tabId = currentTab) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('studio:automation-event', { step, phase, message, tabId });
}
function showAutomationStatus(tabId, phase, label) {
  const tab = tabs.get(tabId), web = tab?.view.webContents;
  if (!web || web.isDestroyed() || tabId !== currentTab || !validWebUrl(web.getURL())) return;
  const input = JSON.stringify({ phase, label }).replace(/</g, '\\u003c');
  const source = `(() => {
    const data = ${input};
    let marker = globalThis.__zhanhuiStatus;
    if (!marker?.host?.isConnected) {
      const host = document.createElement('div');
      host.style.cssText = 'all:initial!important;position:fixed!important;right:16px!important;top:16px!important;z-index:2147483646!important;pointer-events:none!important';
      const shadow = host.attachShadow({mode:'closed'});
      const style = document.createElement('style');
      style.textContent = '.status{max-width:280px;padding:9px 12px;border-radius:5px;background:#173f3a;color:white;font:13px/1.4 system-ui,sans-serif;box-shadow:0 3px 12px #0004}.error{background:#8a4d32}';
      const status = document.createElement('div'); status.className='status'; shadow.append(style,status); document.documentElement.append(host);
      marker = globalThis.__zhanhuiStatus = {host,status,timer:null};
    }
    clearTimeout(marker.timer);
    marker.status.className = data.phase === 'error' ? 'status error' : 'status';
    marker.status.textContent = data.label;
    marker.timer = setTimeout(() => { marker.host.remove(); if (globalThis.__zhanhuiStatus === marker) delete globalThis.__zhanhuiStatus; }, 3000);
  })()`;
  void web.executeJavaScriptInIsolatedWorld(142002, [{ code: source }]).catch(() => {});
}
async function showAutomationPointer(web, x, y, label) {
  const data = JSON.stringify({ x, y, label }).replace(/</g, '\\u003c');
  const source = `(() => {
    const data = ${data};
    const host = document.createElement('div');
    host.style.cssText = 'all:initial!important;position:fixed!important;left:' + data.x + 'px!important;top:' + data.y + 'px!important;z-index:2147483647!important;pointer-events:none!important';
    const shadow = host.attachShadow({mode:'closed'});
    const style = document.createElement('style');
    style.textContent = '.pointer{width:16px;height:21px;background:#0b8f78;clip-path:polygon(0 0,0 100%,34% 73%,56% 100%,70% 92%,48% 66%,85% 66%);filter:drop-shadow(0 2px 2px #0007)}.label{position:absolute;top:17px;left:10px;padding:4px 7px;border-radius:4px;white-space:nowrap;background:#175d51;color:white;font:12px/1.3 system-ui,sans-serif}';
    const cursor = document.createElement('div'); cursor.className='pointer';
    const text = document.createElement('span'); text.className='label'; text.textContent=data.label;
    shadow.append(style,cursor,text); document.documentElement.append(host); setTimeout(() => host.remove(), 1800);
  })()`;
  try { await web.executeJavaScriptInIsolatedWorld(142002, [{ code: source }]); } catch {}
}
async function reportAutomation(step, label, operation, success = '已完成', finishPhase = () => 'success') {
  const tabId = currentTab;
  automationEvent(step, 'running', label, tabId);
  showAutomationStatus(tabId, 'running', label);
  try {
    const result = await operation();
    const message = typeof success === 'function' ? success(result) : success;
    const phase = finishPhase(result);
    automationEvent(step, phase, message, tabId);
    showAutomationStatus(tabId, phase, message);
    return result;
  } catch (error) {
    automationEvent(step, 'error', error.message || '操作未完成', tabId);
    showAutomationStatus(tabId, 'error', error.message || '操作未完成');
    throw error;
  }
}
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
function layout() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const [width, height] = mainWindow.getContentSize();
  const x = Math.max(0, Math.min(width, Math.round(pageBounds.x)));
  const y = Math.max(0, Math.min(height, Math.round(pageBounds.y)));
  const w = Math.max(0, Math.min(width - x, Math.round(pageBounds.width)));
  const h = Math.max(0, Math.min(height - y, Math.round(pageBounds.height)));
  const next = !browserPanelOpen && w > 0 && h > 0 ? tabs.get(currentTab) : undefined;
  if (visibleTab && visibleTab !== next) {
    visibleTab.view.setVisible(false);
    visibleTab = null;
  }
  if (!next) return;
  const previous = next.bounds;
  if (!previous || previous.x !== x || previous.y !== y || previous.width !== w || previous.height !== h) {
    next.bounds = { x, y, width: w, height: h };
    next.view.setBounds(next.bounds);
  }
  if (visibleTab === next) return;
  next.view.setVisible(true);
  visibleTab = next;
}
async function addTab(address = '') {
  if (tabs.size >= 24) throw new Error('标签页数量已达上限');
  const id = randomUUID();
  const view = new WebContentsView({ webPreferences: { partition: 'persist:studio-sites', sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const web = view.webContents;
  const tab = { id, view, documentVersion: 0 };
  tabs.set(id, tab);
  view.setVisible(false);
  mainWindow.contentView.addChildView(view);
  currentTab = id;
  web.setWindowOpenHandler(({ url }) => { if (validWebUrl(url)) void addTab(url); return { action: 'deny' }; });
  web.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) tab.documentVersion++;
  });
  web.on('render-process-gone', () => { tab.documentVersion++; });
  web.on('will-navigate', (event, url) => { if (url !== home && !validWebUrl(url)) event.preventDefault(); });
  web.on('will-redirect', (event, url) => { if (!validWebUrl(url)) event.preventDefault(); });
  for (const name of ['page-title-updated', 'did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page']) web.on(name, notify);
  web.on('did-finish-load', () => {
    const url = web.getURL();
    if (validWebUrl(url)) void db('recordVisit', { url, title: web.getTitle() }).catch(() => {});
  });
  layout(); notify();
  try { await web.loadURL(toUrl(address)); } catch { notify(); }
  return id;
}
async function browserCommand(action, value) {
  const tab = tabs.get(currentTab), web = tab?.view.webContents;
  switch (action) {
    case 'new': return addTab(value || '');
    case 'activate': if (tabs.has(value)) currentTab = value; break;
    case 'close': {
      const closing = tabs.get(value);
      if (!closing) break;
      if (visibleTab === closing) visibleTab = null;
      tabs.delete(value); mainWindow.contentView.removeChildView(closing.view); closing.view.webContents.close();
      if (!tabs.size) return addTab();
      if (currentTab === value) currentTab = [...tabs.keys()].at(-1);
      break;
    }
    case 'navigate': if (web) await web.loadURL(toUrl(value)); break;
    case 'back': if (web?.navigationHistory.canGoBack()) web.navigationHistory.goBack(); break;
    case 'forward': if (web?.navigationHistory.canGoForward()) web.navigationHistory.goForward(); break;
    case 'reload': web?.reload(); break;
    case 'home': if (web) await web.loadURL(home); break;
    default: throw new Error('操作不可用');
  }
  layout(); notify(); return true;
}
function trusted(event) { return event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame; }
function isBaijiahaoEditor(url) {
  try {
    const parsed = new URL(url);
    return parsed.origin === 'https://baijiahao.baidu.com' && parsed.pathname === '/builder/rc/edit' && parsed.searchParams.get('type') === 'news';
  } catch { return false; }
}
async function readBaijiahaoIdentity(web) {
  if (!web || web.isDestroyed() || !isBaijiahaoEditor(web.getURL())) throw new Error('请先打开百家号图文编辑页');
  const value = await web.executeJavaScript(`(() => {
    const url = new URL(location.href);
    if (url.origin !== 'https://baijiahao.baidu.com' || url.pathname !== '/builder/rc/edit' || url.searchParams.get('type') !== 'news') return null;
    return typeof window.user_id === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(window.user_id) ? window.user_id : null;
  })()`);
  if (!value || web.isDestroyed() || !isBaijiahaoEditor(web.getURL())) throw new Error('无法识别百家号账号，请确认已登录');
  return createHash('sha256').update('baijiahao-account-v1\0').update(value).digest('hex');
}
async function currentBaijiahaoIdentity() {
  const tab = tabs.get(currentTab), web = tab?.view.webContents;
  const digest = await readBaijiahaoIdentity(web);
  if (tabs.get(currentTab) !== tab) throw new Error('页面已切换，请重新识别账号');
  return { suffix: digest.slice(-8) };
}
async function inspectPublicationHistory(articleId, attemptId) {
  if (agentWriteBusy || preparation || preparationBusy || preparingText || selectingImage || openingImage) throw new Error('请先结束当前发布准备或浏览器操作');
  const tab = tabs.get(currentTab), web = tab?.view.webContents;
  const isHistory = url => {
    try { const parsed = new URL(url); return parsed.origin === 'https://baijiahao.baidu.com' && parsed.pathname === '/builder/rc/content'; }
    catch { return false; }
  };
  if (!web || web.isDestroyed() || !isHistory(web.getURL())) throw new Error('请先在右侧打开百家号作品管理页');
  const version = tab.documentVersion;
  const expected = await db('publicationReconciliation', { articleId, attemptId });
  const sameTab = () => tabs.get(currentTab) === tab && !web.isDestroyed() && tab.documentVersion === version && isHistory(web.getURL());
  if (!sameTab()) throw new Error('作品管理页面已变化，请重新核对');
  const source = `(() => {
    if (location.origin !== 'https://baijiahao.baidu.com' || location.pathname !== '/builder/rc/content') return {error:'页面已切换'};
    if (typeof window.user_id !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(window.user_id)) return {error:'无法识别当前账号'};
    const rows = [...document.querySelectorAll('.client_pages_content_v2_components_articleItem')];
    const visible = element => !!element && element.getClientRects().length > 0;
    const totals = [...document.querySelectorAll('.client_pages_content_v2_components_search .total')].filter(visible);
    const empty = [...document.querySelectorAll('.cheetah-empty .cheetah-empty-description')].filter(element => visible(element) && element.textContent.trim() === '暂无数据');
    const emptyLoaded = rows.length === 0 && totals.length === 1 && totals[0].textContent.replace(/\\s/g, '') === '共0篇' && empty.length === 1;
    const title = ${JSON.stringify(expected.title).replace(/</g, '\\u003c')};
    const results = [];
    for (const row of rows) {
      const anchor = row.querySelector('.article-info .title a[href]');
      if (!anchor || anchor.textContent.trim() !== title.trim()) continue;
      let url;
      try { url = new URL(anchor.href); } catch { continue; }
      if (!['http:', 'https:'].includes(url.protocol) || url.hostname !== 'baijiahao.baidu.com' || url.pathname !== '/s' || !/^\\d+$/.test(url.searchParams.get('id') || '')) continue;
      const text = row.innerText || '';
      const statuses = ['已发布','待发布','审核中','未通过','已撤回','草稿'].filter(value => text.includes(value));
      results.push({ id: url.searchParams.get('id'), status: statuses.length === 1 ? statuses[0] : '状态待核实' });
    }
    return { userId: window.user_id, loaded: rows.length > 0 || emptyLoaded, results: results.slice(0,10), truncated: results.length > 10 };
  })()`;
  const result = await web.executeJavaScript(source);
  if (!sameTab()) throw new Error('作品管理页面已变化，请重新核对');
  if (result?.error) throw new Error(result.error);
  if (!result || typeof result.userId !== 'string' || !Array.isArray(result.results)) throw new Error('无法读取作品管理页');
  const actual = createHash('sha256').update('baijiahao-account-v1\0').update(result.userId).digest('hex');
  if (actual !== expected.accountId) throw new Error('当前百家号账号与发布记录不一致');
  const platformStatuses = new Map([['待发布', 'submitted'], ['审核中', 'review'], ['已发布', 'published']]);
  const candidates = result.results.map(item => ({
    ...item, platformStatus: platformStatuses.get(item.status) ?? null
  }));
  return { loaded: result.loaded === true, candidates, truncated: result.truncated === true };
}
let resolvingHistory = false;
async function resolveNotPublished(articleId, attemptId, notes) {
  if (resolvingHistory || preparation || preparationBusy || preparingText || selectingImage || openingImage) throw new Error('正在处理文章，请稍候');
  if (typeof notes !== 'string' || notes.trim().length < 10 || notes.length > 500) throw new Error('请填写 10 至 500 字的核对说明');
  resolvingHistory = true;
  try {
    const initial = await inspectPublicationHistory(articleId, attemptId);
    if (!initial.loaded) throw new Error('请先等待百家号作品管理页加载');
    const expected = await db('publicationReconciliation', { articleId, attemptId });
    const answer = await dialog.showMessageBox(mainWindow, {
      type: 'warning', title: '确认未发布',
      message: '确认这次操作没有提交或发布该文章？',
      detail: '请先在百家号逐页核对作品、待发布、审核和草稿。仅当前页没有同名文章不能证明未发布。确认后这篇文章才可以重新准备；操作会记录在本机。',
      buttons: ['继续核对', '已核实未发布'], defaultId: 0, cancelId: 0, noLink: true
    });
    if (answer.response !== 1) return { cancelled: true };
    const checked = await inspectPublicationHistory(articleId, attemptId);
    if (!checked.loaded) throw new Error('作品管理页面已变化，请重新核对');
    const result = await db('resolvePublicationNotPublished', { articleId, attemptId, accountId: expected.accountId, notes });
    return result;
  } finally { resolvingHistory = false; }
}
async function resolveSubmitted(articleId, attemptId, workId, platformStatus, notes) {
  if (resolvingHistory || agentWriteBusy || preparation || preparationBusy || preparingText || selectingImage || openingImage) throw new Error('正在处理文章，请稍候');
  if (typeof workId !== 'string' || !/^\d{1,40}$/.test(workId) || !['submitted', 'review', 'published'].includes(platformStatus)) throw new Error('作品信息无效');
  if (typeof notes !== 'string' || notes.trim().length < 10 || notes.length > 500) throw new Error('请填写 10 至 500 字的核对说明');
  resolvingHistory = true;
  try {
    const check = async () => {
      const result = await inspectPublicationHistory(articleId, attemptId);
      const matches = result.candidates.filter(item => item.id === workId);
      if (!result.loaded || result.truncated || matches.length !== 1 || matches[0].platformStatus !== platformStatus) {
        throw new Error('当前页无法唯一确认该作品和状态，请重新核对');
      }
    };
    await check();
    const expected = await db('publicationReconciliation', { articleId, attemptId });
    const answer = await dialog.showMessageBox(mainWindow, {
      type: 'warning', title: '记录提交核对结果', message: '确认这是本次操作对应的作品？',
      detail: `作品 ID ${workId}。请确认账号、内容和提交时间。确认后保留防重复发布记录。`,
      buttons: ['继续核对', '确认记录'], defaultId: 0, cancelId: 0, noLink: true
    });
    if (answer.response !== 1) return { cancelled: true };
    await check();
    return await db('confirmPublication', { articleId, attemptId, accountId: expected.accountId, workId, platformStatus, notes });
  } finally { resolvingHistory = false; }
}
let preparingText = false;
let selectingImage = false;
let openingImage = false;
let preparation = null;
let preparationBusy = false;
let bodyImageSequence = null;
let coverImageSequence = null;
let publishPipeline = null;
const COVER_SLOTS = Object.freeze([
  { position: 0, imageIndex: 0, step: 'cover-image-1' },
  { position: 1, imageIndex: 2, step: 'cover-image-3' },
  { position: 2, imageIndex: 3, step: 'cover-image-4' }
]);
function imageSequenceBusy() {
  return Boolean(bodyImageSequence || coverImageSequence);
}
function publishBusy() {
  return Boolean(publishPipeline || imageSequenceBusy());
}
function stopPublishSequences(articleId) {
  if (publishPipeline && (!articleId || preparation?.articleId === articleId)) publishPipeline.stopped = true;
  if (bodyImageSequence && (!articleId || preparation?.articleId === articleId)) bodyImageSequence.stopped = true;
  if (coverImageSequence && (!articleId || preparation?.articleId === articleId)) coverImageSequence.stopped = true;
}
async function verifyPreparation(articleId) {
  const current = preparation;
  if (!current || current.articleId !== articleId) throw new Error('请先开始该文章的发布准备');
  if (tabs.get(currentTab) !== current.tab || current.web.isDestroyed()) throw new Error('请切回开始准备时的百家号标签页');
  if (current.tab.documentVersion !== current.documentVersion) throw new Error('编辑页面已刷新或跳转，请结束准备并核实草稿');
  const identity = await readBaijiahaoIdentity(current.web);
  if (preparation !== current || tabs.get(currentTab) !== current.tab || current.tab.documentVersion !== current.documentVersion || identity !== current.accountId) throw new Error('百家号账号或页面已变化，请结束准备后重新核对');
  return current;
}
async function startPreparation(articleId) {
  if (agentWriteBusy || preparation || preparationBusy || resolvingHistory) throw new Error('已有发布准备或浏览器操作正在进行');
  preparationBusy = true;
  let attempt;
  try {
    const tab = tabs.get(currentTab), web = tab?.view.webContents;
    const documentVersion = tab?.documentVersion;
    const accountId = await readBaijiahaoIdentity(web);
    if (tabs.get(currentTab) !== tab || tab.documentVersion !== documentVersion) throw new Error('页面已切换，请重试');
    attempt = await db('beginPublication', { articleId, accountId });
    if (tabs.get(currentTab) !== tab || tab.documentVersion !== documentVersion || await readBaijiahaoIdentity(web) !== accountId || tabs.get(currentTab) !== tab || tab.documentVersion !== documentVersion) throw new Error('百家号账号或页面已变化，请重试');
    preparation = { id: attempt.id, articleId, accountId, fingerprint: attempt.fingerprint, tab, web, documentVersion };
    return { articleId, suffix: accountId.slice(-8) };
  } catch (error) {
    if (attempt) {
      try { await db('finishPublication', { id: attempt.id, state: 'cancelled' }); }
      catch { throw new Error('准备中断，记录未能关闭；请重启应用后核对'); }
    }
    throw error;
  } finally { preparationBusy = false; }
}
async function cancelPreparation() {
  if (preparationBusy || preparingText || selectingImage || openingImage) throw new Error('正在处理文章，请稍候');
  if (!preparation) return true;
  preparationBusy = true;
  try { const result = await db('finishPublication', { id: preparation.id, state: 'cancelled' }); preparation = null; return result; }
  finally { preparationBusy = false; }
}
async function openBodyImageDialog(articleId, index) {
  if (preparationBusy || preparingText || selectingImage || openingImage) throw new Error('正在处理文章，请稍候');
  if (!Number.isInteger(index) || index < 0 || index > 3) throw new Error('图片位置无效');
  openingImage = true;
  try {
    const current = await verifyPreparation(articleId);
    const { article } = await db('getPreparation', { id: current.id, accountId: current.accountId });
    await verifyPreparation(articleId);
    const expected = { title: article.title, paragraphs: article.body.split(/\n\s*\n/).map(value => value.trim()).filter(Boolean), index };
    const source = `(() => {
      const expected = ${JSON.stringify(expected).replace(/</g, '\\u003c')};
      const url = new URL(location.href);
      if (url.origin !== 'https://baijiahao.baidu.com' || url.pathname !== '/builder/rc/edit' || url.searchParams.get('type') !== 'news') return {error:'页面已切换'};
      const visible = element => !!element && element.getClientRects().length > 0;
      if ([...document.querySelectorAll('[role="dialog"]')].some(visible)) return {error:'请先关闭编辑页弹窗'};
      const titles = [...document.querySelectorAll('[contenteditable="true"]')].filter(visible);
      const frame = document.querySelector('iframe#ueditor_0');
      const inner = frame?.contentDocument, body = inner?.body;
      if (titles.length !== 1 || !body || !visible(frame) || body.contentEditable !== 'true') return {error:'未识别到正文编辑器'};
      const normalize = value => value.replace(/\\r/g, '').replace(/\\u00a0/g, ' ').trim();
      const blocks = [...body.children].filter(element => normalize(element.innerText || ''));
      if (normalize(titles[0].innerText) !== normalize(expected.title) || expected.paragraphs.length !== 4 || blocks.length !== 4 || blocks.some((element, i) => !['P','DIV'].includes(element.tagName) || normalize(element.innerText) !== normalize(expected.paragraphs[i]))) return {error:'标题或正文与本地不一致，请先核对'};
      const images = [...body.querySelectorAll('img')];
      if (images.length !== expected.index) return {error:'正文图片数量与选择的顺序不一致，请先核对'};
      const after = (first, second) => !first.contains(second) && !second.contains(first) && Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
      const placement = [[0,1],[0,1],[1,2],[2,3]];
      for (let i = 0; i < images.length; i++) {
        const [left, right] = placement[i];
        if (!after(blocks[left], images[i]) || !after(images[i], blocks[right]) || (i && !after(images[i-1], images[i]))) return {error:'已有图片位置与文章顺序不一致，请先核对'};
      }
      let anchor = expected.index === 1 ? images[0] : blocks[expected.index < 2 ? 0 : expected.index - 1];
      while (anchor && anchor.parentElement !== body) anchor = anchor.parentElement;
      if (!anchor || anchor.parentElement !== body) return {error:'无法定位图片插入位置'};
      const controls = [...document.querySelectorAll('.edui-for-insertimage .edui-button-body')].filter(visible);
      if (controls.length !== 1) return {error:'未识别到图片工具'};
      body.focus();
      const range = inner.createRange(); range.setStartAfter(anchor); range.collapse(true);
      const selection = inner.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      const rect = controls[0].getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1 || rect.left < 0 || rect.top < 0 || rect.right > innerWidth || rect.bottom > innerHeight) return {error:'请先将正文工具栏滚动到可见区域'};
      const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
      const hit = document.elementFromPoint(x, y);
      if (!hit || !controls[0].contains(hit)) return {error:'图片工具栏被遮挡，请检查页面'};
      return {x, y};
    })()`;
    const target = await current.web.executeJavaScript(source, true);
    if (target?.error) throw new Error(target.error);
    if (!Number.isInteger(target?.x) || !Number.isInteger(target?.y)) throw new Error('无法定位图片工具');
    await showAutomationPointer(current.web, target.x, target.y, '打开图片上传');
    await verifyPreparation(articleId);
    const finalTarget = await current.web.executeJavaScript(source, true);
    if (finalTarget?.error) throw new Error(finalTarget.error);
    if (tabs.get(currentTab) !== current.tab || current.tab.documentVersion !== current.documentVersion || finalTarget?.x !== target.x || finalTarget?.y !== target.y) {
      throw new Error('图片工具位置已变化，请重新核对页面');
    }
    current.web.sendInputEvent({ type: 'mouseDown', x: target.x, y: target.y, button: 'left', clickCount: 1 });
    current.web.sendInputEvent({ type: 'mouseUp', x: target.x, y: target.y, button: 'left', clickCount: 1 });
    const opened = await current.web.executeJavaScript(`new Promise(resolve => {
      const ready = () => [...document.querySelectorAll('[role="dialog"]')].some(dialog => dialog.getClientRects().length && [...dialog.querySelectorAll('[role="tabpanel"]')].some(panel => panel.classList.contains('cheetah-tabs-tabpane-active') && panel.getClientRects().length && panel.querySelector('input[type="file"][name="media"][accept="image/*"][multiple]')));
      if (ready()) return resolve(true);
      const observer = new MutationObserver(() => { if (ready()) { observer.disconnect(); clearTimeout(timer); resolve(true); } });
      observer.observe(document.documentElement, {childList:true,subtree:true,attributes:true});
      const timer = setTimeout(() => { observer.disconnect(); resolve(false); }, 6000);
    })`);
    await verifyPreparation(articleId);
    if (!opened) throw new Error('图片弹窗未能确认，请检查页面');
    return true;
  } finally { openingImage = false; }
}
async function inspectPreparedPage(articleId, alreadyLocked = false, articleSnapshot = null, waitForImages = false) {
  if (!alreadyLocked && (preparationBusy || preparingText || selectingImage || openingImage)) throw new Error('正在处理文章，请稍候');
  if (!alreadyLocked) preparationBusy = true;
  try {
    const current = await verifyPreparation(articleId);
    const article = articleSnapshot || (await db('getPreparation', { id: current.id, accountId: current.accountId })).article;
    await verifyPreparation(articleId);
    const expected = { title: article.title, paragraphs: article.body.split(/\n\s*\n/).map(value => value.trim()).filter(Boolean), waitForImages };
    const source = `(() => {
      const expected = ${JSON.stringify(expected).replace(/</g, '\\u003c')};
      const url = new URL(location.href);
      if (url.origin !== 'https://baijiahao.baidu.com' || url.pathname !== '/builder/rc/edit' || url.searchParams.get('type') !== 'news') return {error:'页面已切换'};
      const visible = element => !!element && element.getClientRects().length > 0;
      if ([...document.querySelectorAll('[role="dialog"]')].some(visible)) return expected.waitForImages ? {waitingForDialog: true} : {error:'请先关闭编辑页弹窗'};
      const titles = [...document.querySelectorAll('[contenteditable="true"]')].filter(visible);
      const frame = document.querySelector('iframe#ueditor_0');
      const body = frame?.contentDocument?.body;
      if (titles.length !== 1 || !body || !visible(frame)) return {error:'未识别到编辑器，请确认已登录并等待页面加载'};
      const normalize = value => value.replace(/\\r/g, '').replace(/\\u00a0/g, ' ').trim();
      const blocks = [...body.children].filter(element => normalize(element.innerText || ''));
      const titleMatches = normalize(titles[0].innerText) === normalize(expected.title);
      const textMatches = blocks.length === expected.paragraphs.length && blocks.every((element, index) => ['P','DIV'].includes(element.tagName) && normalize(element.innerText) === normalize(expected.paragraphs[index]));
      const images = [...body.querySelectorAll('img')];
      const imagesLoaded = images.every(image => image.complete && image.naturalWidth > 0 && image.naturalHeight > 0);
      const bodyImagesLoaded = images.length === 4 && imagesLoaded;
      const after = (first, second) => !first.contains(second) && !second.contains(first) && Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
      const positions = [[0,1],[0,1],[1,2],[2,3]];
      const positionsMatch = blocks.length === 4 && images.length <= 4 && images.every((image, index) => {
        const [left, right] = positions[index];
        return after(blocks[left], image) && after(image, blocks[right]) && (!index || after(images[index - 1], image));
      });
      const cover = document.querySelector('input[name="cover"][value="three"]');
      const coverSection = cover?.closest('.cover-radio-group')?.parentElement;
      const lists = coverSection ? [...coverSection.children].filter(element => [...element.classList].some(name => /^FeEditorApp-.*-three$/.test(name))) : [];
      const slots = lists.length === 1 && visible(lists[0]) ? [...lists[0].children].filter(visible) : [];
      const emptyCovers = cover?.checked && slots.length === 3 ? slots.filter(slot => [...slot.querySelectorAll('div')].some(node => visible(node) && node.children.length === 0 && node.textContent.trim() === '选择封面')).length : null;
      const coversLoaded = cover?.checked && slots.length === 3 && slots.every(slot => {
        const previews = [...slot.querySelectorAll('img')].filter(visible);
        return previews.length === 1 && previews[0].complete && previews[0].naturalWidth > 0 && previews[0].naturalHeight > 0;
      });
      const optionState = selector => {
        const labels = [...document.querySelectorAll(selector)].map(node => node.closest('label')).filter(visible);
        if (labels.length !== 1) return null;
        const boxes = labels[0].querySelectorAll('input[type="checkbox"]');
        return boxes.length === 1 && !boxes[0].disabled ? boxes[0].checked : null;
      };
      return {titleMatches, textMatches, paragraphs: blocks.length, images: images.length, positionsMatch, imagesLoaded,
        imagePositionsMatch: images.length === 4 && positionsMatch, bodyImagesLoaded,
        threeCovers: cover && visible(cover.closest('label')) ? cover.checked : null, emptyCovers, coversLoaded,
        autoVideo: optionState('.ttv'), autoPodcast: optionState('.ai_tts'), aiDeclaration: optionState('.aigc_bjh_status')};
    })()`;
    const result = await current.web.executeJavaScript(source);
    await verifyPreparation(articleId);
    if (result?.error) throw new Error(result.error);
    if (waitForImages && result?.waitingForDialog === true) return result;
    if (!result || typeof result.titleMatches !== 'boolean' || typeof result.textMatches !== 'boolean' || !Number.isInteger(result.images) || !Number.isInteger(result.paragraphs)) throw new Error('页面内容无法确认');
    return result;
  } finally { if (!alreadyLocked) preparationBusy = false; }
}
async function submitPreparedPublication(articleId) {
  if (preparationBusy || preparingText || selectingImage || openingImage || resolvingHistory) throw new Error('正在处理文章，请稍候');
  preparationBusy = true;
  let current, marked = false, dispatchStarted = false, clicked = false, problem = '', notice = null, saved = false;
  const checkPage = async article => {
    const page = await inspectPreparedPage(articleId, true, article);
    if (!page.titleMatches || !page.textMatches || page.paragraphs !== 4 || page.images !== 4) throw new Error('标题、正文或图片数量不符合要求，请先核对');
    if (!page.imagePositionsMatch) throw new Error('正文图片位置不符合要求，请先核对');
    if (!page.bodyImagesLoaded) throw new Error('正文图片尚未全部加载，请先核对');
    if (page.threeCovers !== true || page.emptyCovers !== 0 || !page.coversLoaded) throw new Error('无法确认三张封面图片已加载，请检查页面');
    if (page.autoVideo !== false || page.autoPodcast !== false) throw new Error('请先关闭自动生成视频和播客');
  };
  try {
    current = await verifyPreparation(articleId);
    let snapshot = await db('getPreparation', { id: current.id, accountId: current.accountId });
    await checkPage(snapshot.article);
    const answer = await dialog.showMessageBox(mainWindow, {
      type: 'warning', title: '提交百家号文章',
      message: '确认提交当前文章？',
      detail: '请确认百家号账号、正文图片及其顺序、三张封面和创作声明均正确。程序只点击一次，结果需要在百家号核实。',
      buttons: ['继续检查', '确认提交一次'], defaultId: 0, cancelId: 0, noLink: true
    });
    if (answer.response !== 1) return { cancelled: true };
    await verifyPreparation(articleId);
    snapshot = await db('getPreparation', { id: current.id, accountId: current.accountId });
    await checkPage(snapshot.article);
    const buttonTarget = `(() => {
      if (location.origin !== 'https://baijiahao.baidu.com' || location.pathname !== '/builder/rc/edit' || new URLSearchParams(location.search).get('type') !== 'news') return null;
      const visible = node => !!node && node.getClientRects().length > 0;
      if ([...document.querySelectorAll('[role="dialog"]')].some(visible)) return null;
      const buttons = [...document.querySelectorAll('button')].filter(node => visible(node) && node.textContent.trim() === '发布' && !node.disabled);
      if (buttons.length !== 1) return null;
      const node = buttons[0], rect = node.getBoundingClientRect();
      if (rect.left < 0 || rect.top < 0 || rect.right > innerWidth || rect.bottom > innerHeight || rect.width < 1 || rect.height < 1) return null;
      const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
      const hit = document.elementFromPoint(x, y);
      return hit && (hit === node || node.contains(hit)) ? { x, y } : null;
    })()`;
    const before = await current.web.executeJavaScript(buttonTarget);
    if (!Number.isInteger(before?.x) || !Number.isInteger(before?.y)) throw new Error('未能确认发布按钮，请检查页面');
    await verifyPreparation(articleId);
    await db('markSubmitting', { id: current.id, accountId: current.accountId, fingerprint: current.fingerprint });
    marked = true;
    await verifyPreparation(articleId);
    await checkPage(snapshot.article);
    const target = await current.web.executeJavaScript(buttonTarget);
    if (tabs.get(currentTab) !== current.tab || current.tab.documentVersion !== current.documentVersion || !Number.isInteger(target?.x) || !Number.isInteger(target?.y)) throw new Error('提交前页面已变化，请先核实');
    await showAutomationPointer(current.web, target.x, target.y, '提交一次');
    await verifyPreparation(articleId);
    const readNotice = `(() => {
      if (location.origin !== 'https://baijiahao.baidu.com' || location.pathname !== '/builder/rc/edit') return null;
      const known = new Set(['提交成功', '发布成功', '已提交审核', '提交审核成功', '文章提交成功', '文章发布成功']);
      const notices = document.querySelectorAll('[role="alert"], [role="status"], .cheetah-message-notice-content');
      return [...new Set([...notices].filter(node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible')
        .map(node => (node.innerText || '').trim().replace(/[。！!]$/, ''))
        .filter(value => known.has(value)))];
    })()`;
    const baseline = await current.web.executeJavaScriptInIsolatedWorld(142003, [{ code: readNotice }]);
    if (!Array.isArray(baseline)) throw new Error('无法读取提交前页面状态，请重新核对');
    const finalTarget = await current.web.executeJavaScript(buttonTarget);
    if (tabs.get(currentTab) !== current.tab || current.tab.documentVersion !== current.documentVersion || finalTarget?.x !== target.x || finalTarget?.y !== target.y) throw new Error('提交前按钮已变化，请先核实');
    dispatchStarted = true;
    current.web.sendInputEvent({ type: 'mouseDown', x: target.x, y: target.y, button: 'left', clickCount: 1 });
    current.web.sendInputEvent({ type: 'mouseUp', x: target.x, y: target.y, button: 'left', clickCount: 1 });
    clicked = true;
    automationEvent('submit', 'running', '已发出一次点击，正在观察平台反馈', current.tab.id);
    const sameDocument = () => !current.web.isDestroyed() && current.tab.documentVersion === current.documentVersion;
    const deadline = Date.now() + 6_000;
    while (sameDocument() && Date.now() < deadline) {
      const notices = await Promise.race([
        current.web.executeJavaScriptInIsolatedWorld(142003, [{ code: readNotice }]),
        wait(Math.max(0, deadline - Date.now())).then(() => null)
      ]);
      if (!sameDocument() || !Array.isArray(notices)) break;
      notice = notices.find(value => !baseline.includes(value)) ?? null;
      if (notice) break;
      await wait(200);
    }
  } catch (error) {
    if (!marked) throw error;
    problem = error.message || '提交过程被中断';
  } finally {
    if (marked) {
      try {
        await db('finishPublication', { id: current.id, state: 'unknown', submission: {
          dispatch: clicked ? 'sent' : dispatchStarted ? 'uncertain' : 'not_sent',
          notice
        } });
        saved = true;
      }
      catch { problem = '本地待核实记录未能更新，请重启应用后核对'; }
      preparation = null;
    }
    preparationBusy = false;
  }
  return { state: 'unknown', clicked, dispatchStarted, notice, saved, problem };
}
async function disableAutomaticMedia(articleId) {
  if (preparationBusy || preparingText || selectingImage || openingImage) throw new Error('正在处理文章，请稍候');
  preparationBusy = true;
  try {
    const current = await verifyPreparation(articleId);
    await db('getPreparation', { id: current.id, accountId: current.accountId });
    await verifyPreparation(articleId);
    const inspect = `(() => {
      if (location.origin !== 'https://baijiahao.baidu.com' || location.pathname !== '/builder/rc/edit' || new URLSearchParams(location.search).get('type') !== 'news') return null;
      const visible = node => !!node && node.getClientRects().length > 0;
      if ([...document.querySelectorAll('[role="dialog"]')].some(visible)) return null;
      return ['.ttv','.ai_tts'].map(selector => {
        const nodes = [...document.querySelectorAll(selector)].filter(visible);
        const label = nodes.length === 1 ? nodes[0].closest('label') : null;
        const boxes = label?.querySelectorAll('input[type="checkbox"]');
        if (!visible(label) || boxes?.length !== 1 || boxes[0].disabled) return null;
        return boxes[0].checked;
      });
    })()`;
    const state = await current.web.executeJavaScript(inspect);
    if (!Array.isArray(state) || state.length !== 2 || state.some(value => typeof value !== 'boolean')) throw new Error('无法确认视频和播客选项，请在百家号页面检查');
    if (state.some(Boolean)) {
      await db('touchPreparation', { id: current.id, accountId: current.accountId });
      await verifyPreparation(articleId);
      for (const selector of ['.ttv', '.ai_tts']) {
        await verifyPreparation(articleId);
        const result = await current.web.executeJavaScript(`(() => {
          if (location.origin !== 'https://baijiahao.baidu.com' || location.pathname !== '/builder/rc/edit' || new URLSearchParams(location.search).get('type') !== 'news') return false;
          const visible = node => !!node && node.getClientRects().length > 0;
          if ([...document.querySelectorAll('[role="dialog"]')].some(visible)) return false;
          const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(visible);
          const label = nodes.length === 1 ? nodes[0].closest('label') : null;
          const boxes = label?.querySelectorAll('input[type="checkbox"]');
          if (!visible(label) || boxes?.length !== 1 || boxes[0].disabled) return false;
          if (boxes[0].checked) boxes[0].click();
          return !boxes[0].checked;
        })()` , true);
        if (!result) throw new Error('选项设置未能确认，请检查百家号页面');
      }
    }
    await verifyPreparation(articleId);
    const after = await current.web.executeJavaScript(inspect);
    if (!Array.isArray(after) || after.length !== 2 || after.some(value => value !== false)) throw new Error('选项状态未能确认，请检查百家号页面');
    return { autoVideo: false, autoPodcast: false };
  } finally { preparationBusy = false; }
}
async function clickDialogButton(web, matcher, label) {
  const source = `(() => {
    const matcher = ${JSON.stringify(matcher)};
    const visible = element => !!element && element.getClientRects().length > 0;
    const norm = value => String(value || '').replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim().replace(/（/g, '(').replace(/）/g, ')');
    const dialogs = [...document.querySelectorAll('[role="dialog"], .cheetah-modal-wrap')].filter(visible);
    for (const dialog of dialogs) {
      for (const button of dialog.querySelectorAll('button')) {
        if (!visible(button) || button.disabled) continue;
        const text = norm(button.innerText);
        let matched = false;
        if (matcher.mode === 'exact') matched = matcher.values.includes(text);
        else if (matcher.mode === 'prefix') matched = matcher.values.some(value => text === value || text.startsWith(value + '(') || text.startsWith(value + ' ('));
        if (!matched) continue;
        const rect = button.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) continue;
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), text };
      }
    }
    return null;
  })()`;
  const target = await web.executeJavaScript(source, true);
  if (!target) return false;
  await showAutomationPointer(web, target.x, target.y, label || target.text);
  web.sendInputEvent({ type: 'mouseDown', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  web.sendInputEvent({ type: 'mouseUp', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  return true;
}
async function waitForUploadSuccess(web, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (web.isDestroyed()) throw new Error('页面已关闭');
    const done = await web.executeJavaScript(`(() => {
      const visible = element => !!element && element.getClientRects().length > 0;
      const dialog = [...document.querySelectorAll('[role="dialog"], .cheetah-modal-wrap')].find(visible);
      return Boolean(dialog && /[1-9]\\d*张上传成功/.test(dialog.innerText || ''));
    })()`, true);
    if (done) return true;
    await wait(400);
  }
  return false;
}
async function dialogStillOpen(web) {
  return web.executeJavaScript(`(() => {
    const visible = element => !!element && element.getClientRects().length > 0;
    return [...document.querySelectorAll('[role="dialog"], .cheetah-modal-wrap')].some(visible);
  })()`, true);
}
async function confirmBaijiahaoUpload(web, kind) {
  showAutomationStatus(currentTab, 'running', kind === 'cover' ? '等待封面图片上传完成' : '等待正文图片上传完成');
  if (!(await waitForUploadSuccess(web))) throw new Error('未等到上传成功提示，请检查右侧弹窗');
  showAutomationStatus(currentTab, 'running', '点击确认完成上传');
  if (!(await clickDialogButton(web, { mode: 'exact', values: ['确认'] }, '确认上传'))) {
    throw new Error('未找到上传确认按钮');
  }
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (web.isDestroyed()) throw new Error('页面已关闭');
    const open = await dialogStillOpen(web);
    if (!open) return { confirmed: true, cover: false };
    if (kind === 'cover') {
      const clicked = await clickDialogButton(web, { mode: 'prefix', values: ['确定'] }, '确认封面');
      if (clicked) {
        await wait(500);
        continue;
      }
    }
    await wait(400);
  }
  if (kind === 'cover' && await dialogStillOpen(web)) {
    throw new Error('封面确认未完成，请检查右侧裁剪窗口');
  }
  return { confirmed: true, cover: kind === 'cover' };
}
async function selectPublicationImage(articleId, index, kind) {
  if (selectingImage || preparingText || preparationBusy || openingImage) throw new Error('正在处理文章，请稍候');
  if (!['body', 'cover'].includes(kind) || (kind === 'cover' && index === 1)) throw new Error('封面只能使用现场图');
  const tab = tabs.get(currentTab);
  const web = tab?.view.webContents;
  if (!web || web.isDestroyed() || !isBaijiahaoEditor(web.getURL())) throw new Error('请先在右侧打开百家号图文编辑页');
  selectingImage = true;
  let attached = false;
  try {
    const current = await verifyPreparation(articleId);
    const image = (await db('getPreparation', { id: current.id, accountId: current.accountId })).images[index];
    if (!image) throw new Error('文章图片不存在');
    if (kind === 'cover' && image.size > 5 * 1024 * 1024) throw new Error('百家号封面图片不能超过 5 MB');
    await verifyPreparation(articleId);
    if (web.debugger.isAttached()) throw new Error('当前页面正在调试，请关闭调试器后重试');
    web.debugger.attach('1.3');
    attached = true;
    const document = await web.debugger.sendCommand('DOM.getDocument', { depth: 0 });
    if (!isBaijiahaoEditor(document.root.documentURL || '')) throw new Error('编辑页已切换');
    const result = await web.debugger.sendCommand('DOM.querySelectorAll', { nodeId: document.root.nodeId, selector: '[role="dialog"] input[type="file"][name="media"][accept="image/*"]' });
    if (result.nodeIds.length !== 1) throw new Error('请先打开百家号的本地图片上传弹窗');
    const resolved = await web.debugger.sendCommand('DOM.resolveNode', { nodeId: result.nodeIds[0] });
    if (!resolved.object?.objectId) throw new Error('无法确认上传控件');
    const checked = await web.debugger.sendCommand('Runtime.callFunctionOn', {
      objectId: resolved.object.objectId,
      functionDeclaration: `function (kind) {
        const dialog = this.closest('[role="dialog"]');
        const panel = this.closest('[role="tabpanel"]');
        const active = panel && panel.classList.contains('cheetah-tabs-tabpane-active');
        const expectedPanel = kind === 'body' ? '本地图片' : '正文/本地上传';
        const tab = panel && panel.getAttribute('aria-labelledby') && document.getElementById(panel.getAttribute('aria-labelledby'));
        return Boolean(this.isConnected && dialog && dialog.getClientRects().length && active && panel.getClientRects().length && tab && tab.textContent.trim() === expectedPanel && this.multiple === (kind === 'body') && !this.disabled && this.files && this.files.length === 0);
      }`,
      arguments: [{ value: kind }],
      returnByValue: true
    });
    if (checked.exceptionDetails || checked.result?.value !== true) throw new Error('请在可见的本地图片弹窗中完成当前操作后重试');
    await verifyPreparation(articleId);
    await db('touchPreparation', { id: current.id, accountId: current.accountId });
    await verifyPreparation(articleId);
    await web.debugger.sendCommand('DOM.setFileInputFiles', { nodeId: result.nodeIds[0], files: [image.path] });
    await verifyPreparation(articleId).catch(() => { throw new Error('图片选择期间页面已变化，请检查上传窗口'); });
    if (attached && !web.isDestroyed() && web.debugger.isAttached()) {
      web.debugger.detach();
      attached = false;
    }
    await confirmBaijiahaoUpload(web, kind);
    await verifyPreparation(articleId).catch(() => { throw new Error('确认上传后页面已变化，请检查右侧结果'); });
    return { ok: true, confirmed: true };
  } finally {
    if (attached && !web.isDestroyed() && web.debugger.isAttached()) web.debugger.detach();
    selectingImage = false;
  }
}
async function openCoverDialog(articleId, position) {
  if (preparationBusy || preparingText || selectingImage || openingImage) throw new Error('正在处理文章，请稍候');
  if (!Number.isInteger(position) || position < 0 || position > 2) throw new Error('封面位置无效');
  openingImage = true;
  try {
    const current = await verifyPreparation(articleId);
    await db('getPreparation', { id: current.id, accountId: current.accountId });
    await verifyPreparation(articleId);
    const source = `(() => {
      const position = ${position};
      const url = new URL(location.href);
      if (url.origin !== 'https://baijiahao.baidu.com' || url.pathname !== '/builder/rc/edit' || url.searchParams.get('type') !== 'news') return {error:'页面已切换'};
      const visible = element => !!element && element.getClientRects().length > 0;
      if ([...document.querySelectorAll('[role="dialog"]')].some(visible)) return {error:'请先关闭编辑页弹窗'};
      const cover = document.querySelector('input[name="cover"][value="three"]');
      const label = cover?.closest('label');
      if (!cover || !visible(label)) return {error:'未识别到三图封面选项'};
      if (!cover.checked) {
        const rect = label.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) return {error:'请先将封面选项滚动到可见区域'};
        return { phase: 'select-three', x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      }
      const coverSection = cover.closest('.cover-radio-group')?.parentElement;
      const lists = coverSection ? [...coverSection.children].filter(element => [...element.classList].some(name => /^FeEditorApp-.*-three$/.test(name))) : [];
      const slots = lists.length === 1 && visible(lists[0]) ? [...lists[0].children].filter(visible) : [];
      if (slots.length !== 3) return {error:'未识别到三个封面槽'};
      const slot = slots[position];
      const empty = [...slot.querySelectorAll('div')].find(node => visible(node) && node.children.length === 0 && node.textContent.trim() === '选择封面');
      const target = empty || slot;
      const rect = target.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1 || rect.left < 0 || rect.top < 0 || rect.right > innerWidth || rect.bottom > innerHeight) {
        return {error:'请先将封面槽滚动到可见区域'};
      }
      const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
      const hit = document.elementFromPoint(x, y);
      if (!hit || !slot.contains(hit)) return {error:'封面槽被遮挡，请检查页面'};
      return { phase: 'open-slot', x, y };
    })()`;
    let target = await current.web.executeJavaScript(source, true);
    if (target?.error) throw new Error(target.error);
    if (target?.phase === 'select-three') {
      await showAutomationPointer(current.web, target.x, target.y, '选择三图封面');
      await verifyPreparation(articleId);
      current.web.sendInputEvent({ type: 'mouseDown', x: target.x, y: target.y, button: 'left', clickCount: 1 });
      current.web.sendInputEvent({ type: 'mouseUp', x: target.x, y: target.y, button: 'left', clickCount: 1 });
      await wait(400);
      target = await current.web.executeJavaScript(source, true);
      if (target?.error) throw new Error(target.error);
    }
    if (target?.phase !== 'open-slot' || !Number.isInteger(target?.x) || !Number.isInteger(target?.y)) {
      throw new Error('无法定位封面槽');
    }
    await showAutomationPointer(current.web, target.x, target.y, `打开封面 ${position + 1}`);
    await verifyPreparation(articleId);
    const finalTarget = await current.web.executeJavaScript(source, true);
    if (finalTarget?.error) throw new Error(finalTarget.error);
    if (tabs.get(currentTab) !== current.tab || current.tab.documentVersion !== current.documentVersion
      || finalTarget?.phase !== 'open-slot' || finalTarget?.x !== target.x || finalTarget?.y !== target.y) {
      throw new Error('封面槽位置已变化，请重新核对页面');
    }
    current.web.sendInputEvent({ type: 'mouseDown', x: target.x, y: target.y, button: 'left', clickCount: 1 });
    current.web.sendInputEvent({ type: 'mouseUp', x: target.x, y: target.y, button: 'left', clickCount: 1 });
    const opened = await current.web.executeJavaScript(`new Promise(async resolve => {
      const visible = element => !!element && element.getClientRects().length > 0;
      const dialogReady = () => [...document.querySelectorAll('[role="dialog"]')].some(dialog => visible(dialog) && dialog.querySelector('input[type="file"][name="media"][accept="image/*"]'));
      const activateLocal = () => {
        for (const dialog of document.querySelectorAll('[role="dialog"]')) {
          if (!visible(dialog)) continue;
          const tabs = [...dialog.querySelectorAll('[role="tab"]')].filter(visible);
          const preferred = tabs.find(tab => tab.textContent.trim() === '正文/本地上传')
            || tabs.find(tab => tab.textContent.includes('本地上传'))
            || tabs.find(tab => tab.textContent.includes('本地图片'));
          if (preferred && preferred.getAttribute('aria-selected') !== 'true') preferred.click();
          const panels = [...dialog.querySelectorAll('[role="tabpanel"]')].filter(panel => panel.classList.contains('cheetah-tabs-tabpane-active') && visible(panel));
          for (const panel of panels) {
            const input = panel.querySelector('input[type="file"][name="media"][accept="image/*"]');
            if (!input || input.disabled) continue;
            const labelled = panel.getAttribute('aria-labelledby') && document.getElementById(panel.getAttribute('aria-labelledby'));
            const name = labelled?.textContent.trim() || '';
            if (name === '正文/本地上传' || name.includes('本地上传') || (name.includes('本地图片') && input.multiple === false)) return true;
          }
        }
        return false;
      };
      const ready = () => dialogReady() && activateLocal();
      if (ready()) return resolve(true);
      const observer = new MutationObserver(() => { if (ready()) { observer.disconnect(); clearTimeout(timer); resolve(true); } });
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      const timer = setTimeout(() => { observer.disconnect(); resolve(false); }, 8000);
    })`);
    await verifyPreparation(articleId);
    if (!opened) throw new Error('封面上传弹窗未能确认，请检查页面');
    return true;
  } finally { openingImage = false; }
}
async function prepareUntilSubmit(articleId) {
  if (publishPipeline || imageSequenceBusy() || preparationBusy || preparingText || selectingImage || openingImage || resolvingHistory) {
    throw new Error('正在处理文章，请稍候');
  }
  const sequence = { stopped: false };
  publishPipeline = sequence;
  try {
    if (!preparation || preparation.articleId !== articleId) {
      await reportAutomation('start', '核对账号及本地文章', () => startPreparation(articleId), '已开始发布准备');
    }
    if (sequence.stopped) return { stopped: true, stage: 'start' };
    await reportAutomation('text', '填写标题和正文', () => preparePublicationText(articleId), '标题和正文已填写，请核对页面');
    if (sequence.stopped) return { stopped: true, stage: 'text' };
    const body = await insertBodyImages(articleId);
    if (sequence.stopped || body.stopped) return { stopped: true, stage: 'body', bodyCompleted: body.completed };
    if (body.completed < 4) throw new Error(`正文图只完成 ${body.completed} 张，请检查右侧页面后继续`);
    if (sequence.stopped) return { stopped: true, stage: 'body', bodyCompleted: body.completed };
    const cover = await insertCoverImages(articleId);
    if (sequence.stopped || cover.stopped) return { stopped: true, stage: 'cover', coverCompleted: cover.completed };
    if (cover.completed < 3) throw new Error(`封面只完成 ${cover.completed} 张，请检查右侧页面后继续`);
    if (sequence.stopped) return { stopped: true, stage: 'cover', coverCompleted: cover.completed };
    await reportAutomation('options', '设置视频和播客选项', () => disableAutomaticMedia(articleId), '视频和播客选项已关闭');
    if (sequence.stopped) return { stopped: true, stage: 'options' };
    const page = await reportAutomation('inspect', '核对页面内容', () => inspectPreparedPage(articleId), '页面状态已读取，请检查核对结果');
    const ready = Boolean(
      page.titleMatches && page.textMatches && page.imagePositionsMatch && page.bodyImagesLoaded
      && page.threeCovers === true && page.emptyCovers === 0 && page.coversLoaded
      && page.autoVideo === false && page.autoPodcast === false
    );
    return { stopped: false, stage: 'inspect', page, ready };
  } finally {
    publishPipeline = null;
  }
}
async function insertBodyImages(articleId) {
  if ((imageSequenceBusy() && !publishPipeline) || preparationBusy || preparingText || selectingImage || openingImage || resolvingHistory) {
    throw new Error('正在处理文章，请稍候');
  }
  if (bodyImageSequence || coverImageSequence) throw new Error('正在处理文章，请稍候');
  const sequence = { stopped: false };
  bodyImageSequence = sequence;
  try {
    const current = await verifyPreparation(articleId);
    const { article } = await db('getPreparation', { id: current.id, accountId: current.accountId });
    const inspect = () => inspectPreparedPage(articleId, true, article, true);
    const check = page => {
      if (!page.titleMatches || !page.textMatches || !page.positionsMatch) {
        throw new Error('标题、正文或已有图片位置与预期不符，请在右侧核对');
      }
    };
    const initial = await inspect();
    if (initial.waitingForDialog) throw new Error('请先处理右侧已打开的弹窗');
    check(initial);
    if (!initial.imagesLoaded) throw new Error('请等待已有正文图片加载');
    let completed = initial.images;
    for (let index = 0; index < initial.images; index++) {
      automationEvent(`body-image-${index + 1}`, 'success', '页面已有图片，位置与加载已核对', current.tab.id);
    }
    for (let index = completed; index < 4 && !sequence.stopped; index++) {
      const step = `body-image-${index + 1}`;
      const inserted = await reportAutomation(step, `打开正文图 ${index + 1} 的上传窗口`, async () => {
        await openBodyImageDialog(articleId, index);
        if (sequence.stopped) return false;
        await selectPublicationImage(articleId, index, 'body');
        const message = `正在自动确认并等待正文图 ${index + 1} 插入`;
        automationEvent(step, 'running', message, current.tab.id);
        showAutomationStatus(current.tab.id, 'running', message);
        const deadline = Date.now() + 90_000;
        while (!sequence.stopped && Date.now() < deadline) {
          const page = await inspect();
          if (sequence.stopped) return false;
          if (!page.waitingForDialog) {
            check(page);
            if (page.images < index || page.images > index + 1) throw new Error('正文图片数量已变化，请在右侧核对');
            if (page.images === index + 1 && page.imagesLoaded) return true;
          }
          await wait(800);
        }
        if (sequence.stopped) return false;
        throw new Error('未等到图片插入和加载，请检查右侧页面后再继续');
      }, result => result ? '图片已插入，位置与加载已核对' : '已停止等待，请检查右侧页面',
      result => result ? 'success' : 'idle');
      if (!inserted) break;
      completed++;
    }
    return { completed, stopped: sequence.stopped };
  } finally {
    bodyImageSequence = null;
  }
}
async function insertCoverImages(articleId) {
  if ((imageSequenceBusy() && !publishPipeline) || preparationBusy || preparingText || selectingImage || openingImage || resolvingHistory) {
    throw new Error('正在处理文章，请稍候');
  }
  if (bodyImageSequence || coverImageSequence) throw new Error('正在处理文章，请稍候');
  const sequence = { stopped: false };
  coverImageSequence = sequence;
  try {
    const current = await verifyPreparation(articleId);
    const { article } = await db('getPreparation', { id: current.id, accountId: current.accountId });
    const inspect = () => inspectPreparedPage(articleId, true, article, true);
    const filledCount = page => {
      if (page.threeCovers !== true || page.emptyCovers === null) return null;
      return 3 - page.emptyCovers;
    };
    const initial = await inspect();
    if (initial.waitingForDialog) throw new Error('请先处理右侧已打开的弹窗');
    if (!initial.titleMatches || !initial.textMatches || !initial.imagePositionsMatch || !initial.bodyImagesLoaded) {
      throw new Error('请先完成正文图插入并核对页面后再设置封面');
    }
    let completed = filledCount(initial);
    if (completed === null) throw new Error('无法识别三图封面状态，请在右侧核对');
    for (let index = 0; index < completed; index++) {
      automationEvent(COVER_SLOTS[index].step, 'success', '封面槽已有图片，加载已核对', current.tab.id);
    }
    for (let index = completed; index < COVER_SLOTS.length && !sequence.stopped; index++) {
      const slot = COVER_SLOTS[index];
      const inserted = await reportAutomation(slot.step, `打开封面 ${index + 1} 的上传窗口`, async () => {
        await openCoverDialog(articleId, slot.position);
        if (sequence.stopped) return false;
        await selectPublicationImage(articleId, slot.imageIndex, 'cover');
        const message = `正在自动确认封面 ${index + 1} 的裁剪`;
        automationEvent(slot.step, 'running', message, current.tab.id);
        showAutomationStatus(current.tab.id, 'running', message);
        const deadline = Date.now() + 120_000;
        while (!sequence.stopped && Date.now() < deadline) {
          const page = await inspect();
          if (sequence.stopped) return false;
          if (!page.waitingForDialog) {
            if (!page.titleMatches || !page.textMatches || !page.imagePositionsMatch || !page.bodyImagesLoaded) {
              throw new Error('正文内容已变化，请在右侧核对');
            }
            if (page.threeCovers !== true) throw new Error('三图封面模式已取消，请重新选择');
            const filled = filledCount(page);
            if (filled === null) throw new Error('无法识别封面状态，请在右侧核对');
            if (filled < index || filled > index + 1) throw new Error('封面数量已变化，请在右侧核对');
            if (filled === index + 1) return true;
          }
          await wait(800);
        }
        if (sequence.stopped) return false;
        throw new Error('未等到封面裁剪确认，请检查右侧页面后再继续');
      }, result => result ? '封面已确认，加载已核对' : '已停止等待，请检查右侧页面',
      result => result ? 'success' : 'idle');
      if (!inserted) break;
      completed++;
    }
    return { completed, stopped: sequence.stopped };
  } finally {
    coverImageSequence = null;
  }
}
async function preparePublicationText(articleId) {
  if (preparingText || selectingImage || preparationBusy || openingImage) throw new Error('正在处理文章，请稍候');
  const tab = tabs.get(currentTab);
  const web = tab?.view.webContents;
  if (!web || web.isDestroyed() || !isBaijiahaoEditor(web.getURL())) throw new Error('请先在右侧打开百家号图文编辑页并登录');
  preparingText = true;
  try {
    const current = await verifyPreparation(articleId);
    const { title, body } = (await db('getPreparation', { id: current.id, accountId: current.accountId })).article;
    const data = { title, body };
    await verifyPreparation(articleId);
    const script = `(() => {
      const value = ${JSON.stringify(data).replace(/</g, '\\u003c')};
      const url = new URL(location.href);
      if (url.origin !== 'https://baijiahao.baidu.com' || url.pathname !== '/builder/rc/edit' || url.searchParams.get('type') !== 'news') return {error:'页面已切换'};
      const visible = element => !!element && element.getClientRects().length > 0;
      if ([...document.querySelectorAll('[role="dialog"]')].some(visible)) return {error:'请先处理编辑页弹窗'};
      const titles = [...document.querySelectorAll('[contenteditable="true"]')].filter(visible);
      const frame = document.querySelector('iframe#ueditor_0');
      const body = frame?.contentDocument?.body;
      if (titles.length !== 1 || !body || !visible(frame) || body.contentEditable !== 'true') return {error:'未识别到编辑器，请确认已登录并等待页面加载'};
      const title = titles[0];
      if (title.innerText.trim() || body.innerText.trim() || body.querySelector('img,video,iframe,table')) return {error:'编辑器已有内容，请打开空白图文页'};
      const normalize = text => text.replace(/\\r/g, '').replace(/\\u00a0/g, ' ').trim();
      const paragraphs = value.body.split(/\\n\\s*\\n/).map(part => part.trim()).filter(Boolean);
      if (paragraphs.length !== 4) return {error:'正文段落已变化，请重新核对'};
      title.focus();
      if (!document.execCommand('insertText', false, value.title) || normalize(title.innerText) !== normalize(value.title)) return {error:'标题填写未能确认，请检查页面'};
      body.focus();
      const inner = frame.contentDocument;
      for (let index = 0; index < paragraphs.length; index++) {
        if (index && !inner.execCommand('insertParagraph', false)) return {error:'正文分段未能完成，请检查百家号草稿'};
        if (!inner.execCommand('insertText', false, paragraphs[index])) return {error:'正文填写未能完成，请检查百家号草稿'};
      }
      const blocks = [...body.children].filter(element => normalize(element.innerText || ''));
      if (blocks.length !== 4 || blocks.some((element, index) => !['P','DIV'].includes(element.tagName) || normalize(element.innerText) !== normalize(paragraphs[index]))) return {error:'正文已填写，但四段结构核对失败，请检查百家号草稿'};
      return {ok:true};
    })()`;
    await db('touchPreparation', { id: current.id, accountId: current.accountId });
    await verifyPreparation(articleId);
    const result = await web.executeJavaScript(script, true);
    await verifyPreparation(articleId).catch(() => { throw new Error('填写期间页面已变化，请检查百家号草稿'); });
    if (!result?.ok) throw new Error(result?.error || '填写结果无法确认，请检查百家号草稿');
    return { ok: true };
  } catch (error) {
    throw new Error(error.message || '填写未完成，请检查百家号草稿');
  } finally { preparingText = false; }
}

app.whenReady().then(async () => {
  startupLog('app-ready');
  session.fromPartition('persist:studio-sites').setPermissionRequestHandler((_web, _permission, callback) => callback(false));
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    title: '展会云',
    show: false,
    backgroundColor: '#f4f7f7',
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.once('ready-to-show', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.show();
    mainWindow.focus();
    startupLog('ready-to-show');
  });
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
      mainWindow.focus();
      startupLog('show-fallback');
    }
  }, 2500);
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  database = new Worker(path.join(__dirname, 'database.cjs'), { workerData: { directory: path.join(app.getPath('userData'), 'workspace') } });
  database.on('message', ({ id, value, error }) => {
    const request = pending.get(id); if (!request) return; pending.delete(id);
    if (error) request.reject(new Error(error)); else request.resolve(value);
  });
  const failDatabase = error => { databaseError = error; for (const request of pending.values()) request.reject(error); pending.clear(); };
  database.on('error', failDatabase);
  database.on('exit', () => failDatabase(new Error('本地资料服务已停止，请重启应用')));
  try {
    await Promise.race([
      db('recoverPublications'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('本地资料恢复超时')), 15000))
    ]);
    startupLog('recover-ok');
  } catch (error) {
    startupLog(`recover-fail ${error.message}`);
  }
  ipcMain.on('studio:work-status', (event, status) => {
    if (!trusted(event) || !status || typeof status.unsaved !== 'boolean' || typeof status.busy !== 'boolean') return;
    workStatus = { unsaved: status.unsaved, busy: status.busy };
  });
  ipcMain.handle('studio:database', (event, action, payload) => {
    if (!trusted(event) || !['listExhibitions', 'saveExhibition', 'listArticles', 'getArticle', 'saveArticle', 'listImages', 'publicationPreview'].includes(action)) throw new Error('操作不可用');
    return db(action, payload);
  });
  ipcMain.handle('studio:add-images', async event => {
    if (!trusted(event)) throw new Error('操作不可用');
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'multiSelections'], filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] });
    return result.canceled ? [] : db('addImages', result.filePaths);
  });
  ipcMain.handle('studio:thumbnail', (event, id) => {
    if (!trusted(event) || typeof id !== 'string' || id.length > 128) throw new Error('操作不可用');
    return makeThumbnail(id);
  });
  ipcMain.handle('studio:import', async event => {
    if (!trusted(event)) throw new Error('操作不可用');
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0]) return null;
    return db('importCollection', result.filePaths[0]);
  });
  ipcMain.handle('studio:prepare-text', (event, articleId) => {
    if (!trusted(event) || typeof articleId !== 'string' || articleId.length > 128) throw new Error('操作不可用');
    if (publishBusy()) throw new Error(publishPipeline ? '一键准备正在执行' : bodyImageSequence ? '正文图片正在插入' : '封面图片正在设置');
    return reportAutomation('text', '填写标题和正文', () => preparePublicationText(articleId), '标题和正文已填写，请核对页面');
  });
  ipcMain.handle('studio:publication-account', event => {
    if (!trusted(event)) throw new Error('操作不可用');
    return currentBaijiahaoIdentity();
  });
  ipcMain.handle('studio:publication-history', (event, articleId, attemptId) => {
    if (!trusted(event) || typeof articleId !== 'string' || typeof attemptId !== 'string' || articleId.length > 128 || attemptId.length > 128) throw new Error('操作不可用');
    return inspectPublicationHistory(articleId, attemptId);
  });
  ipcMain.handle('studio:publication-resolve-not-published', (event, articleId, attemptId, notes) => {
    if (!trusted(event) || typeof articleId !== 'string' || typeof attemptId !== 'string' || articleId.length > 128 || attemptId.length > 128) throw new Error('操作不可用');
    return resolveNotPublished(articleId, attemptId, notes);
  });
  ipcMain.handle('studio:publication-resolve-submitted', (event, articleId, attemptId, workId, platformStatus, notes) => {
    if (!trusted(event) || typeof articleId !== 'string' || typeof attemptId !== 'string' || articleId.length > 128 || attemptId.length > 128) throw new Error('操作不可用');
    return resolveSubmitted(articleId, attemptId, workId, platformStatus, notes);
  });
  ipcMain.handle('studio:publication-verify-public', async (event, articleId, attemptId) => {
    if (!trusted(event) || typeof articleId !== 'string' || typeof attemptId !== 'string' || articleId.length > 128 || attemptId.length > 128) throw new Error('操作不可用');
    if (resolvingHistory || preparation || preparationBusy) throw new Error('请先完成当前发布或核对操作');
    resolvingHistory = true;
    try {
      const input = { articleId, attemptId };
      const verified = await reportAutomation('verify-public', '正在核验公开页面', async () => {
        const confirmation = await db('getPublicCheck', input);
        if (confirmation.verifiedAt) return { verifiedAt: confirmation.verifiedAt };
        const evidence = await verifyPublicArticle(confirmation);
        return db('recordPublicCheck', { ...input, workId: evidence.workId });
      }, '已保存公开页面核验时间');
      try {
        const archived = await reportAutomation('archive-publication', '正在归档原稿与图片',
          () => db('archivePublication', input), '本机归档已保存');
        return { ...verified, ...archived };
      } catch (error) {
        return { ...verified, archiveError: error.message };
      }
    } finally { resolvingHistory = false; }
  });
  ipcMain.handle('studio:publication-archive', async (event, articleId, attemptId) => {
    if (!trusted(event) || typeof articleId !== 'string' || typeof attemptId !== 'string' || articleId.length > 128 || attemptId.length > 128) throw new Error('操作不可用');
    if (resolvingHistory || preparation || preparationBusy) throw new Error('请先完成当前发布或核对操作');
    resolvingHistory = true;
    try {
      return await reportAutomation('archive-publication', '正在归档原稿与图片',
        () => db('archivePublication', { articleId, attemptId }), '本机归档已保存');
    } finally { resolvingHistory = false; }
  });
  ipcMain.handle('studio:publication-prepare', (event, action, articleId) => {
    if (!trusted(event) || !['start', 'cancel', 'state', 'inspect', 'disable-media', 'submit', 'insert-body-images', 'stop-body-images', 'insert-cover-images', 'stop-cover-images', 'prepare-until-submit', 'stop-pipeline'].includes(action)) throw new Error('操作不可用');
    if (action === 'state') return preparation ? { articleId: preparation.articleId, suffix: preparation.accountId.slice(-8) } : null;
    if (action === 'stop-body-images' || action === 'stop-cover-images' || action === 'stop-pipeline') {
      stopPublishSequences(articleId);
      return;
    }
    if (publishBusy()) throw new Error(publishPipeline ? '一键准备正在执行' : bodyImageSequence ? '正文图片正在插入' : '封面图片正在设置');
    if (action === 'prepare-until-submit') {
      if (typeof articleId !== 'string' || articleId.length > 128) throw new Error('操作不可用');
      return prepareUntilSubmit(articleId);
    }
    if (action === 'insert-body-images') {
      if (typeof articleId !== 'string' || articleId.length > 128) throw new Error('操作不可用');
      return insertBodyImages(articleId);
    }
    if (action === 'insert-cover-images') {
      if (typeof articleId !== 'string' || articleId.length > 128) throw new Error('操作不可用');
      return insertCoverImages(articleId);
    }
    if (action === 'inspect') {
      if (typeof articleId !== 'string' || articleId.length > 128) throw new Error('操作不可用');
      return reportAutomation('inspect', '核对页面内容', () => inspectPreparedPage(articleId), '页面状态已读取，请检查核对结果');
    }
    if (action === 'disable-media') {
      if (typeof articleId !== 'string' || articleId.length > 128) throw new Error('操作不可用');
      return reportAutomation('options', '设置视频和播客选项', () => disableAutomaticMedia(articleId), '视频和播客选项已关闭');
    }
    if (action === 'submit') {
      if (typeof articleId !== 'string' || articleId.length > 128) throw new Error('操作不可用');
      return reportAutomation('submit', '提交前核对', () => submitPreparedPublication(articleId), result => {
        if (result.cancelled) return '已取消提交';
        if (!result.saved) return result.problem;
        return result.notice ? `平台提示「${result.notice}」，作品待核实` : '结果待核实，请勿重复提交';
      }, result => result.cancelled ? 'idle' : result.saved ? 'pending' : 'error');
    }
    if (action === 'start') {
      if (typeof articleId !== 'string' || articleId.length > 128) throw new Error('操作不可用');
      return reportAutomation('start', '核对账号及本地文章', () => startPreparation(articleId), '已开始发布准备');
    }
    return reportAutomation('cancel', '结束发布准备', () => cancelPreparation(), result => result?.state === 'unknown' ? '结果待核实，请勿重复提交' : '已结束准备');
  });
  ipcMain.handle('studio:select-publication-image', (event, articleId, index, kind) => {
    if (!trusted(event) || typeof articleId !== 'string' || articleId.length > 128 || !Number.isInteger(index) || index < 0 || index > 3 || !['body', 'cover'].includes(kind)) throw new Error('操作不可用');
    if (publishBusy()) throw new Error(publishPipeline ? '一键准备正在执行' : bodyImageSequence ? '正文图片正在插入' : '封面图片正在设置');
    return reportAutomation(kind === 'body' ? `body-image-${index + 1}` : `cover-image-${index + 1}`, kind === 'body' ? `选择正文图片 ${index + 1}` : '选择封面图片', () => selectPublicationImage(articleId, index, kind), '图片已交给上传控件，等待页面确认');
  });
  ipcMain.handle('studio:open-body-image', (event, articleId, index) => {
    if (!trusted(event) || typeof articleId !== 'string' || articleId.length > 128 || !Number.isInteger(index) || index < 0 || index > 3) throw new Error('操作不可用');
    if (publishBusy()) throw new Error(publishPipeline ? '一键准备正在执行' : bodyImageSequence ? '正文图片正在插入' : '封面图片正在设置');
    return reportAutomation(`body-image-${index + 1}`, `打开正文图片 ${index + 1} 上传窗口`, () => openBodyImageDialog(articleId, index), '上传窗口已打开');
  });
  const generation = createGeneration({ directory: path.join(app.getPath('userData'), 'workspace'), safeStorage });
  ipcMain.handle('studio:model', (event, action, payload) => {
    if (!trusted(event) || !['settings', 'save', 'generate', 'test'].includes(action)) throw new Error('操作不可用');
    return generation[action](payload);
  });
  const updates = createUpdater({
    app, autoUpdater,
    publish: value => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('studio:update-state', value); },
    assertCanInstall: () => {
      if (workStatus.unsaved) throw new Error('请先保存或关闭正在编辑的内容，再安装更新');
      if (workStatus.busy || agentWriteBusy || preparation || preparationBusy || preparingText || selectingImage || openingImage || resolvingHistory || publishBusy() || pending.size) throw new Error('操作正在进行，请完成后再安装更新');
    }
  });
  ipcMain.handle('studio:update', (event, action) => {
    if (!trusted(event) || !['state', 'check', 'download', 'apply', 'install'].includes(action)) throw new Error('操作不可用');
    return updates[action]();
  });
  ipcMain.handle('studio:agent-control', async (event, action) => {
    if (!trusted(event) || !['start', 'stop', 'state'].includes(action)) throw new Error('操作不可用');
    if (action === 'state') return agentControl ? { active: true, metadata: agentControl.metadata } : { active: false };
    if (agentControlBusy) throw new Error('AI 控制正在切换，请稍候');
    agentControlBusy = true;
    try {
      if (action === 'stop') { if (agentControl) { await agentControl.close(); agentControl = null; } return { active: false }; }
      if (agentControl) return { active: true, metadata: agentControl.metadata };
      agentControl = await startAgentControl({
        directory: path.join(app.getPath('userData'), 'workspace'),
        homeUrl: home,
        getTabs: () => [...tabs.values()], getActive: () => currentTab,
        navigate: async (id, url) => { const target = tabs.get(id); if (!target) throw new Error('标签页不存在'); await target.view.webContents.loadURL(toUrl(url)); },
        isBusy: () => Boolean(preparation || preparationBusy || preparingText || selectingImage || openingImage || resolvingHistory || publishBusy()),
        acquireWrite: () => {
          if (agentWriteBusy || preparation || preparationBusy || preparingText || selectingImage || openingImage || resolvingHistory || publishBusy()) throw new Error('发布准备或浏览器操作正在进行');
          agentWriteBusy = true;
          return () => { agentWriteBusy = false; };
        },
        onActivity: ({ tabId, action, phase, performed }) => {
          const labels = { navigate: '打开网页', snapshot: '读取页面', click: '点击页面', fill: '填写内容', scroll: '滚动页面' };
          const states = { started: 'running', completed: 'success', failed: 'error' };
          const message = action === 'scroll' && phase === 'completed' && performed === false ? '已到边界或页面未滚动' : labels[action];
          automationEvent('browser-control', action === 'scroll' && phase === 'completed' && performed === false ? 'idle' : states[phase], message, tabId);
        }
      });
      if (!mainWindow || mainWindow.isDestroyed()) { await agentControl.close(); agentControl = null; throw new Error('应用已关闭'); }
      return { active: true, metadata: agentControl.metadata };
    } finally { agentControlBusy = false; }
  });
  ipcMain.handle('browser:command', (event, action, value) => { if (!trusted(event)) throw new Error('操作不可用'); return browserCommand(action, value); });
  ipcMain.handle('browser:library', (event, action, value) => {
    if (!trusted(event) || !['listVisits', 'deleteVisit', 'clearVisits', 'listBookmarks', 'toggleBookmark', 'deleteBookmark'].includes(action)) throw new Error('操作不可用');
    return db(action, value);
  });
  ipcMain.handle('browser:panel', (event, visible) => {
    if (!trusted(event) || typeof visible !== 'boolean') throw new Error('操作不可用');
    browserPanelOpen = visible; layout();
  });
  ipcMain.handle('browser:bounds', (event, bounds) => {
    if (!trusted(event) || !bounds || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key]))) throw new Error('位置无效');
    pageBounds = bounds; layout();
  });
  ipcMain.handle('browser:state', event => { if (!trusted(event)) throw new Error('操作不可用'); return snapshot(); });
  mainWindow.on('resize', layout);
  mainWindow.on('close', event => {
    if (allowWindowClose || (!workStatus.unsaved && !workStatus.busy)) return;
    event.preventDefault();
    if (closePromptOpen) return;
    closePromptOpen = true;
    const message = workStatus.busy ? '操作仍在进行，关闭应用可能中断操作并丢失未保存内容。' : '当前有未保存的内容，关闭后将丢失。';
    void dialog.showMessageBox(mainWindow, { type: 'warning', title: '关闭展会云', message, buttons: ['继续使用', '关闭应用'], defaultId: 0, cancelId: 0, noLink: true })
      .then(result => { if (result.response === 1 && mainWindow && !mainWindow.isDestroyed()) { allowWindowClose = true; mainWindow.close(); } })
      .catch(() => {})
      .finally(() => { closePromptOpen = false; });
  });
  mainWindow.on('closed', () => { void agentControl?.close(); for (const tab of tabs.values()) tab.view.webContents.close(); tabs.clear(); void database?.terminate(); });
  await mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  startupLog('ui-loaded');
  await addTab();
  startupLog('tab-ready');
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
    startupLog(`visible=${mainWindow.isVisible()} bounds=${JSON.stringify(mainWindow.getBounds())}`);
  }
}).catch(error => {
  startupLog(`fatal ${error?.message || error}`);
  dialog.showErrorBox('展会云无法启动', error?.message || String(error));
  app.quit();
});
app.on('window-all-closed', () => app.quit());
