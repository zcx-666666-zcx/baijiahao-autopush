'use strict';

const { createHash, randomBytes } = require('node:crypto');
const path = require('node:path');
const { app, WebContentsView, session } = require('electron');
const { createEgoTransport } = require('./ego-transport.cjs');
const { createEditorTransport } = require('./editor-transport.cjs');
const { parseAddress, webUrl } = require('./address.cjs');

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

function protectContents(contents, options = {}) {
  contents.setWindowOpenHandler(options.openHandler || (() => ({ action: 'deny' })));
  for (const name of ['will-navigate', 'will-redirect']) {
    contents.on(name, (event, url, _inPlace, isMainFrame) => {
      const mainFrame = event.isMainFrame ?? isMainFrame;
      if (mainFrame !== false && !(options.allowWeb ? webUrl(event.url || url) : allowedNavigation(event.url || url))) event.preventDefault();
    });
  }
}

function isLoginPopup(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return false;
    if (url.hostname === 'passport.baidu.com' || url.hostname === 'wappass.baidu.com') return true;
    return url.hostname === 'baijiahao.baidu.com' && /^\/.*passVerification(?:\/|$)/i.test(url.pathname);
  } catch { return false; }
}

function accountSession(account) {
  const current = session.fromPartition(accountPartition(account));
  current.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  current.setPermissionCheckHandler(() => false);
  return current;
}

async function identityFromPage(page, includeFullId = false) {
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
    ...(includeFullId ? { fullId: id } : {}),
  };
}

