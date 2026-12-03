import test, { after, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const savedHome = process.env.HOME;
let temporaryHome;
const journalKey = Buffer.alloc(32, 19);
let server;
let downloadAssets;

mock.module(new URL('../desktop-client.mjs', import.meta.url), {
  namedExports: {
    withDesktopJobCredentials: async (input, callback) => {
      await input.assertContext();
      return callback({ journalId: input.journalId, key: journalKey, post: server, downloadAssets });
    },
  },
});

const jobs = await import('../desktop-jobs.mjs');
const { withJournal } = await import('../desktop-journal.mjs');

before(async () => {
  temporaryHome = await fs.mkdtemp(path.join(os.tmpdir(), 'baijiahao-journal-test-'));
  process.env.HOME = temporaryHome;
});

after(async () => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (temporaryHome) await fs.rm(temporaryHome, { recursive: true, force: true });
});

function context() {
  return { userId: 'user-1', journalId: randomBytes(32).toString('hex'), assertContext: async () => {} };
}

test('a lost claim response recovers the same request and never authorizes execution', async () => {
  const input = context();
  const requests = [];
  server = async (endpoint, payload) => {
    assert.equal(endpoint, '/api/desktop/jobs/claim');
    requests.push(payload);
    if (requests.length === 1) throw new Error('connection lost');
    return { recovery_only: true, job: { id: 'job-1', account_id: 'account-1', user_id: 'user-1', status: 'preparing' } };
  };

  await assert.rejects(jobs.claimOnce(input), /connection lost/);
  await assert.rejects(jobs.claimOnce(input), /已有未结束/);
  const recovered = await jobs.recoverClaim(input);
  assert.deepEqual(requests[1], requests[0]);
  assert.equal(recovered.jobId, 'job-1');
  assert.equal(recovered.recoveryOnly, true);
  assert.equal(recovered.executionAllowed, false);
});

test('lost failure acknowledgment is retried with the same event', async () => {
  const input = context();
  const events = [];
  server = async (endpoint, payload) => {
    if (endpoint.endsWith('/claim')) {
      return { recovery_only: false, job: { id: 'job-2', account_id: 'account-1', user_id: 'user-1', status: 'preparing' } };
    }
    assert.equal(endpoint, '/api/desktop/jobs/job-2/state');
    events.push(payload);
    if (events.length === 1) throw new Error('connection lost');
    return { ok: true, state: 'failed', recovery_only: true };
  };

  await jobs.claimOnce(input);
  await assert.rejects(jobs.reportPreparationFailure(input, 'failed'), /connection lost/);
  await assert.rejects(jobs.claimOnce(input), /已有未结束/);
  const recovered = await jobs.recoverState(input);
  assert.deepEqual(events[1], events[0]);
  assert.equal(recovered.phase, 'terminal');
  assert.equal(recovered.executionAllowed, false);
});

test('unknown publication cannot be reported as failed or closed', async () => {
  const input = context();
  let calls = 0;
  server = async () => {
    calls++;
    return { recovery_only: true, job: { id: 'job-3', account_id: 'account-1', user_id: 'user-1', status: 'unknown' } };
  };

  await jobs.claimOnce(input);
  await assert.rejects(jobs.reportPreparationFailure(input, 'failed'), /任务状态不允许/);
  await assert.rejects(jobs.reportBrowserClosed(input, {
    jobId: 'job-3', automaticResult: { cleanupConfirmed: true, submissionAttempted: false },
  }), /未确认/);
  await assert.rejects(jobs.claimOnce(input), /已有未结束/);
  assert.equal(calls, 1);
});

test('a lost close receipt prevents another claim until the same receipt is acknowledged', async () => {
  const input = context();
  const receipts = [];
  let claims = 0;
  server = async (endpoint, payload) => {
    if (endpoint.endsWith('/claim')) {
      claims++;
      if (claims === 1) return { recovery_only: false, job: { id: 'job-4', account_id: 'account-1', user_id: 'user-1', status: 'preparing' } };
      return { job: null, recovery_only: false };
    }
    if (endpoint.endsWith('/state')) return { ok: true, state: 'failed', recovery_only: false };
    assert.equal(endpoint, '/api/desktop/jobs/job-4/closed');
    receipts.push(payload);
    if (receipts.length === 1) throw new Error('connection lost');
    return { ok: true, released: true };
  };
  const cleanup = { jobId: 'job-4', automaticResult: { cleanupConfirmed: true, submissionAttempted: false } };

  await jobs.claimOnce(input);
  await jobs.reportPreparationFailure(input, 'failed');
  await assert.rejects(jobs.reportBrowserClosed(input, cleanup), /connection lost/);
  await assert.rejects(jobs.claimOnce(input), /已有未结束/);
  const closed = await jobs.reportBrowserClosed(input, cleanup);
  assert.deepEqual(receipts[1], receipts[0]);
  assert.equal(closed.phase, 'closed');
  const next = await jobs.claimOnce(input);
  assert.equal(next.phase, 'empty');
  assert.equal(claims, 2);
});

