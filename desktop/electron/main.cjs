'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, WebContentsView, ipcMain, session, protocol, dialog, safeStorage } = require('electron');
const { createBrowserCore } = require('../../embedded-browser/index.cjs');
const { createPreparation } = require('./prepare-data.cjs');
const { apiRequestPolicy, readLimitedBody } = require('./workspace-policy.cjs');
const { createSessionStore, registerSessionHandlers } = require('./workspace-session.cjs');
const { checkWindowsUpdate, downloadWindowsUpdate, launchWindowsInstaller } = require('./windows-update.cjs');
const { publicKey: updatePublicKey } = require('./windows-update-config.cjs');
const { createLocalStore } = require('./local-store.cjs');
const { isLocalContentPath, handleLocalContentRequest } = require('./local-api.cjs');
const { migrateCloud } = require('./cloud-migration.cjs');
const { createVerifiedIdentityStore } = require('./verified-identity.cjs');

const WORKSPACE = 'https://zhanhui.cloud/baijiahao/';
const LOCAL_WORKSPACE = 'workspace://app/';
protocol.registerSchemesAsPrivileged([{ scheme: 'workspace', privileges: {
  standard: true, secure: true, supportFetchAPI: true,
} }]);
const HEADER_HEIGHT = 68;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const PREPARATION_ENABLED = false;
let window;
let workspace;
let browser;
let visible = 'workspace';
let switching = false;
let checking = false;
let monitor;
let picker;
let identityAssociationAvailable = false;
const localStores = new Map();
let localAccess;
let verifiedIdentity;

function localStore(userId) {
  if (!localStores.has(userId)) localStores.set(userId, createLocalStore({ directory: app.getPath('userData'), userId }));
  return localStores.get(userId);
}

async function localUser(request) {
  const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(request.headers.get('authorization') || '');
  if (!match || await workspaceToken() !== match[1]) throw Object.assign(new Error('请先登录工作台'), { status: 401 });
  let access = localAccess?.token === match[1] ? localAccess : undefined;
  if (!access) {
    try {
      access = await workspaceAccess();
      if (access.token !== match[1]) throw Object.assign(new Error('账号已变化'), { authRejected: true });
      await verifiedIdentity.bind(match[1], access.userId);
    } catch (error) {
      if (error?.authRejected) { await verifiedIdentity.clear(match[1]); throw Object.assign(error, { status: 401 }); }
      if (!error?.networkUnavailable) throw Object.assign(error, { status: 503 });
      const userId = await verifiedIdentity.lookup(match[1]);
      if (!userId || await workspaceToken() !== match[1]) throw Object.assign(error, { status: 503 });
      access = { token: match[1], userId };
    }
  }
  if (await workspaceToken() !== match[1]) throw Object.assign(new Error('账号已变化'), { status: 401 });
  localAccess = access;
  return access.userId;
}

function workspaceUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'workspace:' && url.host === 'app' && !url.username && !url.password &&
      url.pathname === '/index.html';
  } catch { return false; }
}

