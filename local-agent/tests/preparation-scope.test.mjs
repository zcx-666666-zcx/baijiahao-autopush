import test, { after, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const savedHome = process.env.HOME;
const key = Buffer.alloc(32, 42);
let home;
let post;
let downloadAssets = async () => { throw new Error('not used'); };

mock.module(new URL('../desktop-client.mjs', import.meta.url), {
  namedExports: {
    withDesktopJobCredentials: async (input, callback) => {
      await input.assertContext();
      return callback({ journalId: input.journalId, key, post, downloadAssets });
    },
  },
});

const jobs = await import('../desktop-jobs.mjs');
const input = () => ({ userId: 'user-1', journalId: randomBytes(32).toString('hex'), assertContext: async () => {} });
const job = () => ({ id: 'job-1', account_id: 'account-1', user_id: 'user-1', status: 'preparing',
  expected_identity: { kind: 'baijiahao_id_sha256_v1', value: 'a'.repeat(64) },
  assets: [1, 2, 3, 4].map(id => ({ id: `asset-${id}`, content_type: 'image/png', sha256: 'b'.repeat(64) })),
  title: 'title', body: 'one\n\ntwo\n\nthree\n\nfour' });

before(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), 'baijiahao-scope-test-')); process.env.HOME = home; });
after(async () => { if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome; await fs.rm(home, { recursive: true, force: true }); });

test('fresh preparation holds the journal lock and cannot claim twice', async () => {
  const context = input();
  post = async () => ({ job: job(), recovery_only: false });
  let savedClaim;
  await jobs.withPreparationScope(context, async scope => {
    savedClaim = scope.claim;
    const first = await scope.claim();
    assert.equal(first.freshJob.id, 'job-1');
    await assert.rejects(jobs.inspectJournal(context), /正被使用/);
    await assert.rejects(scope.claim(), /领取/);
  });
  await assert.rejects(savedClaim(), /结束/);
  assert.equal((await jobs.inspectJournal(context)).executionAllowed, false);
});

test('replayed claims never grant fresh execution', async () => {
  const context = input();
  post = async () => ({ job: job(), recovery_only: true });
  await jobs.withPreparationScope(context, async scope => {
    const result = await scope.claim();
    assert.equal(result.freshJob, null);
    assert.equal(result.recoveryOnly, true);
  });
  assert.equal((await jobs.inspectJournal(context)).jobId, 'job-1');
});

test('a lost response leaves a journal that blocks another fresh attempt', async () => {
  const context = input();
  post = async () => { throw new Error('lost response'); };
  await assert.rejects(jobs.withPreparationScope(context, scope => scope.claim()), /lost response/);
  await assert.rejects(jobs.withPreparationScope(context, scope => scope.claim()), /已有未结束/);
});

test('scope drains an abandoned download and removes its temporary folder', async () => {
  const context = input();
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'baijiahao-job-'));
  post = async () => ({ job: job(), recovery_only: false });
  downloadAssets = async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    return { folder, files: [] };
  };
  await assert.rejects(jobs.withPreparationScope(context, async scope => {
    const result = await scope.claim();
    void scope.downloadAssets(result.freshJob);
    throw new Error('cancelled');
  }), /cancelled/);
  await assert.rejects(fs.stat(folder), { code: 'ENOENT' });
});

test('an ignored operation rejection cannot make the scope appear successful', async () => {
  const context = input();
  post = async () => ({ job: job(), recovery_only: false });
  downloadAssets = async () => { throw new Error('download failed'); };
  await assert.rejects(jobs.withPreparationScope(context, async scope => {
    const result = await scope.claim();
    void scope.downloadAssets(result.freshJob).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 20));
    return 'success';
  }), /download failed/);
});
