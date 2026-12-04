'use strict';

const { randomBytes } = require('node:crypto');
const { RefMap } = require('./vendor/ego-lite/ref-map.cjs');
const ALLOWED = new Set(['http:', 'https:']);
const MAX_NODES = 3000;

// Only trusted main-process callers receive this object; pages receive no bridge.
function createAgentController({ getTabs }) {
  if (typeof getTabs !== 'function') throw new TypeError('getTabs is required');
  const snapshots = new Map();
  function target(id) {
    const tab = getTabs().find(item => item.id === id && !item.isDestroyed());
    if (!tab) throw new Error('Unknown tab');
    const url = new URL(tab.getURL());
    if (!ALLOWED.has(url.protocol) || url.username || url.password) throw new Error('Unsupported page');
    return tab;
  }
  async function command(tab, method, params) {
    if (!tab.debugger.isAttached()) tab.debugger.attach('1.3');
    return tab.debugger.sendCommand(method, params);
  }
  function nodeFrom(tab, ref) {
    const snapshot = snapshots.get(tab.id);
    const node = snapshot?.nodes.get(ref);
    if (!snapshot || snapshot.url !== tab.getURL() || !node) throw new Error('Page snapshot is stale; inspect again');
    return node.backendNodeId;
  }
  async function focusAndPoint(tab, ref) {
    const node = nodeFrom(tab, ref);
    const box = await command(tab, 'DOM.getBoxModel', { backendNodeId: node });
    const quad = box?.model?.content;
    if (!Array.isArray(quad) || quad.length !== 8 || !quad.every(Number.isFinite)) throw new Error('Element is not visible');
    const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
    const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
    snapshots.delete(tab.id);
    await command(tab, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await command(tab, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }
  return Object.freeze({
    listTabs() {
      return getTabs().filter(item => !item.isDestroyed()).flatMap(item => {
        try { const tab = target(item.id); return [{ id: tab.id, title: tab.getTitle().slice(0, 500), url: tab.getURL() }]; }
        catch { return []; }
      });
    },
    async snapshot(id) {
      const tab = target(id);
      const url = tab.getURL();
      const response = await command(tab, 'Accessibility.getFullAXTree');
      if (tab.isDestroyed() || tab.getURL() !== url) throw new Error('Page changed while inspecting');
      const refs = new RefMap({ allowFallback: false });
      const nodes = [];
      for (const node of (response?.nodes || []).slice(0, MAX_NODES)) {
        if (node.ignored) continue;
        const role = String(node.role?.value || '').slice(0, 100);
        const name = String(node.name?.value || '').slice(0, 1000);
        if (!role && !name) continue;
        const item = { role, name };
        if (Number.isInteger(node.backendDOMNodeId)) {
          item.ref = randomBytes(12).toString('hex');
          refs.add(item.ref, node.backendDOMNodeId, role, name);
        }
        nodes.push(item);
      }
      snapshots.set(tab.id, { url, nodes: refs });
      return { title: tab.getTitle().slice(0, 500), url, nodes };
    },
    async navigate(id, value) {
      const tab = target(id);
      const url = new URL(value);
      if (!ALLOWED.has(url.protocol) || url.username || url.password) throw new Error('Only web addresses are supported');
      snapshots.delete(tab.id);
      await tab.loadURL(url.href);
    },
    async click(id, ref) { await focusAndPoint(target(id), ref); },
    async fill(id, ref, value) {
      if (typeof value !== 'string' || value.length > 10000) throw new Error('Invalid input');
      const tab = target(id);
      await focusAndPoint(tab, ref);
      const modifiers = process.platform === 'darwin' ? 4 : 2;
      await command(tab, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers });
      await command(tab, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers });
      await command(tab, 'Input.insertText', { text: value });
    },
  });
}
module.exports = { createAgentController };
