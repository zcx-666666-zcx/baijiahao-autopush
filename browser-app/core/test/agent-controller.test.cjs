'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgentController } = require('../agent-controller.cjs');

function fixture() {
  const calls = [];
  const contents = {
    id: 7, isDestroyed: () => false, getURL: () => 'https://example.com/', getTitle: () => 'Example',
    loadURL: async url => calls.push(['navigate', url]),
    debugger: { isAttached: () => true, attach: () => {}, sendCommand: async (method, args) => {
      calls.push([method, args]);
      if (method === 'Accessibility.getFullAXTree') return { nodes: [
        { nodeId: '1', role: { value: 'button' }, name: { value: 'Search' }, backendDOMNodeId: 23 },
        { nodeId: '2', role: { value: 'textbox' }, name: { value: 'Password' }, value: { value: 'secret' }, backendDOMNodeId: 24 },
      ] };
      if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 20, 0, 20, 10, 0, 10] } };
      return {};
    } },
  };
  return { calls, contents, controller: createAgentController({ getTabs: () => [contents] }) };
}

test('lists only registered web tabs and returns accessibility text without input values', async () => {
  const { controller } = fixture();
  assert.equal(controller.listTabs()[0].id, 7);
  const snapshot = await controller.snapshot(7);
  assert.equal(snapshot.nodes[0].name, 'Search');
  assert.equal(JSON.stringify(snapshot).includes('secret'), false);
});

test('only references from the current snapshot may be clicked', async () => {
  const { controller, calls } = fixture();
  await assert.rejects(controller.click(7, 'missing'), /snapshot/i);
  const { nodes } = await controller.snapshot(7);
  await controller.click(7, nodes[0].ref);
  assert.equal(calls.filter(([name]) => name === 'Input.dispatchMouseEvent').length, 2);
});

test('rejects privileged navigation and unregistered tabs', async () => {
  const { controller } = fixture();
  await assert.rejects(controller.navigate(7, 'file:///etc/passwd'));
  await assert.rejects(controller.snapshot(8));
});
