'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, WebContentsView, ipcMain, session } = require('electron');
const { createBrowserCore } = require('../../embedded-browser/index.cjs');
const { createPreparation } = require('./prepare-data.cjs');

const WORKSPACE = 'https://zhanhui.cloud/baijiahao/';
const HEADER_HEIGHT = 68;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
let window;
let workspace;
let browser;
let visible = 'workspace';
let switching = false;
let checking = false;
let monitor;
let picker;

function workspaceUrl(value) {
  try {
    const url = new URL(value);
    const decoded = decodeURIComponent(url.pathname);
    return url.origin === new URL(WORKSPACE).origin && !url.username && !url.password &&
      !decoded.includes('\\') && !decoded.split('/').some(part => part === '.' || part === '..') &&
      decoded.startsWith('/baijiahao/');
  } catch { return false; }
}

function bounds() {
  const [width, height] = window.getContentSize();
  return { x: 0, y: HEADER_HEIGHT, width, height: Math.max(0, height - HEADER_HEIGHT) };
}

async function agent() {
  return import(pathToFileURL(path.join(__dirname, '../../local-agent/agent.mjs')).href);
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
  } catch { throw new Error('无法连接工作台，请检查网络'); }
  if (!response.ok) throw new Error('请重新登录工作台');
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
  browser = createBrowserCore({ window, bounds: bounds() });
  window.on('resize', () => { if (!window.isDestroyed()) { workspace.setBounds(bounds()); browser.setBounds(bounds()); } });
  window.on('closed', () => { clearInterval(monitor); window = null; workspace = null; browser = null; });
  window.loadFile(path.join(__dirname, 'shell.html'));
  workspace.webContents.loadURL(WORKSPACE).catch(() => {
    if (window && !window.isDestroyed()) window.webContents.send('shell:status', '工作台连接失败，请检查网络后重新打开');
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

ipcMain.handle('shell:show', async (event, name) => {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !['workspace', 'account'].includes(name)) return { ok: false, message: '无法打开页面' };
  if (switching) return { ok: false, message: '正在打开，请稍候' };
  switching = true;
  try {
    if (name === 'workspace') { showWorkspace(); return { ok: true }; }
    const { userId } = await workspaceAccess();
    const identity = { userId, accountId: 'local' };
    await browser.openAccount(identity, { visible: false });
    const confirmed = await workspaceAccess();
    if (identity.userId !== confirmed.userId) throw new Error('工作台登录已变化，请重新打开');
    browser.showAccount();
    workspace.setVisible(false);
    visible = 'account';
    return { ok: true };
  } catch (error) {
    const code = typeof error.message === 'string' ? error.message.match(/\bERR_[A-Z_]+\b/)?.[0] : null;
    const message = typeof error.message === 'string' && /^(请|无法|这台|账号|工作台)/.test(error.message)
      ? error.message : code ? `打开百家号失败（${code}），请检查网络后重试` : '打开百家号失败，请重新试一次';
    if (window && browser) showWorkspace(message);
    return { ok: false, message };
  } finally { switching = false; }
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
  switching = true;
  try {
    const context = await authorizedAccount();
    const active = browser.getActiveAccount();
    if (!active || active.userId !== context.userId || active.accountId !== context.accountId) throw new Error('账号连接已变化，请重新打开');
    const identity = await browser.readIdentity(context);
    const confirmed = await authorizedAccount();
    if (confirmed.userId !== context.userId || confirmed.accountId !== context.accountId || confirmed.deviceId !== context.deviceId) throw new Error('账号连接已变化，请重新打开');
    const result = await (await agent()).reportDeviceIdentity(identity, { ...context, serviceUrl: WORKSPACE.slice(0, -1) });
    return { ok: true, message: `${result.display_name}，请在工作台核对` };
  } catch (error) {
    const message = typeof error.message === 'string' && /^(请|未识别|无法连接|账号连接)/.test(error.message)
      ? error.message : '识别失败，请检查百家号登录状态';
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

ipcMain.handle('shell:prepare', async event => {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || visible !== 'account' || switching) {
    return { ok: false, message: '请先打开百家号' };
  }
  switching = true;
  let downloaded;
  let contextInvalid = true;
  try {
    const context = await authorizedAccount();
    const active = browser.getActiveAccount();
    if (!active || active.userId !== context.userId || active.accountId !== context.accountId) throw new Error('账号连接已变化，请重新打开');
    const preparation = createPreparation({ base: WORKSPACE, access: workspaceAccess, account: authorizedAccount });
    const identity = await preparation.confirmedIdentity(context);
    contextInvalid = false;
    const articles = await preparation.available(context);
    const selected = await pickArticle(articles);
    if (!selected) return { ok: true, message: '已取消' };
    const article = articles.find(item => item.id === selected);
    const assertContext = async () => {
      try { await preparation.verify(context, article, identity); }
      catch (error) { contextInvalid = true; throw error; }
    };
    await assertContext();
    let observed;
    try { observed = await browser.readIdentity(context); }
    catch { contextInvalid = true; throw new Error('百家号身份无法确认，请重新登录并核对'); }
    if (observed.kind !== identity.kind || observed.value !== identity.value) {
      contextInvalid = true;
      throw new Error('百家号信息已变化，请重新核对');
    }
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

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.focus(); } });
  app.whenReady().then(createWindow);
  app.on('window-all-closed', () => app.quit());
}
