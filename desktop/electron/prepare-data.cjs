'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const MAX_IMAGE = 10 * 1024 * 1024;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const HASH = /^[a-f0-9]{64}$/;

function createPreparation({ base, access, account }) {
  async function request(endpoint, userId) {
    const auth = await access();
    if (auth.userId !== userId) throw new Error('工作台账号已变化，请重试');
    const response = await fetch(new URL(`api/${endpoint}`, base), {
      headers: { Authorization: `Bearer ${auth.token}` }, redirect: 'error', signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error('无法读取工作台内容，请检查网络');
    return response;
  }

  async function json(endpoint, userId) {
    return (await request(endpoint, userId)).json();
  }

  function validArticle(article) {
    return article && ID.test(article.id || '') && article.approved === true &&
      typeof article.title === 'string' && !!article.title.trim() && typeof article.body === 'string' &&
      article.body.split(/\n\s*\n/).filter(value => value.trim()).length === 4 &&
      Array.isArray(article.asset_ids) && article.asset_ids.length === 4 && article.asset_ids.every(id => ID.test(id));
  }

  function articleSnapshot(article) {
    return JSON.stringify([article.id, article.title, article.body, article.facts, article.asset_ids, article.updated_at]);
  }

  async function available(context) {
    const articles = await json('articles', context.userId);
    if (!Array.isArray(articles)) throw new Error('无法读取文章');
    return articles.filter(validArticle);
  }

  async function confirmedIdentity(context) {
    const accounts = await json('accounts', context.userId);
    if (!Array.isArray(accounts)) throw new Error('无法读取账号');
    const match = accounts.find(item => item.id === context.accountId);
    if (!match || match.device_id !== context.deviceId || match.busy || match.identity_verified !== true ||
        match.identity?.kind !== 'baijiahao_id_sha256_v1' || !HASH.test(match.identity?.value || '')) {
      throw new Error('请先在工作台核对并确认百家号');
    }
    return { kind: match.identity.kind, value: match.identity.value };
  }

  async function verify(context, article, identity) {
    const fresh = await account();
    if (fresh.userId !== context.userId || fresh.accountId !== context.accountId || fresh.deviceId !== context.deviceId) {
      throw new Error('账号连接已变化，请重新准备');
    }
    const [confirmed, articles] = await Promise.all([confirmedIdentity(context), available(context)]);
    if (confirmed.kind !== identity.kind || confirmed.value !== identity.value) throw new Error('百家号信息已变化，请重新核对');
    const latest = articles.find(item => item.id === article.id);
    if (!latest || articleSnapshot(latest) !== articleSnapshot(article)) throw new Error('文章已修改或取消核对，请重新准备');
  }

  async function download(context, article, assertContext) {
    const assets = await json('assets', context.userId);
    if (!Array.isArray(assets)) throw new Error('无法读取图片');
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'baijiahao-prepare-'));
    try {
      await fs.chmod(folder, 0o700);
      const files = [];
      for (const [index, id] of article.asset_ids.entries()) {
        await assertContext();
        const asset = assets.find(item => item.id === id);
        if (!asset || !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > MAX_IMAGE) throw new Error('文章图片不可用');
        const response = await request(`assets/${encodeURIComponent(id)}/content`, context.userId);
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > MAX_IMAGE) throw new Error('文章图片过大');
          chunks.push(Buffer.from(chunk));
        }
        const data = Buffer.concat(chunks);
        const suffix = data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? '.png' :
          data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) ? '.jpg' :
          data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP' ? '.webp' : '';
        if (!suffix || size !== asset.size) throw new Error('文章图片无效');
        const file = path.join(folder, `image-${index + 1}${suffix}`);
        await fs.writeFile(file, data, { flag: 'wx', mode: 0o600 });
        files.push(file);
      }
      await assertContext();
      return { folder, files };
    } catch (error) {
      await fs.rm(folder, { recursive: true, force: true });
      throw error;
    }
  }

  return { available, confirmedIdentity, verify, download };
}

module.exports = { createPreparation };
