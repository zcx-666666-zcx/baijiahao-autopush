import { randomBytes } from 'node:crypto';
import { withDesktopJobCredentials } from './desktop-client.mjs';
import { withJournal } from './desktop-journal.mjs';

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const REQUEST = /^[A-Za-z0-9_-]{43}$/;
const randomId = () => randomBytes(32).toString('base64url');

function validate(record, userId) {
  if (!record || record.version !== 1 || record.userId !== userId || !REQUEST.test(record.requestId || '') ||
      !REQUEST.test(record.closeChallenge || '') || !['claiming', 'empty', 'pending', 'assigned', 'terminal'].includes(record.phase) ||
      (record.jobId != null && !ID.test(record.jobId))) throw new Error('本机任务记录异常，请人工核查');
  if (record.event && (!REQUEST.test(record.event.event_id || '') ||
      !['failed', 'needs_login'].includes(record.event.state) || typeof record.event.error !== 'string' ||
      !record.event.details || typeof record.event.details !== 'object' || Array.isArray(record.event.details))) {
    throw new Error('本机任务记录异常，请人工核查');
  }
  return record;
}

async function use(input, callback) {
  return withDesktopJobCredentials(input, ({ journalId, key, post }) =>
    withJournal(journalId, key, async journal => callback({ journal, post, userId: input.userId })));
}

function summary(record) {
  return { phase: record.phase, jobId: record.jobId || null, serverState: record.serverState || null,
    recoveryOnly: true, executionAllowed: false, closureAllowed: false };
}

async function claimExisting({ journal, post, userId }, record) {
  const result = await post('/api/desktop/jobs/claim', {
    request_id: record.requestId, close_challenge: record.closeChallenge,
  });
  if (result?.status === 'pending' && result.recovery_only === true) {
    record.phase = 'pending';
  } else if (result?.job === null && typeof result.recovery_only === 'boolean') {
    record.phase = 'empty';
  } else {
    const job = result?.job;
    if (!job || job.user_id !== userId || !ID.test(job.id || '') || !ID.test(job.account_id || '') ||
        !['preparing', 'submitting', 'confirmed', 'unknown', 'failed', 'needs_login'].includes(job.status) ||
        typeof result.recovery_only !== 'boolean' || (record.jobId && record.jobId !== job.id)) {
      throw new Error('领取结果异常，请人工核查');
    }
    record.jobId = job.id;
    record.serverState = job.status;
    record.phase = ['confirmed', 'unknown', 'failed', 'needs_login'].includes(job.status) ? 'terminal' : 'assigned';
  }
  await journal.write(record);
  return summary(record);
}

// Explicit main-process invocation only. This module never starts a poller or browser.
export async function claimOnce(input) {
  return use(input, async scope => {
    const previous = await scope.journal.read();
    if (previous && validate(previous, scope.userId).phase !== 'empty') {
      throw new Error('已有未结束的本机任务记录，请先核查');
    }
    const record = { version: 1, userId: scope.userId, requestId: randomId(), closeChallenge: randomId(),
      phase: 'claiming', jobId: null };
    await scope.journal.write(record);
    return claimExisting(scope, record);
  });
}

export async function recoverClaim(input) {
  return use(input, async scope => {
    const record = validate(await scope.journal.read(), scope.userId);
    if (!['claiming', 'pending'].includes(record.phase)) return summary(record);
    return claimExisting(scope, record);
  });
}

export async function inspectJournal(input) {
  return use(input, async scope => {
    const record = await scope.journal.read();
    return record ? summary(validate(record, scope.userId)) : null;
  });
}

// No submitting, confirmation or closure is exposed by this dormant foundation.
export async function reportPreparationFailure(input, reason) {
  if (!['failed', 'needs_login'].includes(reason)) throw new Error('任务状态无效');
  return use(input, async scope => {
    const record = validate(await scope.journal.read(), scope.userId);
    if (record.phase !== 'assigned' || record.serverState !== 'preparing' || record.event) {
      throw new Error('任务状态不允许上报，请人工核查');
    }
    record.event = { event_id: randomId(), state: reason,
      error: reason === 'needs_login' ? '百家号登录失效，请重新登录' : '本机准备失败，请人工核查', details: {} };
    await scope.journal.write(record);
    return sendEvent(scope, record);
  });
}

async function sendEvent({ journal, post }, record) {
  const result = await post(`/api/desktop/jobs/${encodeURIComponent(record.jobId)}/state`, record.event);
  if (result?.ok !== true || result.state !== record.event.state || typeof result.recovery_only !== 'boolean') {
    throw new Error('任务状态回执异常，请人工核查');
  }
  record.phase = 'terminal';
  record.serverState = record.event.state;
  record.eventAcknowledged = true;
  await journal.write(record);
  return summary(record);
}

export async function recoverState(input) {
  return use(input, async scope => {
    const record = validate(await scope.journal.read(), scope.userId);
    if (!record.event || record.eventAcknowledged) throw new Error('没有可恢复的状态记录');
    return sendEvent(scope, record);
  });
}
