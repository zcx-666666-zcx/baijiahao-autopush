'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

class FakeDebugger extends EventEmitter {
  constructor(contents) { super(); this.contents = contents; this.attached = false; this.calls = []; }
  attach() { this.attached = true; }
  detach() { this.attached = false; }
  isAttached() { return this.attached; }
  async sendCommand(method, params) {
    this.calls.push({ method, params });
    if (method === 'Page.navigate') this.contents.url = params.url;
    if (method === 'Runtime.evaluate') return { result: { value: true } };
    return {};
  }
}

class FakeContents extends EventEmitter {
  constructor() { super(); this.url = 'about:blank'; this.destroyed = false; this.debugger = new FakeDebugger(this); }
  getURL() { return this.url; }
  getTitle() { return ''; }
  isDestroyed() { return this.destroyed; }
  setWindowOpenHandler(handler) { this.openHandler = handler; }
  async loadURL(url) { this.url = url; }
  close() { this.destroyed = true; this.emit('destroyed'); }
}

class FakeView { constructor() { this.webContents = new FakeContents(); } }

const originalLoad = Module._load;
Module._load = function (name, ...args) {
  return name === 'electron' ? { WebContentsView: FakeView } : originalLoad.call(this, name, ...args);
};
let createEditorTransport;
try { ({ createEditorTransport } = require('../editor-transport.cjs')); }
finally { Module._load = originalLoad; }

