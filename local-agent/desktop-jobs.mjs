import { randomBytes } from 'node:crypto';
import { withDesktopJobCredentials } from './desktop-client.mjs';
import { withJournal } from './desktop-journal.mjs';
import { removeTemporaryAssets } from './temporary-job-assets.mjs';

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const REQUEST = /^[A-Za-z0-9_-]{43}$/;
const HISTORY_LIMIT = 1000;
const randomId = () => randomBytes(32).toString('base64url');
const IDENTITY = /^[a-f0-9]{64}$/;

function validEvidence(details) {
  if (!details || details.clicked !== true || details.publish_confirmed !== true || typeof details.url !== 'string' ||
      /[\x00-\x1f\\%]/.test(details.url)) return false;
  try {
    const rawPath = /^https:\/\/baijiahao\.baidu\.com(?::443)?(\/[^?#]*)(?:[?#]|$)/.exec(details.url)?.[1];
    const url = new URL(details.url);
    if (!rawPath || rawPath.split('/').some(part => part === '.' || part === '..') ||
        url.protocol !== 'https:' || url.hostname !== 'baijiahao.baidu.com' || url.username || url.password ||
        (url.port && url.port !== '443')) return false;
    return details.evidence === 'success_url' ?
      url.pathname === '/builder/rc/clue' || url.pathname.startsWith('/builder/rc/clue/') :
      details.evidence === 'success_text' && url.pathname === '/builder/rc/edit';
  } catch { return false; }
}

function validate(record, userId) {
  if (!record || record.version !== 1 || record.userId !== userId || !REQUEST.test(record.requestId || '') ||
      !REQUEST.test(record.closeChallenge || '') || !['claiming', 'empty', 'pending', 'assigned', 'terminal', 'closed'].includes(record.phase) ||
      (record.jobId != null && !ID.test(record.jobId))) throw new Error('本机任务记录异常，请人工核查');
  if (record.event && (!REQUEST.test(record.event.event_id || '') ||
      !['failed', 'needs_login', 'confirmed', 'unknown'].includes(record.event.state) || typeof record.event.error !== 'string' ||
      !record.event.details || typeof record.event.details !== 'object' || Array.isArray(record.event.details))) {
    throw new Error('本机任务记录异常，请人工核查');
  }
  if (record.history !== undefined && (!Array.isArray(record.history) || record.history.length > HISTORY_LIMIT ||
      record.history.some(item => !item || !REQUEST.test(item.requestId || '') || !ID.test(item.jobId || '') ||
        !REQUEST.test(item.eventId || '') || !['failed', 'needs_login', 'confirmed'].includes(item.state)))) {
    throw new Error('本机任务历史记录异常，请人工核查');
  }
  if (record.submitEvent && (!REQUEST.test(record.submitEvent.event_id || '') || record.submitEvent.state !== 'submitting' ||
      record.submitEvent.error !== '' || record.submitEvent.details?.observed_identity?.kind !== 'baijiahao_id_sha256_v1' ||
      !IDENTITY.test(record.submitEvent.details?.observed_identity?.value || ''))) {
    throw new Error('本机任务记录异常，请人工核查');
  }
  return record;
}

async function use(input, callback) {
  return withDesktopJobCredentials(input, ({ journalId, key, post, downloadAssets }) =>
    withJournal(journalId, key, async journal => callback({ journal, post, downloadAssets, userId: input.userId })));
}

function summary(record) {
  return { phase: record.phase, jobId: record.jobId || null, serverState: record.serverState || null,
    recoveryOnly: true, executionAllowed: false, closureAllowed: false };
}

async function claimExisting({ journal, post, userId }, record, includeFresh = false) {
  const result = await post('/api/desktop/jobs/claim', {
    request_id: record.requestId, close_challenge: record.closeChallenge,
  });
  if (result?.status === 'pending' && result.recovery_only === true) {
    record.phase = 'pending';
  } else if (result?.job === null && typeof result.recovery_only === 'boolean') {
    record.phase = 'empty';
    record.abandonPending = false;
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
  const freshJob = includeFresh && result?.recovery_only === false && record.phase === 'assigned' &&
    record.serverState === 'preparing' ? result.job : null;
  return includeFresh ? { ...summary(record), freshJob } : summary(record);
}

async function claimNew(scope, includeFresh = false) {
  const previous = await scope.journal.read();
  let history = [];
  if (previous) {
    validate(previous, scope.userId);
    history = [...(previous.history || [])];
    if (previous.phase === 'closed') {
      if (previous.closePending !== false || previous.eventAcknowledged !== true || !previous.jobId ||
          !previous.event || previous.event.state !== previous.serverState ||
          !['failed', 'needs_login', 'confirmed'].includes(previous.serverState)) {
        throw new Error('关闭回执尚未确认，请人工核查');
      }
      if (history.length >= HISTORY_LIMIT) throw new Error('本机任务历史记录已满，请人工处理');
      history.push({ requestId: previous.requestId, jobId: previous.jobId,
        eventId: previous.event.event_id, state: previous.serverState });
    } else if (previous.phase !== 'empty' || previous.jobId || previous.event || previous.abandonPending === true) {
      throw new Error('已有未结束的本机任务记录，请先核查');
    }
  }
  const record = { version: 1, userId: scope.userId, requestId: randomId(), closeChallenge: randomId(),
    phase: 'claiming', jobId: null, history };
  await scope.journal.write(record);
  return claimExisting(scope, record, includeFresh);
}

// Explicit main-process invocation only. This module never starts a poller or browser.
export async function claimOnce(input) {
  return use(input, scope => claimNew(scope));
}

// The caller is a trusted main-process coordinator; this scope does not perform
// browser operations or expose a publication action.
export async function withPreparationScope(input, callback) {
  if (typeof callback !== 'function') throw new Error('本机任务接口不可用');
  return use(input, async scope => {
    let active = true;
    let claimed = false;
    let freshJob = null;
    let downloaded = false;
    let downloadedAssets;
    let operationFailure;
    let submissionInvoked = false;
    const pending = new Set();
    function execute(operation) {
      if (!active) return Promise.reject(new Error('本机任务操作已结束'));
      const promise = Promise.resolve().then(operation);
      pending.add(promise);
      promise.then(() => pending.delete(promise), error => {
        operationFailure ||= error;
        pending.delete(promise);
      });
      return promise;
    }
    try {
      const result = await callback(Object.freeze({
        claim() {
          if (!active) return Promise.reject(new Error('本机任务操作已结束'));
          if (claimed) return Promise.reject(new Error('本轮只能领取一次'));
          claimed = true;
          return execute(async () => {
            const response = await claimNew(scope, true);
            freshJob = response.freshJob;
            return response;
          });
        },
        downloadAssets(job) {
          if (!active) return Promise.reject(new Error('本机任务操作已结束'));
          if (!freshJob || job !== freshJob || downloaded || typeof scope.downloadAssets !== 'function') {
            return Promise.reject(new Error('任务素材不可用'));
          }
          downloaded = true;
          return execute(async () => {
            downloadedAssets = await scope.downloadAssets(job);
            return downloadedAssets;
          });
        },
        submitOnce(job, identity, dispatchAndObserve) {
          if (!active) return Promise.reject(new Error('本机任务操作已结束'));
          if (submissionInvoked || !freshJob || job !== freshJob || typeof dispatchAndObserve !== 'function' ||
              !identity || identity.kind !== 'baijiahao_id_sha256_v1' || !IDENTITY.test(identity.value || '') ||
              identity.kind !== job.expected_identity?.kind || identity.value !== job.expected_identity?.value) {
            return Promise.reject(new Error('提交条件不满足，请人工核查'));
          }
          submissionInvoked = true;
          return execute(async () => {
            const record = validate(await scope.journal.read(), scope.userId);
            if (record.phase !== 'assigned' || record.serverState !== 'preparing' || record.jobId !== job.id ||
                record.submitEvent || record.event) throw new Error('任务状态不允许提交，请人工核查');
            record.submitEvent = { event_id: randomId(), state: 'submitting', error: '',
              details: { observed_identity: { kind: identity.kind, value: identity.value } } };
            await scope.journal.write(record);
            const acknowledgement = await scope.post(`/api/desktop/jobs/${encodeURIComponent(job.id)}/state`, record.submitEvent);
            if (acknowledgement?.ok !== true || acknowledgement.state !== 'submitting' ||
                acknowledgement.recovery_only !== false) throw new Error('提交登记未确认，请人工核查');
            record.serverState = 'submitting';
            record.submissionDispatchStarted = true;
            await scope.journal.write(record);
            let details;
            try { details = await dispatchAndObserve(); } catch { details = null; }
            const confirmed = validEvidence(details);
            record.event = { event_id: randomId(), state: confirmed ? 'confirmed' : 'unknown',
              error: confirmed ? '' : '发布结果未确认，请勿重复提交',
              details: confirmed ? { clicked: true, publish_confirmed: true, url: details.url, evidence: details.evidence } : {} };
            await scope.journal.write(record);
            return sendEvent(scope, record);
          });
        },
      }));
      if (pending.size) throw new Error('本机任务操作尚未结束');
      if (operationFailure) throw operationFailure;
      return result;
    } finally {
      active = false;
      await Promise.allSettled([...pending]);
      if (downloadedAssets) await removeTemporaryAssets(downloadedAssets);
    }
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

// No submitting or publication confirmation is exposed by this dormant foundation.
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

// A restarted or interrupted submit is always recovery-only: never click again.
export async function recoverSubmission(input) {
  return use(input, async scope => {
    const record = validate(await scope.journal.read(), scope.userId);
    if (!record.submitEvent || !record.jobId || record.phase === 'closed') throw new Error('没有可恢复的提交记录');
    if (record.event) {
      if (record.eventAcknowledged) return summary(record);
      return sendEvent(scope, record);
    }
    const acknowledgement = await scope.post(`/api/desktop/jobs/${encodeURIComponent(record.jobId)}/state`, record.submitEvent);
    if (acknowledgement?.ok !== true || acknowledgement.state !== 'submitting' ||
        typeof acknowledgement.recovery_only !== 'boolean') throw new Error('提交登记未确认，请人工核查');
    record.serverState = 'submitting';
    record.event = { event_id: randomId(), state: 'unknown', error: '发布结果未确认，请勿重复提交', details: {} };
    await scope.journal.write(record);
    return sendEvent(scope, record);
  });
}

export async function abandonPendingClaim(input) {
  return use(input, async scope => {
    const record = validate(await scope.journal.read(), scope.userId);
    if (!['claiming', 'pending'].includes(record.phase) || record.jobId || record.event) {
      throw new Error('当前领取请求不能放弃，请人工核查');
    }
    record.abandonPending = true;
    await scope.journal.write(record);
    const result = await scope.post('/api/desktop/jobs/claim/abandon', {
      request_id: record.requestId, close_challenge: record.closeChallenge,
    });
    if (result?.job !== null || result.abandoned !== true || result.recovery_only !== true) {
      throw new Error('领取请求结果未确认，请人工核查');
    }
    record.phase = 'empty';
    record.abandonPending = false;
    await scope.journal.write(record);
    return summary(record);
  });
}

// Trusted Electron main-process only: pass its actual automatic-space result,
// never a value from a renderer or a remote page.
export async function reportBrowserClosed(input, cleanup) {
  return use(input, async scope => {
    const record = validate(await scope.journal.read(), scope.userId);
    if (record.phase !== 'terminal' || !record.jobId || !record.eventAcknowledged ||
        !record.event || record.event.state !== record.serverState ||
        !['failed', 'needs_login', 'confirmed'].includes(record.serverState) ||
        !cleanup || cleanup.jobId !== record.jobId ||
        cleanup.automaticResult?.cleanupConfirmed !== true ||
        cleanup.automaticResult?.submissionAttempted !== (record.serverState === 'confirmed')) {
      throw new Error('任务结果或浏览器关闭状态未确认，请人工核查');
    }
    record.closePending = true;
    await scope.journal.write(record);
    const result = await scope.post(`/api/desktop/jobs/${encodeURIComponent(record.jobId)}/closed`, {
      challenge: record.closeChallenge, browser_closed: true,
    });
    if (result?.ok !== true || result.released !== true) throw new Error('关闭回执未确认，请人工核查');
    record.closePending = false;
    record.phase = 'closed';
    await scope.journal.write(record);
    return summary(record);
  });
}
