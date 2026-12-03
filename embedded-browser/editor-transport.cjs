'use strict';

// This bridge is private to the trusted local preparation runner. The page
// itself must never receive the bridge, its callbacks, or a CDP endpoint.
const { WebContentsView } = require('electron');
const { randomBytes, randomInt } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const EDITOR = '/builder/rc/edit';
const SETTINGS = '/builder/rc/settings/accountSet';
const SUCCESS = '/builder/rc/clue';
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
const SUCCESS_READ_METHODS = new Set([
  'Page.enable', 'Page.getFrameTree', 'Network.enable', 'Network.disable',
  'Runtime.evaluate', 'Runtime.releaseObject', 'Runtime.releaseObjectGroup',
]);

function pageKind(value) {
  if (value === 'about:blank') return 'blank';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return null;
    if (url.hostname === 'baijiahao.baidu.com') {
      if (url.pathname === EDITOR) return 'editor';
      if (url.pathname === SETTINGS) return 'settings';
      if (url.pathname === SUCCESS || url.pathname.startsWith(`${SUCCESS}/`)) return 'success';
    }
    if (AUTH_HOSTS.has(url.hostname)) return 'login';
  } catch {}
  return null;
}

function createEditorTransport({ session, protectContents, onCreate, onDestroy, allowedFiles, strictCleanup = false }) {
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
  const ownedTargets = new Set();
  const creating = new Set();
  const commands = new Set();
  let cleanupFailure = false;
  let confirmation;
  let submissionSealed = false;
  let submissionAttempted = false;
  let submitAttempt;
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
      try { if (contents.debugger.isAttached()) contents.debugger.detach(); } catch { if (strictCleanup) cleanupFailure = true; }
    }
    if (!retain) {
      try {
        if (!strictCleanup || !target.removed) {
          onDestroy(target.view);
          target.removed = true;
        }
      } catch (error) {
        if (strictCleanup) cleanupFailure = true;
        throw error;
      } finally {
        try { if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false }); }
        catch (error) { if (strictCleanup) cleanupFailure = true; throw error; }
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
      try { drop(target); } catch { if (strictCleanup) cleanupFailure = true; }
    }
    space = undefined;
  }
  function addTarget(url = 'about:blank') {
    if (closed || submissionSealed) return Promise.reject(new Error('Preparation space is closed for changes'));
    const pending = createTarget(url);
    creating.add(pending);
    pending.then(() => creating.delete(pending), () => creating.delete(pending));
    return pending;
  }
  async function createTarget(url) {
    if (url !== 'about:blank' && !['editor', 'settings'].includes(pageKind(url))) {
      throw new Error('Unsupported preparation page');
    }
    if (targets.size >= 4) throw new Error('Too many preparation pages');
    const targetId = randomBytes(16).toString('hex');
    let view;
    try {
      view = new WebContentsView({ webPreferences: {
        session, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
      } });
    } catch (error) {
      if (strictCleanup) cleanupFailure = true;
      throw error;
    }
    const target = { id: targetId, view, sessionId: undefined, onMessage: undefined,
      createAttempted: false, removed: false, successReadOnly: false };
    ownedTargets.add(target);
    try {
      protectContents(view.webContents);
      if (strictCleanup) view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      for (const name of ['will-navigate', 'will-redirect']) {
        view.webContents.on(name, (event, urlValue, _inPlace, isMainFrame) => {
          if ((event.isMainFrame ?? isMainFrame) === false) return;
          const kind = pageKind(event.url || urlValue);
          if (kind === 'success' && strictCleanup) target.successReadOnly = true;
          if (!kind || (kind === 'success' && !strictCleanup) || (target.successReadOnly && kind !== 'success')) event.preventDefault();
        });
      }
      view.webContents.on('did-navigate-in-page', (event, urlValue, isMainFrame) => {
        if (isMainFrame !== false && pageKind(urlValue) === 'success' && strictCleanup) target.successReadOnly = true;
      });
      target.onMessage = (_event, method, params, childSessionId) => {
        if (!target.sessionId || childSessionId) return;
        reply({ method, params, sessionId: target.sessionId });
      };
      target.createAttempted = true;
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
        try { if (target.createAttempted && !target.removed) { onDestroy(view); target.removed = true; } }
        catch { if (strictCleanup) cleanupFailure = true; }
        try { if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false }); }
        catch (closeError) { if (strictCleanup) cleanupFailure = true; throw closeError; }
      }
      throw error;
    }
  }
  function handoff(targetId) {
    if (strictCleanup) throw new Error('Automatic task pages cannot be handed off');
    assertSelected();
    const candidates = [...targets.values()].filter(target => pageKind(target.view.webContents.getURL()) === 'editor');
    const target = targetId ? targets.get(targetId) : candidates.length === 1 ? candidates[0] : undefined;
    if (!target || pageKind(target.view.webContents.getURL()) !== 'editor') throw new Error('Editor page is not uniquely available');
    drop(target, true);
    close();
    return { targetId: target.id, view: target.view };
  }
  async function closeAndConfirm() {
    if (!strictCleanup) return { confirmed: false };
    if (confirmation) return confirmation;
    closed = true;
    selected = false;
    confirmation = (async () => {
      const deadline = Date.now() + 10000;
      const destroyOne = target => new Promise(resolve => {
        const contents = target.view.webContents;
        let timer;
        const finish = () => {
          clearTimeout(timer);
          contents.removeListener('destroyed', finish);
          resolve();
        };
        try {
          if (target.createAttempted && !target.removed) {
            try { onDestroy(target.view); target.removed = true; } catch { cleanupFailure = true; }
          }
          if (contents.isDestroyed()) { resolve(); return; }
          contents.once('destroyed', finish);
          timer = setTimeout(() => { cleanupFailure = true; finish(); }, Math.max(1, deadline - Date.now()));
          try {
            if (contents.debugger.isAttached()) contents.debugger.detach();
            if (contents.debugger.isAttached()) cleanupFailure = true;
          } catch { cleanupFailure = true; }
          try { contents.close({ waitForBeforeUnload: false }); } catch { cleanupFailure = true; }
          if (contents.isDestroyed()) finish();
        } catch { cleanupFailure = true; finish(); }
      });
      await Promise.all([...ownedTargets].map(destroyOne));
      if (creating.size || commands.size || submitAttempt) {
        let timer;
        const settled = await Promise.race([
          Promise.allSettled([...creating, ...commands, ...(submitAttempt ? [submitAttempt] : [])]).then(() => true),
          new Promise(resolve => { timer = setTimeout(() => resolve(false), Math.max(1, deadline - Date.now())); }),
        ]);
        clearTimeout(timer);
        if (!settled) cleanupFailure = true;
      }
      await Promise.all([...ownedTargets].map(destroyOne));
      targets.clear();
      sessions.clear();
      space = undefined;
      let allDestroyed = false;
      try { allDestroyed = [...ownedTargets].every(target => target.view.webContents.isDestroyed()); }
      catch { cleanupFailure = true; }
      return { confirmed: !cleanupFailure && creating.size === 0 && commands.size === 0 && allDestroyed };
    })().catch(() => ({ confirmed: false }));
    return confirmation;
  }
  function sealForSubmit({ targetId, x, y } = {}) {
    if (!strictCleanup || closed || submissionSealed) throw new Error('Submission is unavailable');
    if (typeof targetId !== 'string' || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
      throw new Error('Submission target is invalid');
    }
    const target = targets.get(targetId);
    if (!target || target.view.webContents.isDestroyed() || pageKind(target.view.webContents.getURL()) !== 'editor') {
      throw new Error('Submission target is unavailable');
    }
    submissionSealed = true;
    submitAttempt = (async () => {
      let timer;
      const drained = await Promise.race([
        Promise.allSettled([...creating, ...commands]).then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), 10000); }),
      ]);
      clearTimeout(timer);
      if (!drained || closed || creating.size || commands.size || target.view.webContents.isDestroyed() ||
          pageKind(target.view.webContents.getURL()) !== 'editor') throw new Error('Submission could not be started');
      const expression = `(() => {
        const matches = [...document.querySelectorAll('button')].filter(el => {
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' &&
            style.visibility !== 'hidden' && (el.innerText || '').trim() === '发布';
        });
        if (matches.length !== 1 || matches[0].disabled) return false;
        const rect = matches[0].getBoundingClientRect();
        const hit = document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)});
        return !!hit && (hit === matches[0] || matches[0].contains(hit)) &&
          Math.abs(rect.left + rect.width / 2 - ${JSON.stringify(x)}) <= 1 &&
          Math.abs(rect.top + rect.height / 2 - ${JSON.stringify(y)}) <= 1;
      })()`;
      const observed = await target.view.webContents.debugger.sendCommand('Runtime.evaluate', {
        expression, returnByValue: true, throwOnSideEffect: true, disableBreaks: true,
      });
      if (closed || target.view.webContents.isDestroyed() || pageKind(target.view.webContents.getURL()) !== 'editor' ||
          observed.exceptionDetails || observed.result?.value !== true) throw new Error('Submission target could not be confirmed');
      try {
        submissionAttempted = true;
        await target.view.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await target.view.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      } catch {
        const error = new Error('Submission outcome is unknown');
        error.code = 'SUBMISSION_OUTCOME_UNKNOWN';
        throw error;
      }
      return { dispatched: true };
    })();
    return submitAttempt;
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
    const current = pageKind(target.view.webContents.getURL() || 'about:blank');
    if (strictCleanup && current === 'success') target.successReadOnly = true;
    if (target.successReadOnly || submissionSealed) {
      if (!SUCCESS_READ_METHODS.has(method)) throw new Error('Success page permits read-only observation only');
      if (method === 'Runtime.evaluate') {
        if (typeof params.expression !== 'string' || !params.expression) throw new Error('Invalid observation');
        return target.view.webContents.debugger.sendCommand(method, {
          ...params, throwOnSideEffect: true, disableBreaks: true,
        });
      }
      return target.view.webContents.debugger.sendCommand(method, params);
    }
    if (method === 'Page.navigate') {
      if (!['editor', 'settings'].includes(pageKind(params.url)) || params.referrer) throw new Error('Navigation is limited to preparation pages');
      return target.view.webContents.debugger.sendCommand(method, { url: params.url });
    }
    if (!METHODS.has(method)) throw new Error(`Unsupported preparation command: ${method}`);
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
      if (strictCleanup && closed) throw new Error('Preparation space is closed');
      let message;
      try { message = JSON.parse(payload); } catch { throw new Error('Invalid CDP request'); }
      if (!Number.isSafeInteger(message.id) || typeof message.method !== 'string') throw new Error('Invalid CDP request');
      const pending = Promise.resolve().then(() => command(message)).then(
        result => reply({ id: message.id, result, ...(message.sessionId ? { sessionId: message.sessionId } : {}) }),
        error => reply({ id: message.id, error: { code: -32000, message: String(error?.message || error) },
          ...(message.sessionId ? { sessionId: message.sessionId } : {}) }),
      );
      if (strictCleanup) {
        commands.add(pending);
        pending.then(() => commands.delete(pending), () => { cleanupFailure = true; commands.delete(pending); });
      }
    },
  };
  return { ego, close, handoff, closeAndConfirm, sealForSubmit,
    wasSubmissionAttempted: () => submissionAttempted };
}

module.exports = { createEditorTransport };
