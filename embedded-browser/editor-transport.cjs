'use strict';

// This bridge is private to the trusted local preparation runner. The page
// itself must never receive the bridge, its callbacks, or a CDP endpoint.
const { WebContentsView } = require('electron');
const { randomBytes, randomInt } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const EDITOR = '/builder/rc/edit';
const SETTINGS = '/builder/rc/settings/accountSet';
const AUTH_HOSTS = new Set(['passport.baidu.com', 'wappass.baidu.com', 'login.bce.baidu.com']);
const METHODS = new Set([
  'Page.enable', 'Page.getFrameTree', 'Page.stopLoading', 'Page.reload',
  'Page.createIsolatedWorld', 'Page.setInterceptFileChooserDialog',
  'Network.enable', 'Network.disable',
  'Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.getProperties', 'Runtime.releaseObject',
  'Runtime.releaseObjectGroup', 'Runtime.terminateExecution',
  'DOM.describeNode', 'DOM.getBoxModel', 'DOM.getFrameOwner', 'DOM.resolveNode', 'DOM.scrollIntoViewIfNeeded',
  'DOM.setFileInputFiles', 'Input.dispatchKeyEvent', 'Input.dispatchMouseEvent', 'Input.insertText',
]);

function pageKind(value) {
  if (value === 'about:blank') return 'blank';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return null;
    if (url.hostname === 'baijiahao.baidu.com') {
      if (url.pathname === EDITOR) return 'editor';
      if (url.pathname === SETTINGS) return 'settings';
    }
    if (AUTH_HOSTS.has(url.hostname)) return 'login';
  } catch {}
  return null;
}