function installWorkspaceProtocol(workSession) {
  const root = path.resolve(__dirname, '../../frontend/dist');
  const securityHeaders = {
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  };
  workSession.protocol.handle('workspace', async request => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== 'app' || url.port || url.username || url.password) return new Response(null, { status: 403 });
      if (url.pathname.startsWith('/api/')) {
        const policy = apiRequestPolicy(request.method, url.pathname);
        if (!policy.allowed) return new Response(null, { status: 400 });
        if (isLocalContentPath(url.pathname)) {
          let userId;
          try { userId = await localUser(request); }
          catch (error) { return Response.json({ detail: error.status === 503 ? '暂时无法确认本机账号，请联网后重试' : '请先登录工作台' }, { status: error.status || 401 }); }
          let localRequest = request;
          if (request.body && request.method !== 'GET') {
            const result = await readLimitedBody(request, policy.limit);
            if (result.tooLarge) return new Response(null, { status: 413 });
            localRequest = new Request(request.url, { method: request.method, headers: request.headers, body: result.body });
          }
          return handleLocalContentRequest(localRequest, localStore(userId));
        }
        const destination = new URL(url.pathname.slice(1) + url.search, WORKSPACE);
        const headers = new Headers();
        for (const name of ['accept', 'authorization', 'content-type']) {
          const value = request.headers.get(name);
          if (value) headers.set(name, value);
        }
        let body;
        if (request.body && request.method !== 'GET') {
          const result = await readLimitedBody(request, policy.limit);
          if (result.tooLarge) return new Response(null, { status: 413 });
          body = result.body;
        }
        const response = await fetch(destination, { method: request.method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(120000) });
        if (response.status >= 300 && response.status < 400) return new Response(null, { status: 502 });
        const out = new Headers({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        const type = response.headers.get('content-type');
        if (type) out.set('Content-Type', type);
        return new Response(response.body, { status: response.status, headers: out });
      }
      if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
      const pathname = url.pathname === '/' ? '/index.html' : url.pathname;
      if (pathname !== '/index.html' && !/^\/assets\/[A-Za-z0-9._-]+\.(?:js|css|svg|png|woff2?)$/.test(pathname)) return new Response(null, { status: 404 });
      const filename = path.join(root, pathname.slice(1));
      const bytes = await fs.readFile(filename);
      const extension = path.extname(filename);
      const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff': 'font/woff', '.woff2': 'font/woff2' }[extension];
      return new Response(request.method === 'HEAD' ? null : bytes, { status: 200, headers: { ...securityHeaders, 'Content-Type': type } });
    } catch {
      return new Response(null, { status: 502 });
    }
  });
}

function bounds() {
  const [width, height] = window.getContentSize();
  return { x: 0, y: HEADER_HEIGHT, width, height: Math.max(0, height - HEADER_HEIGHT) };
}

async function agent() {
  return import(pathToFileURL(path.join(__dirname, '../../local-agent/agent.mjs')).href);
}

async function desktopClient() {
  return import(pathToFileURL(path.join(__dirname, '../../local-agent/desktop-client.mjs')).href);
}

async function associationCapability(access) {
  try {
    const client = await desktopClient();
    return (await client.desktopCapability({ serviceUrl: WORKSPACE.slice(0, -1), userId: access.userId, sessionToken: access.token })).enabled === true;
  } catch { return false; }
}

async function sameWorkspace(access) {
  const current = await workspaceAccess();
  if (current.userId !== access.userId || current.token !== access.token || visible !== 'account') {
    throw new Error('工作台登录已变化，请重新核对');
  }
  const active = browser?.getActiveAccount();
  if (!active || active.userId !== access.userId || active.accountId !== 'local') throw new Error('百家号页面已变化，请重新核对');
}

function validateLocalIdentity(identity) {
  if (!identity || identity.kind !== 'baijiahao_id_sha256_v1' || !/^\d{16}$/.test(identity.fullId || '') ||
      identity.value !== createHash('sha256').update(`baijiahao-id-v1:${identity.fullId}`).digest('hex') ||
      identity.display_name !== `百家号 ID 尾号 ${identity.fullId.slice(-4)}`) {
    throw new Error('无法确认百家号身份，请检查登录状态');
  }
}

