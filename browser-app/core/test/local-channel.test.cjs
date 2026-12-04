'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { startLocalChannel, request } = require('../local-channel.cjs');

test('local channel authenticates and routes only named operations', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'browser-agent-test-'));
  const service = await startLocalChannel({ directory: dir, controller: { listTabs: () => [{ id: 1 }] } });
  try {
    assert.deepEqual(await request({ directory: dir, operation: 'listTabs' }), [{ id: 1 }]);
    await assert.rejects(request({ directory: dir, operation: 'evaluate', args: [1, 'evil'] }), /operation/i);
    await assert.rejects(request({ directory: dir, operation: 'listTabs', overrideToken: 'wrong' }), /auth/i);
  } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});