function createEditorTransport({ session, protectContents, onCreate, onDestroy, allowedFiles }) {
  if (!session || typeof protectContents !== 'function' || typeof onCreate !== 'function' ||
      typeof onDestroy !== 'function' || !Array.isArray(allowedFiles)) {
    throw new TypeError('Editor transport requires an account session, view callbacks, and allowed files');
  }
  const files = new Set(allowedFiles.map(file => {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new TypeError('Invalid permitted image path');
    const resolved = fs.realpathSync(file);
    if (!fs.statSync(resolved).isFile()) throw new TypeError('Permitted image must be a file');
    return resolved;
  }));
  const targets = new Map();
  const sessions = new Map();
  let selected = false;
  let closed = false;
  let space;
  let activeId;
  let discover = false;

  function reply(message) {
    if (typeof ego.onCDPMessage === 'function') ego.onCDPMessage(JSON.stringify(message));
  }
  function targetInfo(target) {
    return { targetId: target.id, type: 'page', title: target.view.webContents.getTitle(),
      url: target.view.webContents.getURL() || 'about:blank', attached: Boolean(target.sessionId),
      canAccessOpener: false, browserContextId: 'account-editor' };
  }
  function assertSelected() {
    if (closed || !space || !selected) throw new Error('No active preparation space');
  }
  function drop(target, retain = false) {
    if (!target || !targets.has(target.id)) return;
    targets.delete(target.id);
    if (target.sessionId) sessions.delete(target.sessionId);
    const contents = target.view.webContents;
    if (!contents.isDestroyed()) {
      contents.debugger.removeListener('message', target.onMessage);
      try { if (contents.debugger.isAttached()) contents.debugger.detach(); } catch {}
    }
    if (!retain) {
      try { onDestroy(target.view); } finally {
        if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
      }
    }
    if (activeId === target.id) activeId = targets.keys().next().value;
    if (discover) reply({ method: 'Target.targetDestroyed', params: { targetId: target.id } });
  }
  function close() {
    if (closed) return;
    closed = true;
    selected = false;
    for (const target of [...targets.values()]) {
      try { drop(target); } catch {}
    }
    space = undefined;
  }
  async function addTarget(url = 'about:blank') {
    if (url !== 'about:blank' && !['editor', 'settings'].includes(pageKind(url))) {
      throw new Error('Unsupported preparation page');
    }
    if (targets.size >= 4) throw new Error('Too many preparation pages');
    const view = new WebContentsView({ webPreferences: {
      session, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
    } });
    const target = { id: randomBytes(16).toString('hex'), view, sessionId: undefined, onMessage: undefined };
    try {
      protectContents(view.webContents);
      for (const name of ['will-navigate', 'will-redirect']) {
        view.webContents.on(name, (event, urlValue, _inPlace, isMainFrame) => {
          if ((event.isMainFrame ?? isMainFrame) !== false && !pageKind(event.url || urlValue)) event.preventDefault();
        });
      }
      target.onMessage = (_event, method, params, childSessionId) => {
        if (!target.sessionId || childSessionId) return;
        reply({ method, params, sessionId: target.sessionId });
      };
      onCreate(view);
      view.webContents.debugger.attach('1.3');
      view.webContents.debugger.on('message', target.onMessage);
      targets.set(target.id, target);
      activeId = target.id;
      await view.webContents.loadURL(url);
      if (discover) reply({ method: 'Target.targetCreated', params: { targetInfo: targetInfo(target) } });
      return target;
    } catch (error) {
      if (targets.has(target.id)) drop(target);
      else {
        try { onDestroy(view); } catch {}
        if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
      }
      throw error;
    }
  }
  function handoff(targetId) {
    assertSelected();
    const candidates = [...targets.values()].filter(target => pageKind(target.view.webContents.getURL()) === 'editor');
    const target = targetId ? targets.get(targetId) : candidates.length === 1 ? candidates[0] : undefined;
    if (!target || pageKind(target.view.webContents.getURL()) !== 'editor') throw new Error('Editor page is not uniquely available');
    drop(target, true);
    close();
    return { targetId: target.id, view: target.view };
  }
  async function command(message) {
    assertSelected();
    const { method, params = {}, sessionId } = message;
    if (method === 'Target.getTargets' && !sessionId) return { targetInfos: [...targets.values()].map(targetInfo) };
    if (method === 'Target.setDiscoverTargets' && !sessionId) {
      discover = params.discover === true;
      return {};
    }
    if (method === 'Target.getTargetInfo' && !sessionId) {
      const target = targets.get(params.targetId || activeId);
      if (!target) throw new Error('Unknown target');
      return { targetInfo: targetInfo(target) };
    }
    if (method === 'Target.attachToTarget' && !sessionId) {
      const target = targets.get(params.targetId);
      if (!target) throw new Error('Unknown target');
      if (!target.sessionId) {
        target.sessionId = randomBytes(16).toString('hex');
        sessions.set(target.sessionId, target);
      }
      return { sessionId: target.sessionId };
    }
    if (method === 'Target.detachFromTarget' && !sessionId) {
      const target = sessions.get(params.sessionId);
      if (!target) throw new Error('Unknown target session');
      sessions.delete(target.sessionId);
      target.sessionId = undefined;
      return {};
    }
    if ((method === 'Target.activateTarget' || method === 'Target.closeTarget') && !sessionId) {
      const target = targets.get(params.targetId);
      if (!target) throw new Error('Unknown target');
      if (method === 'Target.closeTarget') { drop(target); return { success: true }; }
      activeId = target.id;
      return {};
    }
    const target = sessions.get(sessionId);
    if (!target || target.view.webContents.isDestroyed()) throw new Error('Unknown target session');
    if (method === 'Page.navigate') {
      if (!['editor', 'settings'].includes(pageKind(params.url)) || params.referrer) throw new Error('Navigation is limited to preparation pages');
      return target.view.webContents.debugger.sendCommand(method, { url: params.url });
    }
    if (!METHODS.has(method)) throw new Error(`Unsupported preparation command: ${method}`);
    const current = pageKind(target.view.webContents.getURL() || 'about:blank');
    if (!current || current === 'login') throw new Error('Please sign in before preparing an article');
    if ((method.startsWith('Input.') || method === 'DOM.setFileInputFiles') && current !== 'editor') {
      throw new Error('Input is limited to the editor');
    }
    if (method === 'DOM.setFileInputFiles') {
      if (!Array.isArray(params.files) || params.files.some(file => typeof file !== 'string' || !path.isAbsolute(file))) {
        throw new Error('Invalid image files');
      }
      const resolved = params.files.map(file => fs.realpathSync(file));
      if (resolved.some(file => !files.has(file) || !fs.statSync(file).isFile())) throw new Error('Image file is not authorized');
      return target.view.webContents.debugger.sendCommand(method, { ...params, files: resolved });
    }
    return target.view.webContents.debugger.sendCommand(method, params);
  }
  const ego = {
    async listTaskSpaces() { return { taskSpaces: space ? [{ ...space }] : [] }; },
    async createTaskSpace(name) {
      if (closed || space || typeof name !== 'string' || !name.trim()) throw new Error('Cannot create preparation space');
      space = { id: randomInt(1, 2 ** 48 - 1), taskId: name, name, ownership: 'agent' };
      try { await addTarget(); return { ...space }; } catch (error) { close(); throw error; }
    },
    async useTaskSpace(id) {
      if (closed || !space || space.id !== id) throw new Error('Unknown preparation space');
      selected = true;
      return {};
    },
    async listTabs() {
      assertSelected();
      return { tabs: [...targets.values()].map(target => ({ ...targetInfo(target), active: target.id === activeId })) };
    },
    async createTab(url) { assertSelected(); const target = await addTarget(url); return { targetId: target.id }; },
    async closeTaskSpace() { close(); return {}; },
    async completeTaskSpace() { assertSelected(); return {}; },
    sendCDPMessage(payload) {
      let message;
      try { message = JSON.parse(payload); } catch { throw new Error('Invalid CDP request'); }
      if (!Number.isSafeInteger(message.id) || typeof message.method !== 'string') throw new Error('Invalid CDP request');
      Promise.resolve().then(() => command(message)).then(
        result => reply({ id: message.id, result, ...(message.sessionId ? { sessionId: message.sessionId } : {}) }),
        error => reply({ id: message.id, error: { code: -32000, message: String(error?.message || error) },
          ...(message.sessionId ? { sessionId: message.sessionId } : {}) }),
      );
    },
  };
  return { ego, close, handoff };
}

module.exports = { createEditorTransport };
