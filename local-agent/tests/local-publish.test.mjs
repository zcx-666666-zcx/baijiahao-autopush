import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { publishLocalArticle } from '../local-publish.mjs';
const { createLocalStore } = createRequire(import.meta.url)('../../desktop/electron/local-store.cjs');

function setup() {
  const calls = [];
  const article = { id: 'a', title: '文章', body: '正文', asset_ids: ['1', '2', '3', '4'] };
  const store = { beginPublication: async () => { calls.push('begin'); return { article, assets: article.asset_ids.map(id => ({ id, path: `/images/${id}` })) }; },
    getArticle: async () => article, getAsset: async id => ({ path: `/images/${id}` }),
    markSubmitting: async () => calls.push('intent'), finishPublication: async (_id, result) => calls.push(result.status),
    abortPreparation: async () => calls.push('abort') };
  const browser = { getActiveAccount: () => ({ userId: 'u', accountId: 'local' }),
    readIdentity: async () => ({ kind: 'baijiahao_id_sha256_v1', value: 'a'.repeat(64) }),
    withAutomaticAccountSpace: async (_context, callback) => ({ result: await callback({ sdk: {}, task: { page: () => ({}) },
      readCurrentIdentity: async () => ({ kind: 'baijiahao_id_sha256_v1', value: 'a'.repeat(64) }), sealForSubmit: () => {} }), cleanupConfirmed: true }) };
  const args = { articleId: 'a', userId: 'u', store, browser, expectedIdentity: { kind: 'baijiahao_id_sha256_v1', value: 'a'.repeat(64) }, assertWorkspace: async () => {},
    prepare: async () => calls.push('prepare'), submit: async ({ beforeSubmit }) => { await beforeSubmit(); calls.push('click'); return { state: 'confirmed' }; } };
  return { args, calls };
}

test('publication records intent before click and saves confirmed result', async () => {
  const { args, calls } = setup();
  assert.equal((await publishLocalArticle(args)).state, 'confirmed');
  assert.deepEqual(calls, ['begin', 'prepare', 'intent', 'click', 'confirmed']);
});

test('rejects account changes before browser preparation and unlocks preparation', async () => {
  const { args, calls } = setup();
  args.expectedIdentity.value = 'b'.repeat(64);
  await assert.rejects(publishLocalArticle(args), /账号/);
  assert.deepEqual(calls, ['begin', 'abort']);
});

test('preparation failure never dispatches or marks failed after unsafe browser operations', async () => {
  const { args, calls } = setup();
  args.prepare = async () => { throw new Error('failed'); };
  await assert.rejects(publishLocalArticle(args));
  assert.equal(calls.includes('click'), false);
  assert.equal(calls.includes('abort'), false);
});

test('a lost result remains blocked and is never marked failed', async () => {
  const { args, calls } = setup();
  args.submit = async ({ beforeSubmit }) => { await beforeSubmit(); throw new Error('unknown'); };
  await assert.rejects(publishLocalArticle(args));
  assert.equal(calls.includes('abort'), false);
});

test('missing image aborts the lock before any browser preparation', async () => {
  const { args, calls } = setup();
  args.store.beginPublication = async () => { calls.push('begin'); return { article: { id: 'a', asset_ids: ['1', '2', '3', '4'] }, assets: [] }; };
  await assert.rejects(publishLocalArticle(args));
  assert.deepEqual(calls, ['begin', 'abort']);
});

test('coordinates against the actual local store and retains confirmed lock after restart', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bjh-publish-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createLocalStore({ directory, userId: 'u' });
  const assets = [];
  for (let i = 0; i < 4; i++) assets.push(await store.addAsset({ filename: `${i}.png`, bytes: Buffer.from(`89504e470d0a1a0a0000000${i}`, 'hex') }));
  const article = await store.createArticle({ title: '文章', body: '一\n\n二\n\n三\n\n四', facts: '事实', asset_ids: assets.map(a => a.id) });
  await store.approveArticle(article.id);
  const { args } = setup();
  const result = await publishLocalArticle({ ...args, articleId: article.id, store });
  assert.equal(result.state, 'confirmed');
  const reopened = createLocalStore({ directory, userId: 'u' });
  assert.equal((await reopened.listPublications())[0].status, 'confirmed');
  await assert.rejects(reopened.beginPublication(article.id, args.expectedIdentity), /发布/);
  const duplicate = await store.createArticle({ title: '文章', body: '一\n\n二\n\n三\n\n四', facts: '事实', asset_ids: assets.map(a => a.id) });
  await store.approveArticle(duplicate.id);
  await assert.rejects(reopened.beginPublication(duplicate.id, args.expectedIdentity), /发布/);
});