async function chooseUnverifiedAccount(access) {
  const response = await fetch(new URL('api/accounts', WORKSPACE), {
    headers: { Authorization: `Bearer ${access.token}` }, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('无法读取账号，请重试');
  const accounts = await response.json();
  if (!Array.isArray(accounts)) throw new Error('无法读取账号，请重试');
  const candidates = accounts.filter(item => item && ID.test(item.id || '') && item.identity_verified === false && typeof item.label === 'string');
  if (!candidates.length) return null;
  if (candidates.length > 10) throw new Error('账号数量异常，请检查工作台');
  const choices = candidates.map((item, index) => `${index + 1}. ${item.label.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 60)}`);
  const result = await dialog.showMessageBox(window, {
    type: 'question', title: '选择已有账号',
    message: '请选择与当前百家号对应的已有账号',
    detail: '如果不确定，请取消并先核对账号名称。',
    buttons: [...choices, '取消'], defaultId: candidates.length, cancelId: candidates.length, noLink: true,
  });
  return candidates[result.response] || undefined;
}

async function workspaceToken() {
  if (!workspace || workspace.webContents.isDestroyed() || !workspaceUrl(workspace.webContents.getURL())) throw new Error('请先登录工作台');
  const token = await workspace.webContents.executeJavaScript("sessionStorage.getItem('bjh_token')", true);
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error('请先登录工作台');
  return token;
}

async function workspaceAccess() {
  const token = await workspaceToken();
  let response;
  try {
    response = await fetch(new URL('api/auth/me', WORKSPACE), {
      headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
  } catch { throw Object.assign(new Error('无法连接工作台，请检查网络'), { networkUnavailable: true }); }
  if (!response.ok) {
    const error = new Error(response.status === 401 ? '请重新登录工作台' : '无法连接工作台，请检查网络');
    if (response.status === 401 || response.status === 403) error.authRejected = true;
    throw error;
  }
  const user = await response.json();
  if (typeof user.id !== 'string' || !ID.test(user.id)) throw new Error('无法确认工作台登录状态');
  if (await workspaceToken() !== token) throw new Error('工作台登录已变化，请重试');
  return { token, userId: user.id };
}

async function authorizedAccount() {
  const { userId } = await workspaceAccess();
  let info;
  try { info = await (await agent()).getDeviceInfo(WORKSPACE.slice(0, -1)); }
  catch { throw new Error('请先在工作台连接这台电脑，并检查网络'); }
  if (info.user_id !== userId) throw new Error('这台电脑与当前工作台账号不匹配，请重新连接电脑');
  if (!info.account || !ID.test(info.account.id || '') || !ID.test(info.device?.id || '')) throw new Error('请先在工作台将这台电脑连接到百家号');
  return { userId, accountId: info.account.id, deviceId: info.device.id };
}

function pickArticle(articles) {
  return new Promise(resolve => {
    const dialog = new BrowserWindow({
      parent: window, modal: true, width: 520, height: 430, minWidth: 440, minHeight: 410,
      resizable: false, title: '选择文章', autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, 'article-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    dialog.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    dialog.webContents.on('will-navigate', event => event.preventDefault());
    const finish = id => {
      if (!picker || picker.window !== dialog) return;
      picker = null;
      if (!dialog.isDestroyed()) dialog.close();
      resolve(id);
    };
    picker = { window: dialog, articles, finish };
    dialog.on('closed', () => finish(null));
    dialog.loadFile(path.join(__dirname, 'article-picker.html')).catch(() => finish(null));
  });
}

function pickerSender(event) {
  return picker && !picker.window.isDestroyed() && event.sender === picker.window.webContents &&
    event.senderFrame === picker.window.webContents.mainFrame;
}

function showWorkspace(message) {
  if (browser) browser.hideAccount();
  workspace.setVisible(true);
  visible = 'workspace';
  identityAssociationAvailable = false;
  if (message && window && !window.isDestroyed()) window.webContents.send('shell:status', message);
}

function createWindow() {
  window = new BrowserWindow({
    width: 1200, height: 800, minWidth: 700, minHeight: 520, title: '百家号内容工作台',
    webPreferences: { preload: path.join(__dirname, 'shell-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  const workSession = session.fromPartition('persist:content-workspace');
  installWorkspaceProtocol(workSession);
  workSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  workSession.setPermissionCheckHandler(() => false);
  workSession.on('will-download', event => event.preventDefault());
  workspace = new WebContentsView({ webPreferences: {
    session: workSession, preload: path.join(__dirname, 'workspace-preload.cjs'),
    sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
  } });
  workspace.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  for (const eventName of ['will-navigate', 'will-redirect']) {
    workspace.webContents.on(eventName, (event, url) => { if (!workspaceUrl(event.url || url)) event.preventDefault(); });
  }
  window.contentView.addChildView(workspace);
  workspace.setBounds(bounds());
  browser = createBrowserCore({ window, bounds: bounds(), onNavigationStateChange: state => {
    if (window && !window.isDestroyed()) window.webContents.send('shell:navigation', state);
  } });
  window.on('resize', () => { if (!window.isDestroyed()) { workspace.setBounds(bounds()); browser.setBounds(bounds()); } });
  window.on('closed', () => { clearInterval(monitor); window = null; workspace = null; browser = null; });
  window.loadFile(path.join(__dirname, 'shell.html'));
  workspace.webContents.loadURL(`${LOCAL_WORKSPACE}index.html`).catch(() => {
    if (window && !window.isDestroyed()) window.webContents.send('shell:status', '工作台打开失败，请重新打开应用');
  });
  monitor = setInterval(async () => {
    if (visible !== 'account' || checking || switching || !window) return;
    checking = true;
    try {
      const { userId } = await workspaceAccess();
      const active = browser.getActiveAccount();
      if (!active || active.userId !== userId || active.accountId !== 'local') throw new Error();
    } catch {
      if (window && browser && visible === 'account' && !switching) showWorkspace('工作台登录状态已变化，请重新登录');
    } finally { checking = false; }
  }, 10000);
}

async function showPage(name) {
  if (!window || !['workspace', 'account'].includes(name)) return { ok: false, message: '无法打开页面' };
  if (switching) return { ok: false, message: '正在打开，请稍候' };
  switching = true;
  try {
    if (name === 'workspace') { showWorkspace(); return { ok: true }; }
    const { userId } = await workspaceAccess();
    const identity = { userId, accountId: 'local' };
    // Show the embedded browser while it loads so a slow site does not look like
    // the application is frozen on the workspace screen.
    workspace.setVisible(false);
    visible = 'account';
    await browser.openAccount(identity, { visible: true });
    const confirmed = await workspaceAccess();
    if (identity.userId !== confirmed.userId) throw new Error('工作台登录已变化，请重新打开');
    browser.showAccount();
    identityAssociationAvailable = await associationCapability(confirmed);
    await sameWorkspace(confirmed);
    window.webContents.send('shell:page', 'account');
    window.webContents.send('shell:association', identityAssociationAvailable);
    window.webContents.send('shell:navigation', browser.getNavigationState());
    return { ok: true };
  } catch (error) {
    const code = typeof error.message === 'string' ? error.message.match(/\bERR_[A-Z_]+\b/)?.[0] : null;
    const message = typeof error.message === 'string' && /^(请|无法|这台|账号|工作台)/.test(error.message)
      ? error.message : code ? `打开百家号失败（${code}），请检查网络后重试` : '打开百家号失败，请重新试一次';
    if (window && browser) showWorkspace(message);
    return { ok: false, message };
  } finally { switching = false; }
}

ipcMain.handle('shell:show', async (event, name) => {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return { ok: false, message: '无法打开页面' };
  return showPage(name);
});

ipcMain.handle('workspace:open-account', async event => {
  if (!workspace || visible !== 'workspace' || event.sender !== workspace.webContents ||
      event.senderFrame !== workspace.webContents.mainFrame || !workspaceUrl(event.senderFrame.url)) {
    return { ok: false, message: '无法打开页面' };
  }
  return showPage('account');
});

ipcMain.handle('workspace:migrate-cloud', async event => {
  if (!workspace || event.sender !== workspace.webContents || event.senderFrame !== workspace.webContents.mainFrame ||
      !workspaceUrl(event.senderFrame.url) || switching) return { ok: false, message: '当前无法迁移资料' };
  switching = true;
  try {
    const access = await workspaceAccess();
    const store = localStore(access.userId);
    const result = await migrateCloud({ base: WORKSPACE, token: access.token, userId: access.userId, store,
      assertCurrent: async () => { const current = await workspaceAccess(); if (current.userId !== access.userId || current.token !== access.token) throw new Error('账号已变化，请重新登录后重试'); } });
    return { ok: true, ...result, message: result.alreadyComplete ? '资料已迁移到本机' : '资料已保存到本机' };
  } catch (error) { return { ok: false, message: error?.message || '迁移失败，请重试' }; }
  finally { switching = false; }
});

ipcMain.handle('shell:navigate', (event, action) => {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
      visible !== 'account' || switching || !['back', 'forward', 'reload'].includes(action)) return;
  if (action === 'back') browser.goBack();
  if (action === 'forward') browser.goForward();
  if (action === 'reload') browser.reload();
});

ipcMain.handle('shell:open-address', async (event, value) => {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
      visible !== 'account' || switching || typeof value !== 'string') return { ok: false, message: '请先打开百家号页面' };
  try {
    await browser.navigate(value);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error?.message || '无法打开页面' };
  }
});

ipcMain.handle('workspace:pair', async (event, token) => {
  if (!workspace || switching || visible !== 'workspace' || event.sender !== workspace.webContents || event.senderFrame !== workspace.webContents.mainFrame ||
      !workspaceUrl(event.senderFrame.url) || typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(token)) return { ok: false };
  switching = true;
  try {
    const { userId } = await workspaceAccess();
    await (await agent()).configureDevice({ url: WORKSPACE.slice(0, -1), token }, userId);
    return { ok: true };
  } catch { return { ok: false }; }
  finally { switching = false; }
});

ipcMain.handle('shell:identify', async event => {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || visible !== 'account' || switching) {
    return { ok: false, message: '请先打开百家号' };
  }
  if (!identityAssociationAvailable) return { ok: false, message: '账号关联暂未开放' };
  switching = true;
  let confirming = false;
  try {
    const access = await workspaceAccess();
    const context = { userId: access.userId, accountId: 'local' };
    const clientContext = { serviceUrl: WORKSPACE.slice(0, -1), userId: access.userId, sessionToken: access.token };
    const client = await desktopClient();
    await sameWorkspace(access);
    if (!(await client.desktopCapability(clientContext)).enabled) throw new Error('账号关联暂未开放');
    const identity = await browser.readIdentityWithFullId(context);
    validateLocalIdentity(identity);
    await sameWorkspace(access);
    await client.registerDesktop({ ...clientContext, deviceName: process.platform === 'darwin' ? 'Mac' : 'Windows' });
    await sameWorkspace(access);
    const candidate = await client.observeDesktopIdentity({ ...clientContext, identity: {
      kind: identity.kind, value: identity.value, display_name: identity.display_name,
    } });
    await sameWorkspace(access);
    let account = candidate.matchedAccount;
    if (!account) {
      account = await chooseUnverifiedAccount(access);
      if (account === undefined) return { ok: true, message: '已取消账号核对' };
      await sameWorkspace(access);
    }
    const label = account?.label?.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 60);
    const result = await dialog.showMessageBox(window, {
      type: 'question', title: '核对百家号', message: '请确认百家号 ID',
      detail: `本机读取的完整 ID：${identity.fullId}\n请在百家号账号设置中逐位核对完整 ID。尚未打开账号设置时，请取消并先打开设置。${label ? `\n将关联到：${label}` : '\n确认后将添加此百家号。'}`,
      buttons: ['取消', '完整 ID 一致'], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (result.response !== 1) return { ok: true, message: '已取消账号核对' };
    await sameWorkspace(access);
    const current = await browser.readIdentityWithFullId(context);
    validateLocalIdentity(current);
    if (current.fullId !== identity.fullId || current.value !== identity.value) throw new Error('百家号信息已变化，请重新核对');
    await sameWorkspace(access);
    confirming = true;
    const confirmed = await client.confirmDesktopIdentity({ ...clientContext, candidateRevision: candidate.candidateRevision,
      accountId: account?.id || null, reviewed: true });
    await sameWorkspace(access);
    return { ok: true, message: `已关联${confirmed.label}` };
  } catch (error) {
    if (confirming) return { ok: false, message: '账号关联结果暂无法确认，请重新核对后查看' };
    const message = typeof error.message === 'string' && /^(请|未识别|无法|账号|工作台|百家号|本机)/.test(error.message)
      ? error.message : '账号核对失败，请重试';
    return { ok: false, message };
  } finally { switching = false; }
});

ipcMain.handle('article-picker:list', event => {
  if (!pickerSender(event)) return [];
  return picker.articles.map(article => ({ id: article.id, title: article.title }));
});

ipcMain.handle('article-picker:choose', (event, id) => {
  if (!pickerSender(event) || typeof id !== 'string' || !picker.articles.some(article => article.id === id)) return;
  picker.finish(id);
});

ipcMain.handle('article-picker:cancel', event => {
  if (pickerSender(event)) picker.finish(null);
});

ipcMain.handle('shell:publish-local', async event => {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
      visible !== 'account' || switching) return { ok: false, message: '请先打开百家号并登录' };
  switching = true;
  try {
    const access = await workspaceAccess();
    const store = localStore(access.userId);
    const locked = new Set((await store.listPublications()).filter(entry => ['preparing', 'unknown', 'confirmed'].includes(entry.status)).map(entry => entry.article_id));
    const articles = (await store.listArticles()).filter(article => !locked.has(article.id) && article.approved === true &&
      Array.isArray(article.asset_ids) && article.asset_ids.length === 4 &&
      typeof article.body === 'string' && article.body.split(/\n\s*\n/).filter(part => part.trim()).length === 4);
    if (!articles.length) return { ok: false, message: '请先核对文章并选择四张图片' };
    const selected = await pickArticle(articles);
    if (!selected) return { ok: true, message: '已取消' };
    await sameWorkspace(access);
    const article = articles.find(item => item.id === selected);
    const identity = await browser.readIdentityWithFullId({ userId: access.userId, accountId: 'local' });
    validateLocalIdentity(identity);
    await sameWorkspace(access);
    const confirmation = await dialog.showMessageBox(window, { type: 'question', title: '确认发布',
      message: `发布文章：${article.title}`, detail: `当前百家号 ID：${identity.fullId}\n请确认账号正确。应用将准备内容并尝试提交。`,
      buttons: ['取消', '确认发布'], defaultId: 0, cancelId: 0, noLink: true });
    if (confirmation.response !== 1) return { ok: true, message: '已取消' };
    await sameWorkspace(access);
    const module = await import(pathToFileURL(path.join(__dirname, '../../local-agent/local-publish.mjs')).href);
    const result = await module.publishLocalArticle({ articleId: selected, userId: access.userId, store, browser, expectedIdentity: identity,
      assertWorkspace: () => sameWorkspace(access) });
    return result.state === 'confirmed' ? { ok: true, message: '已提交，请在百家号查看审核状态' } :
      { ok: false, message: '提交结果待核实，请在百家号查看，勿重复发布' };
  } catch (error) {
    const message = typeof error?.message === 'string' && /^(请|无法|文章|百家号|工作台|发布|账号)/.test(error.message)
      ? error.message : '发布未完成，请查看发布记录并核实';
    return { ok: false, message };
  } finally { switching = false; }
});

ipcMain.handle('shell:prepare', async event => {
  if (!PREPARATION_ENABLED) return { ok: false, message: '文章准备暂未开放' };
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || visible !== 'account' || switching) {
    return { ok: false, message: '请先打开百家号' };
  }
  switching = true;
  let downloaded;
  let contextInvalid = true;
  try {
    const { userId } = await workspaceAccess();
    const context = { userId, accountId: 'local' };
    const active = browser.getActiveAccount();
    if (!active || active.userId !== context.userId || active.accountId !== context.accountId) throw new Error('账号连接已变化，请重新打开');
    const preparation = createPreparation({ base: WORKSPACE, access: workspaceAccess });
    contextInvalid = false;
    const articles = await preparation.available(context);
    const selected = await pickArticle(articles);
    if (!selected) return { ok: true, message: '已取消' };
    const article = articles.find(item => item.id === selected);
    const assertContext = async () => {
      try { await preparation.verify(context, article); }
      catch (error) { contextInvalid = true; throw error; }
    };
    await assertContext();
    let identity;
    try { identity = await browser.readIdentity(context); }
    catch { throw new Error('百家号身份无法确认，请重新登录并核对'); }
    if (identity.kind !== 'baijiahao_id_sha256_v1' || !/^[a-f0-9]{64}$/.test(identity.value || '')) throw new Error('百家号身份无法确认，请重新登录并核对');
    await assertContext();
    downloaded = await preparation.download(context, article, assertContext);
    const module = await import(pathToFileURL(path.join(__dirname, '../../local-agent/prepare.mjs')).href);
    await browser.withAccountSpace(context, async ({ sdk, task, readCurrentIdentity }) => {
      const assertDuringPreparation = async () => {
        await assertContext();
        let current;
        try { current = await readCurrentIdentity(); }
        catch { contextInvalid = true; throw new Error('百家号身份无法确认，请重新登录并核对'); }
        if (current.kind !== identity.kind || current.value !== identity.value) {
          contextInvalid = true;
          throw new Error('百家号信息已变化，请重新核对');
        }
        await assertContext();
      };
      return module.prepareArticle({ sdk, task, article, imageFiles: downloaded.files, assertContext: assertDuringPreparation });
    }, { allowedFiles: downloaded.files });
    await assertContext();
    return { ok: true, message: '文章已准备，请在页面核对' };
  } catch (error) {
    const message = typeof error.message === 'string' && /^(请|未识别|无法|账号|文章|百家号|工作台)/.test(error.message)
      ? error.message : '准备未完成，请检查当前页面';
    if (contextInvalid && window && browser) showWorkspace(message);
    return { ok: false, message };
  } finally {
    if (downloaded) await fs.rm(downloaded.folder, { recursive: true, force: true }).catch(() => {});
    switching = false;
  }
});

ipcMain.handle('shell:update', async event => {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return { ok: false, message: '无法检查更新' };
  if (process.platform !== 'win32' || !app.isPackaged) return { ok: false, message: '当前版本不支持自动更新' };
  if (switching) return { ok: false, message: '请等待当前操作完成后再更新' };
  switching = true;
  let folder;
  let handedOff = false;
  try {
    const release = await checkWindowsUpdate({ publicKey: updatePublicKey, currentVersion: app.getVersion() });
    if (!release.configured) return { ok: false, message: '更新服务尚未开通' };
    if (!release.available) return { ok: true, message: '已是最新版本' };
    const result = await dialog.showMessageBox(window, { type: 'question', title: '发现新版本',
      message: `发现新版本 ${release.version}`, detail: '更新完成后应用将重新启动，请先保存正在编辑的内容。',
      buttons: ['暂不更新', '更新并重启'], defaultId: 0, cancelId: 0, noLink: true });
    if (result.response !== 1) return { ok: true, message: '已取消更新' };
    window.webContents.send('shell:update-progress', '正在下载更新，请稍候');
    folder = await fs.mkdtemp(path.join(app.getPath('temp'), 'baijiahao-update-'));
    const archive = path.join(folder, 'update.zip');
    await downloadWindowsUpdate(release, archive);
    const installDir = path.dirname(process.execPath);
    const parent = path.dirname(installDir);
    const workspaceDir = path.basename(parent).toLowerCase() === 'versions' ? path.dirname(parent) : parent;
    await launchWindowsInstaller({ archive, release, workspace: workspaceDir });
    handedOff = true;
    app.quit();
    return { ok: true, message: '正在安装更新' };
  } catch (error) {
    const message = typeof error?.message === 'string' && /^(更新|无法|拒绝)/.test(error.message) ? error.message : '更新失败，请检查网络后重试';
    return { ok: false, message };
  } finally {
    if (folder && !handedOff) await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
    switching = false;
  }
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.focus(); } });
  app.whenReady().then(() => {
    verifiedIdentity = createVerifiedIdentityStore({ directory: app.getPath('userData'), safeStorage });
    const sessionStore = createSessionStore({ directory: app.getPath('userData'), safeStorage });
    registerSessionHandlers({
      ipcMain,
      store: { ...sessionStore, clear: async token => {
        const result = await sessionStore.clear(token);
        await verifiedIdentity.clear(token);
        if (localAccess?.token === token) localAccess = undefined;
        return result;
      } },
      isWorkspace: event => Boolean(workspace && event.sender === workspace.webContents &&
        event.senderFrame === workspace.webContents.mainFrame && workspaceUrl(event.senderFrame.url)),
    });
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
}
