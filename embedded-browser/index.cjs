'use strict';

const { createHash, randomBytes } = require('node:crypto');
const path = require('node:path');
const { app, WebContentsView, session } = require('electron');
const { createEgoTransport } = require('./ego-transport.cjs');
const { createEditorTransport } = require('./editor-transport.cjs');

// The homepage redirects signed-out users to HTTP; use its HTTPS entry directly.
const START_URL = 'https://baijiahao.baidu.com/pcui/register/index';
const IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/;
let sdkBusy = false;

function accountPartition({ userId, accountId }) {
  if (typeof userId !== 'string' || !IDENTIFIER.test(userId) ||
      typeof accountId !== 'string' || !IDENTIFIER.test(accountId)) {
    throw new Error('账号信息无效，请重新连接设备。');
  }
  const digest = createHash('sha256').update(JSON.stringify([userId, accountId])).digest('hex');
  return `persist:baijiahao-${digest}`;
}

function allowedNavigation(value) {
  if (value === 'about:blank') return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.hostname === 'baidu.com' || url.hostname.endsWith('.baidu.com'));
  } catch {
    return false;
  }
}

function protectContents(contents) {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  for (const name of ['will-navigate', 'will-redirect']) {
    contents.on(name, (event, url, _inPlace, isMainFrame) => {
      const mainFrame = event.isMainFrame ?? isMainFrame;
      if (mainFrame !== false && !allowedNavigation(event.url || url)) event.preventDefault();
    });
  }
}

function accountSession(account) {
  const current = session.fromPartition(accountPartition(account));
  current.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  current.setPermissionCheckHandler(() => false);
  return current;
}

async function identityFromPage(page) {
  await page.goto('https://baijiahao.baidu.com/builder/rc/settings/accountSet', { timeout: 45000 });
  const deadline = Date.now() + 20000;
  let id = null;
  while (Date.now() < deadline && !id) {
    id = await page.evaluate(() => {
      if (location.origin !== 'https://baijiahao.baidu.com' || !location.pathname.startsWith('/builder/rc/settings/accountSet')) return null;
      const containers = [...document.querySelectorAll('[class*="bjhIDCopy"]')].filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && el.querySelectorAll('[class*="bjhIdName"]').length === 1;
      });
      if (containers.length !== 1) return null;
      const value = containers[0].querySelector('[class*="bjhIdName"]').textContent || '';
      const matches = [...value.matchAll(/(?:^|\D)(\d{16})(?!\d)/g)].map((match) => match[1]);
      return matches.length === 1 ? matches[0] : null;
    });
    if (!id) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (typeof id !== 'string' || !/^\d{16}$/.test(id)) throw new Error('未识别到百家号，请检查登录状态。');
  return {
    kind: 'baijiahao_id_sha256_v1',
    value: createHash('sha256').update(`baijiahao-id-v1:${id}`).digest('hex'),
    display_name: `百家号 ID 尾号 ${id.slice(-4)}`,
  };
}

