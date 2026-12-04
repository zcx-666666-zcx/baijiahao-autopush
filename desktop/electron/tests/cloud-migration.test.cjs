'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { migrateCloud } = require('../cloud-migration.cjs');
const { createLocalStore } = require('../local-store.cjs');
const os = require('node:os');
const path = require('node:path');

const bytes = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const asset = { id: 'image-1', filename: 'a.png', content_type: 'image/png', size: bytes.length, sha256 };
function server(corrupt = false) {
  return async url => {
    const route = new URL(url).pathname;
    const data = route.endsWith('/auth/me') ? { id: 'user-1' } :
      route.endsWith('/assets') ? [asset] : route.endsWith('/articles') ? [{ id: 'article-1', title: '标题', body: '正文', facts: '资料', asset_ids: ['image-1'] }] :
      route.endsWith('/exhibitions') ? [{ id: 'exhibition-1', name: '展会', asset_refs: [{ asset_id: 'image-1', role: 'scene' }] }] : null;
    return data === null ? new Response(corrupt ? Buffer.from('damaged') : bytes, { headers: { 'Content-Type': 'image/png' } }) :
      new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
  };
}

test('downloads verified snapshot then merges without changing existing records', async () => {
  let received;
  const result = await migrateCloud({ base: 'https://zhanhui.cloud/baijiahao/', token: 'a'.repeat(40), userId: 'user-1', fetchImpl: server(),
    store: { importSnapshot: async snapshot => { received = { ...snapshot, bytes: await fs.readFile(snapshot.assets[0].stagedPath) }; return { exhibitions: 1, articles: 1, assets: 1, skipped: 0 }; } } });
  assert.equal(result.assets, 1);
  assert.deepEqual(received.bytes, bytes);
  assert.equal(received.articles[0].asset_ids[0], received.assets[0].id);
});

test('corrupt image stops migration before the local store is modified', async () => {
  let merged = false;
  await assert.rejects(migrateCloud({ base: 'https://zhanhui.cloud/baijiahao/', token: 'a'.repeat(40), userId: 'user-1', fetchImpl: server(true),
    store: { importSnapshot: async () => { merged = true; } } }));
  assert.equal(merged, false);
});

test('refuses an account mismatch and never imports', async () => {
  let merged = false;
  await assert.rejects(migrateCloud({ base: 'https://zhanhui.cloud/baijiahao/', token: 'a'.repeat(40), userId: 'other', fetchImpl: server(),
    store: { importSnapshot: async () => { merged = true; } } }));
  assert.equal(merged, false);
});

test('account switch during download aborts before local import', async () => {
  let checks = 0;
  let merged = false;
  await assert.rejects(migrateCloud({ base: 'https://zhanhui.cloud/baijiahao/', token: 'a'.repeat(40), userId: 'user-1', fetchImpl: server(),
    assertCurrent: async () => { if (++checks === 2) throw new Error('账号已变化'); },
    store: { importSnapshot: async () => { merged = true; } } }), /账号已变化/);
  assert.equal(merged, false);
});

test('retries do not replace existing local edits', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'migration-test-'));
  try {
    const store = createLocalStore({ directory, userId: 'user-1' });
    const input = { base: 'https://zhanhui.cloud/baijiahao/', token: 'a'.repeat(40), userId: 'user-1', fetchImpl: server(), store };
    await migrateCloud(input);
    const first = await store.listArticles();
    assert.equal(first.length, 1);
    await store.updateArticle('article-1', { title: '本机修改' });
    const result = await migrateCloud(input);
    assert.ok(result.skipped >= 3 || result.alreadyComplete);
    assert.equal((await store.listArticles()).length, 1);
    assert.equal((await store.getArticle('article-1')).title, '本机修改');
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});