async function setup(overrides = {}) {
  const views = [];
  const transport = createEditorTransport({
    session: {}, protectContents: () => {}, allowedFiles: [], strictCleanup: true,
    onCreate(view) { views.push(view); }, onDestroy() {}, ...overrides,
  });
  const space = await transport.ego.createTaskSpace('isolated');
  await transport.ego.useTaskSpace(space.id);
  const [{ targetId }] = (await transport.ego.listTabs()).tabs;
  let requestId = 0;
  const pending = new Map();
  transport.ego.onCDPMessage = value => {
    const response = JSON.parse(value);
    const waiting = pending.get(response.id);
    if (waiting) { pending.delete(response.id); waiting(response); }
  };
  function send(method, params = {}, sessionId) {
    const id = ++requestId;
    return new Promise(resolve => {
      pending.set(id, resolve);
      transport.ego.sendCDPMessage(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  const attach = await send('Target.attachToTarget', { targetId });
  return { transport, views, targetId, sessionId: attach.result.sessionId, send };
}

test('navigation blocks untrusted and insecure URLs', async () => {
  const { transport, views, send, sessionId } = await setup();
  for (const url of ['http://baijiahao.baidu.com/', 'https://baijiahao.baidu.com.evil.example/', 'https://example.com/']) {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    views[0].webContents.emit('will-navigate', event, url, false, true);
    assert.equal(event.prevented, true, url);
    assert.ok((await send('Page.navigate', { url }, sessionId)).error);
  }
  assert.equal((await transport.closeAndConfirm()).confirmed, true);
});

test('submission is dispatched once and then writes are blocked', async () => {
  const { transport, views, targetId, send, sessionId } = await setup();
  assert.ok((await send('Page.navigate', { url: 'https://baijiahao.baidu.com/builder/rc/edit' }, sessionId)).result);
  assert.deepEqual(await transport.sealForSubmit({ targetId, x: 100, y: 100 }), { dispatched: true });
  assert.equal(transport.wasSubmissionAttempted(), true);
  assert.throws(() => transport.sealForSubmit({ targetId, x: 100, y: 100 }));
  assert.ok((await send('Input.insertText', { text: 'unexpected' }, sessionId)).error);
  assert.ok((await send('Page.navigate', { url: 'https://baijiahao.baidu.com/builder/rc/edit' }, sessionId)).error);
  const result = await send('Runtime.evaluate', { expression: '1', throwOnSideEffect: false }, sessionId);
  assert.ok(result.result);
  const calls = views[0].webContents.debugger.calls;
  assert.equal(calls.filter(call => call.method === 'Input.dispatchMouseEvent').length, 2);
  assert.equal(calls.at(-1).params.throwOnSideEffect, true);
  assert.equal((await transport.closeAndConfirm()).confirmed, true);
});

test('a failed mouse dispatch is an unknown submission outcome', async () => {
  const { transport, views, targetId, send, sessionId } = await setup();
  await send('Page.navigate', { url: 'https://baijiahao.baidu.com/builder/rc/edit' }, sessionId);
  const debuggerApi = views[0].webContents.debugger;
  const original = debuggerApi.sendCommand.bind(debuggerApi);
  debuggerApi.sendCommand = (method, params) => method === 'Input.dispatchMouseEvent' ? Promise.reject(new Error('failed')) : original(method, params);
  await assert.rejects(transport.sealForSubmit({ targetId, x: 100, y: 100 }), { code: 'SUBMISSION_OUTCOME_UNKNOWN' });
  assert.equal(transport.wasSubmissionAttempted(), true);
  assert.throws(() => transport.sealForSubmit({ targetId, x: 100, y: 100 }));
  assert.equal((await transport.closeAndConfirm()).confirmed, true);
});

test('resource cleanup failure cannot be reported as confirmed', async () => {
  const { transport } = await setup({ onDestroy() { throw new Error('cannot remove view'); } });
  assert.equal((await transport.closeAndConfirm()).confirmed, false);
  assert.equal((await transport.closeAndConfirm()).confirmed, false);
});

test('success page is read-only for strict automatic tasks', async () => {
  const { transport, views, send, sessionId } = await setup();
  views[0].webContents.url = 'https://baijiahao.baidu.com/builder/rc/clue';
  assert.ok((await send('Input.insertText', { text: 'unexpected' }, sessionId)).error);
  assert.ok((await send('DOM.setFileInputFiles', { files: [] }, sessionId)).error);
  const observed = await send('Runtime.evaluate', { expression: '1', throwOnSideEffect: false }, sessionId);
  assert.ok(observed.result);
  assert.equal(views[0].webContents.debugger.calls.at(-1).params.throwOnSideEffect, true);
  assert.equal((await transport.closeAndConfirm()).confirmed, true);
});

test('submission waits for in-flight browser commands before dispatching', async () => {
  const { transport, views, targetId, send, sessionId } = await setup();
  await send('Page.navigate', { url: 'https://baijiahao.baidu.com/builder/rc/edit' }, sessionId);
  const debuggerApi = views[0].webContents.debugger;
  const original = debuggerApi.sendCommand.bind(debuggerApi);
  let release;
  let started;
  const began = new Promise(resolve => { started = resolve; });
  debuggerApi.sendCommand = async (method, params) => {
    if (method === 'Input.insertText') {
      started();
      await new Promise(resolve => { release = resolve; });
    }
    return original(method, params);
  };
  const previous = send('Input.insertText', { text: 'draft' }, sessionId);
  await began;
  const submit = transport.sealForSubmit({ targetId, x: 100, y: 100 });
  assert.equal(debuggerApi.calls.some(call => call.method === 'Input.dispatchMouseEvent'), false);
  release();
  await previous;
  assert.deepEqual(await submit, { dispatched: true });
  assert.equal((await transport.closeAndConfirm()).confirmed, true);
});

test('only explicitly allowed local files can be passed to the upload input', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'bjh-browser-test-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const permitted = path.join(folder, 'permitted.png');
  const other = path.join(folder, 'other.png');
  fs.writeFileSync(permitted, 'permitted');
  fs.writeFileSync(other, 'other');
  const { transport, send, sessionId } = await setup({ allowedFiles: [permitted] });
  await send('Page.navigate', { url: 'https://baijiahao.baidu.com/builder/rc/edit' }, sessionId);
  assert.ok((await send('DOM.setFileInputFiles', { files: [other], nodeId: 1 }, sessionId)).error);
  assert.ok((await send('DOM.setFileInputFiles', { files: [permitted], nodeId: 1 }, sessionId)).result);
  assert.equal((await transport.closeAndConfirm()).confirmed, true);
});