function createBrowserCore({ window, bounds }) {
  if (!window || window.isDestroyed()) throw new Error('应用窗口不可用。');
  let rect = bounds;
  let active = null;
  let busy = false;

  function assertIdle() {
    if (busy) throw new Error('账号正在处理中，请稍后再试。');
  }

  function closeAccount() {
    assertIdle();
    if (!active) return;
    const { view } = active;
    active = null;
    if (!window.isDestroyed()) window.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
  }

  async function openAccount(account, options = {}) {
    assertIdle();
    const partition = accountPartition(account);
    if (active?.partition === partition && !active.view.webContents.isDestroyed()) {
      active.visible = options.visible !== false;
      active.view.setVisible(active.visible);
      active.view.setBounds(rect);
      return;
    }
    closeAccount();
    busy = true;
    try {
      const currentSession = accountSession(account);
      const view = new WebContentsView({ webPreferences: {
        session: currentSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
      } });
      protectContents(view.webContents);
      active = { partition, account: { userId: account.userId, accountId: account.accountId },
        view, visible: options.visible !== false };
      window.contentView.addChildView(view);
      view.setBounds(rect);
      view.setVisible(active.visible);
      await view.webContents.loadURL(START_URL);
    } catch (error) {
      const failed = active;
      active = null;
      if (failed && !window.isDestroyed()) window.contentView.removeChildView(failed.view);
      if (failed && !failed.view.webContents.isDestroyed()) failed.view.webContents.close({ waitForBeforeUnload: false });
      throw error;
    } finally {
      busy = false;
    }
  }

  function hideAccount() {
    assertIdle();
    if (active && !active.view.webContents.isDestroyed()) {
      active.visible = false;
      active.view.setVisible(false);
    }
  }

  function showAccount() {
    assertIdle();
    if (active && !active.view.webContents.isDestroyed()) {
      active.visible = true;
      active.view.setBounds(rect);
      active.view.setVisible(true);
    }
  }

  function setBounds(next) {
    rect = next;
    if (active && !active.view.webContents.isDestroyed()) active.view.setBounds(rect);
  }

  function getActiveAccount() {
    return active ? { ...active.account } : null;
  }

  async function readIdentity(account) {
    assertIdle();
    const partition = accountPartition(account);
    if (!active || active.partition !== partition || active.view.webContents.isDestroyed()) {
      throw new Error('请先打开需要识别的百家号。');
    }
    if (sdkBusy) throw new Error('账号正在处理中，请稍后再试。');
    busy = true;
    sdkBusy = true;
    const current = active;
    const wasVisible = current.visible;
    let transport;
    let sdk;
    let task;
    const previousEgo = globalThis.ego;
    try {
      current.view.setVisible(false);
      process.env.EGO_BROWSER_STATE_DIR = path.join(app.getPath('userData'), 'browser-control');
      sdk = await import('./dist/ego-helpers.mjs');
      transport = createEgoTransport({ session: accountSession(account), protectContents, window });
      globalThis.ego = transport.ego;
      task = await sdk.taskSpace(`identity-${randomBytes(12).toString('hex')}`);
      return await identityFromPage(task.page('p1'));
    } finally {
      if (task) await task.finish({ keep: [] }).catch(() => {});
      try {
        if (transport) transport.close();
      } finally {
        try {
          if (sdk && transport) sdk.disposeBrowserRuntime(transport.ego);
        } finally {
          if (previousEgo === undefined) delete globalThis.ego;
          else globalThis.ego = previousEgo;
          sdkBusy = false;
          busy = false;
          if (active === current && !current.view.webContents.isDestroyed()) current.view.setVisible(wasVisible);
        }
      }
    }
  }

  async function withAccountSpace(account, callback, options = {}) {
    assertIdle();
    const partition = accountPartition(account);
    if (!active || active.partition !== partition || active.view.webContents.isDestroyed()) {
      throw new Error('请先打开需要使用的百家号。');
    }
    if (sdkBusy || typeof callback !== 'function') throw new Error('账号正在处理中，请稍后再试。');
    if (!Array.isArray(options.allowedFiles)) throw new Error('文章素材不可用。');
    busy = true;
    sdkBusy = true;
    const current = active;
    const wasVisible = current.visible;
    const previousEgo = globalThis.ego;
    let sdk;
    let task;
    let transport;
    let result;
    let failure;
    let retained;
    try {
      current.view.setVisible(false);
      process.env.EGO_BROWSER_STATE_DIR = path.join(app.getPath('userData'), 'browser-control');
      sdk = await import('./dist/ego-helpers.mjs');
      transport = createEditorTransport({
        session: accountSession(account),
        protectContents,
        allowedFiles: options.allowedFiles,
        onCreate(view) {
          if (window.isDestroyed()) throw new Error('应用窗口已关闭。');
          view.setVisible(false);
          window.contentView.addChildView(view);
          view.setBounds(rect);
        },
        onDestroy(view) {
          if (!window.isDestroyed()) window.contentView.removeChildView(view);
        },
      });
      globalThis.ego = transport.ego;
      task = await sdk.taskSpace(`prepare-${randomBytes(12).toString('hex')}`);
      let identityPage;
      const readCurrentIdentity = async () => {
        if (!identityPage) identityPage = await task.newPage();
        return identityFromPage(identityPage);
      };
      result = await callback({ sdk, task, readCurrentIdentity });
    } catch (error) {
      failure = error;
    } finally {
      if (task) {
        try { await task.finish({ keep: ['p1'] }); }
        catch (error) { failure ||= error; }
      }
      if (transport) {
        try { retained = transport.handoff(); }
        catch (error) { if (!failure) failure = error; }
        try { transport.close(); }
        catch (error) { if (!failure) failure = error; }
      }
      try {
        if (sdk && transport) sdk.disposeBrowserRuntime(transport.ego);
      } catch (error) { if (!failure) failure = error; }
      if (previousEgo === undefined) delete globalThis.ego;
      else globalThis.ego = previousEgo;
      try {
        if (retained && active === current && !window.isDestroyed()) {
          window.contentView.removeChildView(current.view);
          if (!current.view.webContents.isDestroyed()) current.view.webContents.close({ waitForBeforeUnload: false });
          current.view = retained.view;
          current.view.setBounds(rect);
          current.view.setVisible(wasVisible);
        } else if (active === current && !current.view.webContents.isDestroyed()) {
          current.view.setVisible(wasVisible);
        }
      } catch (error) {
        if (!failure) failure = error;
      } finally {
        sdkBusy = false;
        busy = false;
      }
    }
    if (failure) throw failure;
    return result;
  }

  return { openAccount, hideAccount, showAccount, closeAccount, setBounds, getActiveAccount, readIdentity, withAccountSpace };
}

module.exports = { createBrowserCore, accountSession, protectContents };
