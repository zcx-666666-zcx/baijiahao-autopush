import { prepareArticle } from './prepare.mjs';
import { submitPreparedArticle } from './embedded-submit.mjs';

const HASH = /^[a-f0-9]{64}$/;
const same = (left, right) => left?.kind === 'baijiahao_id_sha256_v1' && left.kind === right?.kind &&
  HASH.test(left.value || '') && left.value === right.value;
const snapshot = article => JSON.stringify([article.id, article.title, article.body, article.asset_ids, article.updated_at]);

// This runs only in the trusted main process; the store owns durable locking.
export async function publishLocalArticle({ articleId, userId, store, browser, assertWorkspace, expectedIdentity,
  prepare = prepareArticle, submit = submitPreparedArticle }) {
  if (!articleId || !userId || !store || !browser || typeof assertWorkspace !== 'function' ||
      !same(expectedIdentity, expectedIdentity)) throw new Error('发布条件不满足');
  const context = { userId, accountId: 'local' };
  const assertAccount = async () => {
    await assertWorkspace();
    const account = browser.getActiveAccount();
    if (!account || account.userId !== userId || account.accountId !== 'local') throw new Error('百家号账号已变化');
  };
  await assertAccount();
  const started = await store.beginPublication(articleId, expectedIdentity);
  const { article, assets } = started;
  const initial = snapshot(article);
  let files;
  let identity;
  try {
    if (!Array.isArray(article.asset_ids) || article.asset_ids.length !== 4 || new Set(article.asset_ids).size !== 4) {
      throw new Error('文章需要四张不同的图片');
    }
    if (!Array.isArray(assets) || assets.length !== 4 || assets.some((asset, index) => asset.id !== article.asset_ids[index])) {
      throw new Error('文章图片不可用');
    }
    files = assets.map(asset => asset?.path);
    if (files.some(file => typeof file !== 'string' || !file)) throw new Error('文章图片不可用');
    identity = await browser.readIdentity(context);
    if (!same(identity, expectedIdentity)) throw new Error('百家号账号已变化，请重新核对');
    await assertAccount();
  } catch (error) {
    await store.abortPreparation(articleId);
    throw error;
  }
  const outcome = await browser.withAutomaticAccountSpace(context, async ({ sdk, task, readCurrentIdentity, sealForSubmit }) => {
    const assertContext = async () => {
      await assertAccount();
      const current = await store.getArticle(articleId);
      if (!current || snapshot(current) !== initial) throw new Error('文章已变化，请重新核对');
      if (!same(await readCurrentIdentity(), identity)) throw new Error('百家号账号已变化');
      await assertAccount();
    };
    await prepare({ sdk, task, article, imageFiles: files, assertContext });
    await assertContext();
    return submit({ page: task.page('p1'), article, assertContext,
      beforeSubmit: () => store.markSubmitting(articleId), sealForSubmit });
  }, { allowedFiles: files });
  if (!outcome?.cleanupConfirmed || !outcome.result || !['confirmed', 'unknown'].includes(outcome.result.state)) {
    throw new Error('发布结果或浏览器关闭状态未确认，请勿重复发布');
  }
  await store.finishPublication(articleId, { status: outcome.result.state,
    evidence: outcome.result.state === 'confirmed' ? { url: outcome.result.url, evidence: outcome.result.evidence } : {} });
  return outcome.result;
}
