import path from 'node:path';
import { ownedTemporaryFolder, removeTemporaryAssets } from './temporary-job-assets.mjs';

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const HASH = /^[a-f0-9]{64}$/;

function sameIdentity(actual, expected) {
  return actual?.kind === 'baijiahao_id_sha256_v1' && actual.kind === expected?.kind &&
    HASH.test(actual.value || '') && actual.value === expected.value;
}

async function checkAssets(assets) {
  if (!assets || !Array.isArray(assets.files) || assets.files.length !== 4 ||
      new Set(assets.files).size !== 4 || assets.files.some(file => typeof file !== 'string' ||
        !path.isAbsolute(file) || path.dirname(file) !== assets.folder)) throw new Error('任务素材不可用');
}

// Internal coordinator for an explicitly selected operation. Dependencies are
// supplied by the trusted application process, never by the workspace page.
export function createPreparationRunner({ withScope, prepare }) {
  if (typeof withScope !== 'function' || typeof prepare !== 'function') throw new Error('本机准备不可用');
  return async function prepareOne(input, browser) {
    if (!input || !ID.test(input.userId || '') || typeof input.assertContext !== 'function' ||
        typeof input.assertArticle !== 'function' ||
        !browser || typeof browser.getActiveAccount !== 'function' || typeof browser.readIdentity !== 'function' ||
        typeof browser.withAccountSpace !== 'function') throw new Error('请先登录工作台和百家号');
    const context = { userId: input.userId, accountId: 'local' };
    const assertAccount = async () => {
      await input.assertContext();
      const active = browser.getActiveAccount();
      if (!active || active.userId !== context.userId || active.accountId !== context.accountId) {
        throw new Error('百家号连接已变化，请重新核对');
      }
    };
    await assertAccount();
    return withScope(input, async scope => {
      const claim = await scope.claim();
      if (!claim.freshJob) return { status: claim.phase === 'empty' ? 'no_work' : 'recovery_required' };
      const job = claim.freshJob;
      if (job.user_id !== input.userId || !ID.test(job.id || '')) throw new Error('任务与当前用户不匹配');
      await assertAccount();
      await input.assertArticle(job);
      if (!sameIdentity(await browser.readIdentity(context), job.expected_identity)) throw new Error('百家号身份不匹配');
      await assertAccount();
      const assets = await scope.downloadAssets(job);
      let safeToRemove = false;
      try {
        safeToRemove = Boolean(await ownedTemporaryFolder(assets?.folder));
        if (!safeToRemove) throw new Error('任务素材目录无效');
        await checkAssets(assets);
        await browser.withAccountSpace(context, async ({ sdk, task, readCurrentIdentity }) => {
          const assertContext = async () => {
            await assertAccount();
            await input.assertArticle(job);
            if (!sameIdentity(await readCurrentIdentity(), job.expected_identity)) throw new Error('百家号身份已变化');
            await assertAccount();
          };
          await assertContext();
          await prepare({ sdk, task, article: job, imageFiles: assets.files, assertContext });
          await assertContext();
        }, { allowedFiles: assets.files });
        return { status: 'prepared', jobId: job.id, published: false };
      } finally {
        if (safeToRemove) await removeTemporaryAssets(assets);
      }
    });
  };
}

// Fixed-step browser actions still require real-page verification and a strict
// pre-submit boundary. Keep the product entry disabled until then.
export async function runLocalPreparation() { throw new Error('文章准备暂未开放'); }
