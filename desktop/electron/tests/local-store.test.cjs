'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createLocalStore } = require('../local-store.cjs');
const { handleLocalContentRequest, isLocalContentPath } = require('../local-api.cjs');

test('stores images, exhibitions and articles locally across restart and isolates accounts', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bjh-local-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createLocalStore({ directory, userId: 'user-one' });
  const asset = await store.addAsset({ filename: 'one.png', bytes: Buffer.from('89504e470d0a1a0a00000000', 'hex') });
  const exhibition = await store.createExhibition({ name: '展会', asset_refs: [{ asset_id: asset.id, role: 'scene' }] });
  const article = await store.createArticle({ title: '标题', body: '正文', facts: '事实', exhibition_id: exhibition.id, asset_ids: [asset.id] });
  const again = createLocalStore({ directory, userId: 'user-one' });
  assert.equal((await again.getArticle(article.id)).exhibition_id, exhibition.id);
  assert.equal((await fs.readFile((await again.getAsset(asset.id)).path)).length, asset.size);
  assert.deepEqual(await createLocalStore({ directory, userId: 'user-two' }).listArticles(), []);
  await assert.rejects(() => again.updateExhibition(exhibition.id, { revision: 2, name: '冲突' }), /修改/);
});

test('imports cloud snapshot without overwriting locally edited records', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bjh-local-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createLocalStore({ directory, userId: 'user' });
  const record = { id: 'article-1', title: '云端', body: '正文', facts: '事实', asset_ids: [], exhibition_id: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  await store.importSnapshot({ articles: [record], exhibitions: [], assets: [] });
  await store.updateArticle(record.id, { title: '本地' });
  await store.importSnapshot({ articles: [record], exhibitions: [], assets: [] });
  assert.equal((await store.getArticle(record.id)).title, '本地');
  assert.equal(await store.hasCompletedCloudMigration(), true);
});

test('concurrent instances do not lose writes and submission remains locked across restart', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bjh-local-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const first = createLocalStore({ directory, userId: 'u' });
  const second = createLocalStore({ directory, userId: 'u' });
  await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? first : second).createExhibition({ name: `展会 ${i}` })));
  assert.equal((await first.listExhibitions()).length, 12);
  const assets = [];
  for (let i = 0; i < 4; i++) assets.push(await first.addAsset({ filename: `${i}.png`, bytes: Buffer.from(`89504e470d0a1a0a0000000${i}`, 'hex') }));
  const article = await first.createArticle({ title: '标题', facts: '事实', body: '一\n\n二\n\n三\n\n四', asset_ids: assets.map(a => a.id) });
  await first.approveArticle(article.id);
  const identity = { kind: 'baijiahao_id_sha256_v1', value: 'a'.repeat(64) };
  await first.beginPublication(article.id, identity);
  await first.markSubmitting(article.id);
  await assert.rejects(() => second.beginPublication(article.id, identity), /发布/);
  await assert.rejects(() => second.updateArticle(article.id, { title: '新标题' }), /发布/);
  assert.equal((await second.listPublications())[0].status, 'unknown');
  const duplicate = await second.createArticle({ title: article.title, body: article.body, facts: article.facts, asset_ids: article.asset_ids });
  await second.approveArticle(duplicate.id);
  await assert.rejects(() => second.beginPublication(duplicate.id, identity), /发布/);
  await second.beginPublication(duplicate.id, { ...identity, value: 'b'.repeat(64) });
});

test('local API never forwards import or job mutations and returns local articles', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bjh-api-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createLocalStore({ directory, userId: 'u' });
  const add = new Request('workspace://app/api/articles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '标题', body: '正文', facts: '事实', asset_ids: [] }) });
  assert.equal((await handleLocalContentRequest(add, store)).status, 201);
  const response = await handleLocalContentRequest(new Request('workspace://app/api/articles'), store);
  assert.equal((await response.json()).length, 1);
  for (const pathname of ['/api/import/commit', '/api/jobs/new', '/api/exhibitions/import']) {
    assert.equal(isLocalContentPath(pathname), true);
    assert.notEqual((await handleLocalContentRequest(new Request(`workspace://app${pathname}`, {method: 'POST'}), store)).status, 200);
  }
});
