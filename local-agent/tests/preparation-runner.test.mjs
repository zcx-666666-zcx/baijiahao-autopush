import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPreparationRunner, runLocalPreparation } from '../preparation-runner.mjs';

const identity = { kind: 'baijiahao_id_sha256_v1', value: 'a'.repeat(64) };
const job = () => ({ id: 'job-1', user_id: 'user-1', expected_identity: identity, title: '文章', body: '正文' });
const input = () => ({ userId: 'user-1', assertContext: async () => {}, assertArticle: async () => {} });
const browser = current => ({
  getActiveAccount: () => ({ userId: 'user-1', accountId: 'local' }),
  readIdentity: async () => current(),
  withAccountSpace: async (_account, action) => action({ sdk: {}, task: {}, readCurrentIdentity: async () => current() }),
});

test('production entry remains closed before requesting any work', async () => {
  await assert.rejects(runLocalPreparation(input(), {}), /暂未开放/);
});

test('recovery-only results never download assets or prepare', async () => {
  let prepared = false;
  const run = createPreparationRunner({
    withScope: async (_input, action) => action({ claim: async () => ({ freshJob: null, recoveryOnly: true }),
      downloadAssets: async () => { throw new Error('must not download'); } }),
    prepare: async () => { prepared = true; },
  });
  assert.equal((await run(input(), browser(() => identity))).status, 'recovery_required');
  assert.equal(prepared, false);
});

test('a changed account aborts before downloading assets', async () => {
  let calls = 0;
  const run = createPreparationRunner({
    withScope: async (_input, action) => action({ claim: async () => ({ freshJob: job() }),
      downloadAssets: async () => { calls++; throw new Error('must not download'); } }),
    prepare: async () => { throw new Error('must not prepare'); },
  });
  await assert.rejects(run(input(), browser(() => ({ ...identity, value: 'b'.repeat(64) }))), /百家号/);
  assert.equal(calls, 0);
});

test('preparation verifies the same identity and removes its temporary images', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'baijiahao-job-'));
  const files = [1, 2, 3, 4].map(i => path.join(folder, `${i}.png`));
  let calls = 0;
  const run = createPreparationRunner({
    withScope: async (_input, action) => action({ claim: async () => ({ freshJob: job() }),
      downloadAssets: async () => ({ folder, files }) }),
    prepare: async ({ assertContext, imageFiles }) => { await assertContext(); calls++; assert.deepEqual(imageFiles, files); },
  });
  assert.equal((await run(input(), browser(() => identity))).status, 'prepared');
  assert.equal(calls, 1);
  await assert.rejects(fs.stat(folder), { code: 'ENOENT' });
});

test('identity changes during preparation stop the flow and clean images', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'baijiahao-job-'));
  const files = [1, 2, 3, 4].map(i => path.join(folder, `${i}.png`));
  let reads = 0;
  const run = createPreparationRunner({
    withScope: async (_input, action) => action({ claim: async () => ({ freshJob: job() }),
      downloadAssets: async () => ({ folder, files }) }),
    prepare: async ({ assertContext }) => { await assertContext(); },
  });
  await assert.rejects(run(input(), browser(() => ++reads === 1 ? identity : { ...identity, value: 'b'.repeat(64) })), /百家号/);
  await assert.rejects(fs.stat(folder), { code: 'ENOENT' });
});

test('article withdrawal stops preparation and removes temporary images', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'baijiahao-job-'));
  const files = [1, 2, 3, 4].map(i => path.join(folder, `${i}.png`));
  let checks = 0;
  const ctx = { ...input(), assertArticle: async () => { if (++checks > 1) throw new Error('文章已取消核对'); } };
  const run = createPreparationRunner({
    withScope: async (_input, action) => action({ claim: async () => ({ freshJob: job() }),
      downloadAssets: async () => ({ folder, files }) }),
    prepare: async ({ assertContext }) => { await assertContext(); },
  });
  await assert.rejects(run(ctx, browser(() => identity)), /文章已取消核对/);
  await assert.rejects(fs.stat(folder), { code: 'ENOENT' });
});
