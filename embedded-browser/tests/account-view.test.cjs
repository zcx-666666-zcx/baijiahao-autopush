'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

const partitions = new Map();
const session = {
  fromPartition(name) {
    if (!partitions.has(name)) partitions.set(name, {
      name, setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
    });
    return partitions.get(name);
  },
};

class FakeContents extends EventEmitter {
  constructor(currentSession) {
    super(); this.session = currentSession; this.destroyed = false;
    this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
  }
  setWindowOpenHandler(handler) { this.openHandler = handler; }
  isDestroyed() { return this.destroyed; }
  isLoading() { return false; }
  getURL() { return this.url || ''; }
  async loadURL(url) { this.url = url; }
  close() { this.destroyed = true; this.emit('destroyed'); }
}
class FakeView {
  constructor(options) { this.webContents = new FakeContents(options.webPreferences.session); }
  setBounds() {}
  setVisible(value) { this.visible = value; }
}
class FakePopup extends EventEmitter {
  constructor(currentSession) { super(); this.destroyed = false; this.webContents = new FakeContents(currentSession); }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; this.emit('closed'); }
}

const originalLoad = Module._load;
Module._load = function (name, ...args) {
  return name === 'electron' ? { app: {}, session, WebContentsView: FakeView } : originalLoad.call(this, name, ...args);
};
let createBrowserCore;
try { ({ createBrowserCore } = require('../index.cjs')); }
finally { Module._load = originalLoad; }

function createWindow() {
  const views = [];
  return { views, isDestroyed: () => false, contentView: {
    addChildView(view) { views.push(view); },
    removeChildView(view) { const index = views.indexOf(view); if (index >= 0) views.splice(index, 1); },
  } };
}

test('users have isolated browser sessions and reuse their own session', async () => {
  const window = createWindow();
  const core = createBrowserCore({ window, bounds: { x: 0, y: 0, width: 800, height: 600 } });
  await core.openAccount({ userId: 'user-a', accountId: 'local' });
  const first = window.views[0].webContents.session;
  await core.openAccount({ userId: 'user-b', accountId: 'local' });
  assert.notEqual(window.views[0].webContents.session, first);
  await core.openAccount({ userId: 'user-a', accountId: 'local' });
  assert.equal(window.views[0].webContents.session, first);
  core.closeAccount();
});

test('login popups require a trusted URL and disappear when the account is hidden', async () => {
  const window = createWindow();
  const core = createBrowserCore({ window, bounds: { x: 0, y: 0, width: 800, height: 600 } });
  const account = { userId: 'user-a', accountId: 'local' };
  await core.openAccount(account);
  const contents = window.views[0].webContents;
  assert.equal(contents.openHandler({ url: 'https://example.org/' }).action, 'deny');
  assert.equal(contents.url, 'https://example.org/');
  assert.equal(contents.openHandler({ url: 'http://passport.baidu.com/' }).action, 'deny');
  assert.equal(contents.openHandler({ url: 'https://passport.baidu.com/' }).action, 'allow');
  const popup = new FakePopup(contents.session);
  contents.emit('did-create-window', popup);
  await core.openAccount(account, { visible: false });
  assert.equal(popup.destroyed, true);
  core.closeAccount();
});

test('the visible browser navigates to a web address without changing sessions', async () => {
  const window = createWindow();
  const core = createBrowserCore({ window, bounds: { x: 0, y: 0, width: 800, height: 600 } });
  await core.openAccount({ userId: 'user-a', accountId: 'local' });
  const contents = window.views[0].webContents;
  const currentSession = contents.session;
  await core.navigate('example.com');
  assert.equal(contents.url, 'https://example.com/');
  assert.equal(contents.session, currentSession);
  await assert.rejects(core.navigate('file:///etc/passwd'));
  core.closeAccount();
});