test('a claim response for a different user is rejected and blocks further claims', async () => {
  const input = context();
  server = async () => ({ recovery_only: false, job: {
    id: 'job-5', account_id: 'account-1', user_id: 'another-user', status: 'preparing',
  } });

  await assert.rejects(jobs.claimOnce(input), /领取结果异常/);
  await assert.rejects(jobs.claimOnce(input), /已有未结束/);
});

test('a completed abandonment remains usable when its response was lost and claim is recovered first', async () => {
  const input = context();
  let requests = 0;
  server = async endpoint => {
    if (endpoint === '/api/desktop/jobs/claim/abandon') throw new Error('connection lost');
    assert.equal(endpoint, '/api/desktop/jobs/claim');
    requests++;
    if (requests === 1) return { status: 'pending', recovery_only: true };
    return { job: null, recovery_only: true };
  };

  await jobs.claimOnce(input);
  await assert.rejects(jobs.abandonPendingClaim(input), /connection lost/);
  assert.equal((await jobs.recoverClaim(input)).phase, 'empty');
  assert.equal((await jobs.claimOnce(input)).phase, 'empty');
});

test('a preparation scope claims once and cannot be used after it ends', async () => {
  const input = context();
  const job = { id: 'job-6', account_id: 'account-1', user_id: 'user-1', status: 'preparing' };
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'baijiahao-job-'));
  let calls = 0;
  server = async () => { calls++; return { recovery_only: false, job }; };
  downloadAssets = async requested => { assert.equal(requested, job); return { folder, files: ['image'] }; };
  let capturedScope;

  const result = await jobs.withPreparationScope(input, async scope => {
    capturedScope = scope;
    const claimed = await scope.claim();
    assert.equal(claimed.freshJob, job);
    await assert.rejects(scope.claim(), /本轮只能领取一次/);
    assert.deepEqual(await scope.downloadAssets(claimed.freshJob), { folder, files: ['image'] });
    await assert.rejects(scope.downloadAssets(claimed.freshJob), /任务素材不可用/);
    return 'done';
  });
  assert.equal(result, 'done');
  await assert.rejects(fs.stat(folder), { code: 'ENOENT' });
  assert.equal(calls, 1);
  await assert.rejects(capturedScope.claim(), /操作已结束/);
});

test('a recovered claim is not exposed as a fresh executable job', async () => {
  const input = context();
  server = async () => ({ recovery_only: true, job: {
    id: 'job-7', account_id: 'account-1', user_id: 'user-1', status: 'preparing',
  } });
  let downloads = 0;
  downloadAssets = async () => { downloads++; };

  await jobs.withPreparationScope(input, async scope => {
    const claimed = await scope.claim();
    assert.equal(claimed.freshJob, null);
    assert.equal(claimed.executionAllowed, false);
    await assert.rejects(scope.downloadAssets({ id: 'job-7' }), /任务素材不可用/);
  });
  assert.equal(downloads, 0);
});

test('a preparation scope keeps its journal locked until an unawaited claim settles', async () => {
  const input = context();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  server = async () => {
    entered.resolve();
    await release.promise;
    return { job: null, recovery_only: false };
  };

  const execution = jobs.withPreparationScope(input, async scope => {
    void scope.claim();
    await entered.promise;
  });
  await entered.promise;
  await assert.rejects(jobs.claimOnce(input), /正被使用/);
  release.resolve();
  await assert.rejects(execution, /操作尚未结束/);
  assert.equal((await jobs.inspectJournal(input)).phase, 'empty');
});

test('journal is encrypted, authenticated and protected against concurrent access', async () => {
  const id = randomBytes(32).toString('hex');
  const value = { secret: 'private article data' };
  const filename = path.join(temporaryHome, '.baijiahao-autopush', 'desktop-journals', `${id}.journal`);

  await withJournal(id, journalKey, async journal => {
    await journal.write(value);
    assert.deepEqual(await journal.read(), value);
    await assert.rejects(withJournal(id, journalKey, async () => {}), /正被使用/);
  });
  const ciphertext = await fs.readFile(filename);
  assert.equal(ciphertext.includes(Buffer.from(value.secret)), false);
  ciphertext[ciphertext.length - 1] ^= 1;
  await fs.writeFile(filename, ciphertext);
  await assert.rejects(withJournal(id, journalKey, journal => journal.read()), /记录损坏/);
});