function createBrowserCore({ window, bounds, onNavigationStateChange = () => {} }) {
  if (!window || window.isDestroyed()) throw new Error('应用窗口不可用。');
  let rect = bounds;
  let active = null;
  let busy = false;
  let automationBlocked = false;
  let preparationShield = null;
  let preparationEditor = null;
  const popups = new Set();

  function getNavigationState() {
    const contents = active?.view.webContents;
    if (!contents || contents.isDestroyed()) return { canGoBack: false, canGoForward: false, loading: false, url: '' };
    return { canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(), loading: contents.isLoading(), url: contents.getURL() };
  }

  function notifyNavigation() {
    try { onNavigationStateChange(getNavigationState()); } catch {}
  }

  function monitorNavigation(contents) {
    for (const event of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page']) {
      contents.on(event, notifyNavigation);
    }
  }

  function closePopups() {
    for (const popup of popups) if (!popup.isDestroyed()) popup.destroy();
    popups.clear();
  }

  function protectAccountContents(contents, owner = contents) {
    protectContents(contents, { allowWeb: true, openHandler: ({ url }) => {
      if (busy || !active || active.view.webContents !== owner || !active.visible) return { action: 'deny' };
      if (!isLoginPopup(url)) {
        const destination = webUrl(url);
        if (destination) owner.loadURL(destination).catch(() => {});
        return { action: 'deny' };
      }
      if (popups.size >= 3) return { action: 'deny' };
      return { action: 'allow', overrideBrowserWindowOptions: {
        parent: window, width: 760, height: 700, autoHideMenuBar: true,
        webPreferences: { session: contents.session, sandbox: true, contextIsolation: true,
          nodeIntegration: false, webSecurity: true },
      } };
    } });
    contents.on('did-create-window', popup => {
      if (busy || !active || active.view.webContents !== owner || !active.visible || popups.size >= 3) {
        popup.destroy();
        return;
      }
      popups.add(popup);
      protectAccountContents(popup.webContents, owner);
      popup.on('closed', () => popups.delete(popup));
    });
  }

  function assertIdle() {
    if (automationBlocked) throw new Error('自动任务的浏览器关闭状态未确认，请重新启动应用后检查。');
    if (busy) throw new Error('账号正在处理中，请稍后再试。');
  }

  function closeAccount() {
    assertIdle();
    closePopups();
    if (!active) return;
    const { view } = active;
    active = null;
    if (!window.isDestroyed()) window.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
    notifyNavigation();
  }

  async function openAccount(account, options = {}) {
    assertIdle();
    const partition = accountPartition(account);
    if (active?.partition === partition && !active.view.webContents.isDestroyed()) {
      if (options.visible === false) closePopups();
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
      protectAccountContents(view.webContents);
      monitorNavigation(view.webContents);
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
      notifyNavigation();
    }
  }

  function hideAccount() {
    assertIdle();
    closePopups();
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
    if (preparationEditor && !preparationEditor.webContents.isDestroyed()) preparationEditor.setBounds(rect);
    if (preparationShield && !preparationShield.webContents.isDestroyed()) preparationShield.setBounds(rect);
  }

  function getActiveAccount() {
    return active ? { ...active.account } : null;
  }

  function goBack() {
    assertIdle();
    const contents = active?.view.webContents;
    if (contents && !contents.isDestroyed() && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
  }

  function goForward() {
    assertIdle();
    const contents = active?.view.webContents;
    if (contents && !contents.isDestroyed() && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
  }

  function reload() {
    assertIdle();
    const contents = active?.view.webContents;
    if (contents && !contents.isDestroyed()) contents.reload();
  }

  async function navigate(input) {
    assertIdle();
    const contents = active?.view.webContents;
    if (!contents || contents.isDestroyed()) throw new Error('请先打开浏览器');
    await contents.loadURL(parseAddress(input));
  }

  async function readIdentityInternal(account, includeFullId) {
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
    closePopups();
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
      return await identityFromPage(task.page('p1'), includeFullId);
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

  async function readIdentity(account) {
    return readIdentityInternal(account, false);
  }

  async function readIdentityWithFullId(account) {
    return readIdentityInternal(account, true);
  }

  async function withAccountSpaceInternal(account, callback, options = {}, automatic = false) {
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
    let cleanupConfirmed = !automatic;
    let submissionAttempted = false;
    try {
      closePopups();
      current.view.setVisible(false);
      if (wasVisible && !automatic) {
        preparationShield = new WebContentsView({ webPreferences: {
          sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
        } });
        preparationShield.setBackgroundColor('#00000000');
        preparationShield.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        preparationShield.webContents.on('will-navigate', event => event.preventDefault());
        window.contentView.addChildView(preparationShield);
        preparationShield.setBounds(rect);
        await preparationShield.webContents.loadURL('data:text/html,<body style="background:transparent"></body>');
        preparationShield.webContents.focus();
      }
      process.env.EGO_BROWSER_STATE_DIR = path.join(app.getPath('userData'), 'browser-control');
      sdk = await import('./dist/ego-helpers.mjs');
      transport = createEditorTransport({
        session: accountSession(account),
        protectContents,
        allowedFiles: options.allowedFiles,
        strictCleanup: automatic,
        onCreate(view) {
          if (window.isDestroyed()) throw new Error('应用窗口已关闭。');
          if (!preparationEditor) preparationEditor = view;
          view.setVisible(!automatic && wasVisible && view === preparationEditor);
          window.contentView.addChildView(view);
          view.setBounds(rect);
          if (preparationShield && !preparationShield.webContents.isDestroyed()) {
            window.contentView.removeChildView(preparationShield);
            window.contentView.addChildView(preparationShield);
            preparationShield.webContents.focus();
          }
        },
        onDestroy(view) {
          if (preparationEditor === view) preparationEditor = null;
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
      result = await callback({ sdk, task, readCurrentIdentity,
        ...(automatic ? { sealForSubmit: options => transport.sealForSubmit(options) } : {}) });
    } catch (error) {
      failure = error;
    } finally {
      if (task && !automatic) {
        try { await task.finish({ keep: ['p1'] }); }
        catch (error) { failure ||= error; }
      }
      if (transport) {
        if (automatic) {
          try { cleanupConfirmed = (await transport.closeAndConfirm()).confirmed === true; }
          catch { cleanupConfirmed = false; }
          submissionAttempted = transport.wasSubmissionAttempted();
        } else {
          try { retained = transport.handoff(); }
          catch (error) { if (!failure) failure = error; }
          try { transport.close(); }
          catch (error) { if (!failure) failure = error; }
        }
      } else if (automatic) {
        cleanupConfirmed = true;
      }
      try {
        if (sdk && transport) sdk.disposeBrowserRuntime(transport.ego);
      } catch (error) {
        if (!failure) failure = error;
        if (automatic) cleanupConfirmed = false;
      }
      if (previousEgo === undefined) delete globalThis.ego;
      else globalThis.ego = previousEgo;
      const shield = preparationShield;
      preparationShield = null;
      preparationEditor = null;
      if (shield) {
        try { if (!window.isDestroyed()) window.contentView.removeChildView(shield); }
        catch (error) { if (!failure) failure = error; }
        try { if (!shield.webContents.isDestroyed()) shield.webContents.close({ waitForBeforeUnload: false }); }
        catch (error) { if (!failure) failure = error; }
      }
      try {
        if (retained && active === current && !window.isDestroyed()) {
          window.contentView.removeChildView(current.view);
          if (!current.view.webContents.isDestroyed()) current.view.webContents.close({ waitForBeforeUnload: false });
          current.view = retained.view;
          protectAccountContents(current.view.webContents);
          monitorNavigation(current.view.webContents);
          current.view.setBounds(rect);
          current.view.setVisible(wasVisible);
        } else if ((!automatic || cleanupConfirmed) && active === current && !current.view.webContents.isDestroyed()) {
          current.view.setVisible(wasVisible);
        }
      } catch (error) {
        if (!failure) failure = error;
        if (retained && current.view !== retained.view) {
          try { if (!window.isDestroyed()) window.contentView.removeChildView(retained.view); } catch {}
          try { if (!retained.view.webContents.isDestroyed()) retained.view.webContents.close({ waitForBeforeUnload: false }); } catch {}
        }
      } finally {
        if (automatic && !cleanupConfirmed) automationBlocked = true;
        else sdkBusy = false;
        busy = false;
        notifyNavigation();
      }
    }
    if (automatic && (failure || !cleanupConfirmed)) {
      const error = new Error(cleanupConfirmed ? '自动任务未完成。' : '自动任务结束后浏览器关闭状态未确认。');
      error.code = cleanupConfirmed ? 'AUTOMATION_EXECUTION_FAILED' : 'AUTOMATION_CLEANUP_UNCONFIRMED';
      error.cleanupConfirmed = cleanupConfirmed;
      error.submissionAttempted = submissionAttempted;
      throw error;
    }
    if (failure) throw failure;
    return automatic ? { result, cleanupConfirmed: true, submissionAttempted } : result;
  }

  async function withAccountSpace(account, callback, options = {}) {
    return withAccountSpaceInternal(account, callback, options, false);
  }

  async function withAutomaticAccountSpace(account, callback, options = {}) {
    return withAccountSpaceInternal(account, callback, options, true);
  }

  return { openAccount, hideAccount, showAccount, closeAccount, setBounds, getActiveAccount,
    goBack, goForward, reload, getNavigationState, readIdentity, readIdentityWithFullId,
    withAccountSpace, withAutomaticAccountSpace, navigate };
}

module.exports = { createBrowserCore, accountSession, protectContents };
