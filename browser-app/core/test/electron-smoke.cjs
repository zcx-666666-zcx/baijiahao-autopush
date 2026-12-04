'use strict';
const { app, BrowserWindow } = require('electron');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createAgentController } = require('../agent-controller.cjs');
const { startLocalChannel, request } = require('../local-channel.cjs');

app.whenReady().then(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-electron-'));
  const server = http.createServer((_req, res) => res.end('<html><title>AI Test</title><button onclick="this.textContent=\'Clicked\'">Click me</button><label>Search <input id="query"></label></html>'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let channel, window;
  try {
    window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    await window.loadURL(`http://127.0.0.1:${server.address().port}/`);
    const controller = createAgentController({ getTabs: () => [window.webContents] });
    channel = await startLocalChannel({ directory: dir, controller });
    const [tab] = await request({ directory: dir, operation: 'listTabs' });
    const snap = await request({ directory: dir, operation: 'snapshot', args: [tab.id] });
    const button = snap.nodes.find(node => node.role === 'button' && node.name === 'Click me');
    assert.ok(button?.ref);
    await request({ directory: dir, operation: 'click', args: [tab.id, button.ref] });
    const updated = await request({ directory: dir, operation: 'snapshot', args: [tab.id] });
    assert.ok(updated.nodes.some(node => node.name === 'Clicked'));
    const input = updated.nodes.find(node => node.role === 'textbox' && node.name === 'Search');
    assert.ok(input?.ref);
    await request({ directory: dir, operation: 'fill', args: [tab.id, input.ref, 'hello'] });
    assert.equal(await window.webContents.executeJavaScript('document.querySelector("#query").value'), 'hello');
    console.log('ELECTRON_AGENT_SMOKE_OK');
  } finally {
    if (channel) await channel.close();
    if (window) window.destroy();
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
