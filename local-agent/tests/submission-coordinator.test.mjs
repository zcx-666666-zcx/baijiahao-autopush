import test, { before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const originalHome = process.env.HOME;
const key = Buffer.alloc(32, 42);
let home;
let post;
mock.module(new URL('../desktop-client.mjs', import.meta.url), {
  namedExports: { withDesktopJobCredentials: async (input, callback) => {
    await input.assertContext();
    return callback({ journalId: input.journalId, key, post });
  } },
});
const jobs = await import('../desktop-jobs.mjs');
const identity = { kind: 'baijiahao_id_sha256_v1', value: 'a'.repeat(64) };
const context = () => ({ userId: 'user-1', journalId: randomBytes(32).toString('hex'), assertContext: async () => {} });
const job = () => ({ id: 'job-1', account_id: 'account-1', user_id: 'user-1', status: 'preparing', expected_identity: identity });
const evidence = { clicked: true, publish_confirmed: true, evidence: 'success_url',
  url: 'https://baijiahao.baidu.com/builder/rc/clue' };

before(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), 'baijiahao-submission-')); process.env.HOME = home; });
after(async () => {
  if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  await fs.rm(home, { recursive: true, force: true });
});

test('a fresh intent dispatches once and a second submission is refused', async () => {
  const input = context();
  let calls = 0;
  post = async (endpoint, data) => endpoint.endsWith('/claim') ? { job: job(), recovery_only: false } :
    { ok: true, state: data.state, recovery_only: false };
  await assert.rejects(jobs.withPreparationScope(input, async scope => {
    const { freshJob } = await scope.claim();
    const result = await scope.submitOnce(freshJob, identity, async () => { calls++; return evidence; });
    assert.equal(result.serverState, 'confirmed');
    await scope.submitOnce(freshJob, identity, async () => { calls++; return evidence; });
  }), /提交条件/);
  assert.equal(calls, 1);
});

test('lost intent response never dispatches and recovery records unknown without dispatch', async () => {
  const input = context();
  let calls = 0;
  let intentAttempts = 0;
  let resultState;
  post = async (endpoint, data) => {
    if (endpoint.endsWith('/claim')) return { job: job(), recovery_only: false };
    if (data.state === 'submitting' && ++intentAttempts === 1) throw new Error('lost acknowledgement');
    resultState = data.state;
    return { ok: true, state: data.state, recovery_only: true };
  };
  await assert.rejects(jobs.withPreparationScope(input, async scope => {
    const { freshJob } = await scope.claim();
    await scope.submitOnce(freshJob, identity, async () => { calls++; return evidence; });
  }), /lost acknowledgement/);
  const result = await jobs.recoverSubmission(input);
  assert.equal(calls, 0);
  assert.equal(resultState, 'unknown');
  assert.equal(result.serverState, 'unknown');
});

test('unknown result remains locked and cannot be closed or submitted again', async () => {
  const input = context();
  let calls = 0;
  post = async (endpoint, data) => endpoint.endsWith('/claim') ? { job: job(), recovery_only: false } :
    { ok: true, state: data.state, recovery_only: false };
  const result = await jobs.withPreparationScope(input, async scope => {
    const { freshJob } = await scope.claim();
    return scope.submitOnce(freshJob, identity, async () => { calls++; throw new Error('unknown'); });
  });
  assert.equal(result.serverState, 'unknown');
  await assert.rejects(jobs.reportBrowserClosed(input, { jobId: 'job-1', automaticResult: {
    cleanupConfirmed: true, submissionAttempted: true,
  } }), /未确认/);
  await assert.rejects(jobs.withPreparationScope(input, scope => scope.claim()), /已有未结束/);
  assert.equal((await jobs.recoverSubmission(input)).serverState, 'unknown');
  assert.equal(calls, 1);
});

test('lost result receipt is replayed with the same event and never dispatches again', async () => {
  const input = context();
  let calls = 0;
  let resultEvent;
  post = async (endpoint, data) => {
    if (endpoint.endsWith('/claim')) return { job: job(), recovery_only: false };
    if (data.state === 'submitting') return { ok: true, state: data.state, recovery_only: false };
    if (data.state === 'confirmed' && !resultEvent) { resultEvent = data; throw new Error('lost result'); }
    if (data.state === 'confirmed') assert.deepEqual(data, resultEvent);
    return { ok: true, state: data.state, recovery_only: true };
  };
  await assert.rejects(jobs.withPreparationScope(input, async scope => {
    const { freshJob } = await scope.claim();
    await scope.submitOnce(freshJob, identity, async () => { calls++; return evidence; });
  }), /lost result/);
  assert.equal((await jobs.recoverSubmission(input)).serverState, 'confirmed');
  assert.equal(calls, 1);
});
