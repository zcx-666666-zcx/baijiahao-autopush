'use strict';
const { app, BrowserWindow, WebContentsView, ipcMain, session } = require('electron');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { openStore } = require('./data/store.cjs');
const { createAgentController } = require('./core/agent-controller.cjs');
const { startLocalChannel } = require('./core/local-channel.cjs');

const NEW_TAB = pathToFileURL(path.join(__dirname, 'ui/newtab.html')).href;
const HEADER_HEIGHT = 112;
const tabs = new Map();
let activeId = null;
let panel = null;
let win;
let store;
let agentChannel;
let historyCache = [];
let bookmarksCache = [];

function address(value) {
  const input = String(value || '').trim();
  if (!input || input === 'app://newtab') return NEW_TAB;
  if (input.length > 8192 || /[\x00-\x1f\x7f]/.test(input)) throw new Error('地址无效');
  const looksLikeUrl = /^https?:\/\//i.test(input) || /^(localhost|(?:[a-z0-9-]+\.)+[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:[/?#]|$)/i.test(input);
  if (!looksLikeUrl) return `https://www.baidu.com/s?wd=${encodeURIComponent(input)}`;
  const url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('地址无效');
  return url.href;
}
function isWeb(value) { try { const u = new URL(value); return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password; } catch { return false; } }
function active() { return tabs.get(activeId); }
function tabState(tab) {
  const contents = tab.view.webContents;
  const nav = contents.navigationHistory;
  const url = contents.getURL();
  return { id: tab.id, title: url === NEW_TAB ? '新标签页' : (contents.getTitle() || '新标签页'),
    url: url === NEW_TAB ? '' : url, loading: contents.isLoading(), canGoBack: nav.canGoBack(),
    canGoForward: nav.canGoForward(), favicon: tab.favicon || '', error: tab.error || '' };
}
function state() {
  return { tabs: [...tabs.values()].map(tabState), activeId, bookmarks: bookmarksCache, history: historyCache };
}
function notify() { if (win && !win.isDestroyed()) win.webContents.send('browser:state', state()); }
function layout() {
  if (!win || win.isDestroyed()) return;
  const [width, height] = win.getContentSize();
  for (const tab of tabs.values()) {
    tab.view.setVisible(tab.id === activeId && !panel);
    tab.view.setBounds({ x: 0, y: HEADER_HEIGHT, width, height: Math.max(0, height - HEADER_HEIGHT) });
  }
}
async function openTab(value = '') {
  if (tabs.size >= 32) throw new Error('打开的标签页过多');
  const id = randomUUID();
  const view = new WebContentsView({ webPreferences: {
    partition: 'persist:exhibition-browser', sandbox: true, contextIsolation: true, nodeIntegration: false,
    preload: path.join(__dirname, 'newtab-preload.cjs'),
  } });
  const tab = { id, view, error: '', favicon: '' };
  tabs.set(id, tab);
  win.contentView.addChildView(view);
  activeId = id;
  panel = null;
  const contents = view.webContents;
  contents.setWindowOpenHandler(({ url }) => { if (isWeb(url)) void openTab(url); return { action: 'deny' }; });
  contents.on('will-navigate', (event, url) => { if (url !== NEW_TAB && !isWeb(url)) event.preventDefault(); });
  contents.on('will-redirect', (event, url) => { if (!isWeb(url)) event.preventDefault(); });
  contents.on('page-title-updated', () => notify());
  contents.on('did-navigate', (_event, url) => {
    if (isWeb(url)) { try { store.addVisit({ url, title: contents.getTitle() }); historyCache = store.listHistory({ limit: 200 }); } catch {} }
  });
  contents.on('page-favicon-updated', (_event, icons) => { tab.favicon = icons?.find(isWeb) || ''; notify(); });
  for (const event of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page']) contents.on(event, notify);
  contents.on('did-start-navigation', (_event, _url, _inPlace, main) => { if (main) tab.error = ''; });
  contents.on('did-fail-load', (_event, code, _description, _url, main) => { if (main && code !== -3) { tab.error = '网页无法打开，请检查地址和网络'; notify(); } });
  contents.on('render-process-gone', () => { tab.error = '页面已停止响应，请刷新重试'; notify(); });
  layout(); notify();
  try { await contents.loadURL(address(value)); } catch { tab.error = '网页无法打开，请检查地址和网络'; notify(); }
  return id;
}
async function command(name, payload = {}) {
  const tab = active();
  const contents = tab?.view.webContents;
  switch (name) {
    case 'new-tab': return openTab(payload.url);
    case 'activate-tab': if (tabs.has(payload.id)) { activeId = payload.id; panel = null; } break;
    case 'close-tab': {
      const target = tabs.get(payload.id);
      if (!target) break;
      tabs.delete(payload.id); win.contentView.removeChildView(target.view); target.view.webContents.close();
      if (!tabs.size) return openTab();
      if (activeId === payload.id) activeId = [...tabs.keys()].at(-1);
      break;
    }
    case 'navigate': if (contents) await contents.loadURL(address(payload.value)); break;
    case 'back': if (contents?.navigationHistory.canGoBack()) contents.navigationHistory.goBack(); break;
    case 'forward': if (contents?.navigationHistory.canGoForward()) contents.navigationHistory.goForward(); break;
    case 'reload': contents?.reload(); break;
    case 'stop': contents?.stop(); break;
    case 'toggle-bookmark': if (contents && isWeb(contents.getURL())) { store.toggleBookmark({ url: contents.getURL(), title: contents.getTitle() }); bookmarksCache = store.listBookmarks(); } break;
    case 'remove-bookmark': store.removeBookmark(payload.id); bookmarksCache = store.listBookmarks(); break;
    case 'remove-history': store.removeHistory(payload.id); historyCache = store.listHistory({ limit: 200 }); break;
    case 'clear-history': store.clearHistory(); historyCache = []; break;
    case 'show-panel': panel = ['history', 'bookmarks', 'menu'].includes(payload.name) ? payload.name : null; break;
    default: throw new Error('操作不可用');
  }
  layout(); notify(); return true;
}

app.whenReady().then(async () => {
  store = openStore(path.join(app.getPath('userData'), 'local-data'));
  historyCache = store.listHistory({ limit: 200 });
  bookmarksCache = store.listBookmarks();
  session.fromPartition('persist:exhibition-browser').setPermissionRequestHandler((_c, _p, callback) => callback(false));
  win = new BrowserWindow({ width: 1360, height: 880, minWidth: 720, minHeight: 520, title: '内容浏览器',
    autoHideMenuBar: true,
    ...(process.platform === 'win32' ? { titleBarStyle: 'hidden', titleBarOverlay: {
      color: '#e4edf0', symbolColor: '#344e55', height: 48,
    } } : {}),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false } });
  win.setMenuBarVisibility(false);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  ipcMain.handle('browser:state', event => event.sender === win.webContents ? state() : null);
  ipcMain.handle('browser:command', (event, name, payload) => {
    if (event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('操作不可用');
    return command(name, payload);
  });
  for (const [channel, action] of [['newtab:navigate', 'navigate'], ['newtab:new-tab', 'new-tab']]) {
    ipcMain.handle(channel, (event, value) => {
      const tab = [...tabs.values()].find(item => item.view.webContents === event.sender);
      if (!tab || tab.id !== activeId || event.senderFrame !== event.sender.mainFrame || event.sender.getURL() !== NEW_TAB) throw new Error('操作不可用');
      return command(action, action === 'navigate' ? { value } : { url: value });
    });
  }
  win.on('resize', layout);
  win.on('closed', () => { for (const tab of tabs.values()) if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close(); tabs.clear(); store.close(); });
  const controller = createAgentController({ getTabs: () => [...tabs.values()].map(tab => tab.view.webContents) });
  agentChannel = await startLocalChannel({ directory: app.getPath('userData'), controller });
  await win.loadFile(path.join(__dirname, 'ui/shell.html'));
  await openTab();
});
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => { if (agentChannel) void agentChannel.close(); });
