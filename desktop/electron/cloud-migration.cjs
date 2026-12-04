'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const HASH = /^[a-f0-9]{64}$/;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_IMAGE = 10 * 1024 * 1024;
const MAX_TOTAL = 1024 * 1024 * 1024;
const MAX_LIST = 16 * 1024 * 1024;

async function limitedBytes(response, limit) {
  if (!response.ok || !response.body) throw new Error('无法读取云端数据，请检查网络后重试');
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) throw new Error('云端数据超过迁移限制');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw new Error('云端数据超过迁移限制'); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, size);
}

async function migrateCloud({ base, token, userId, store, fetchImpl = fetch, assertCurrent = async () => {} }) {
  const root = new URL(base);
  if (root.href !== 'https://zhanhui.cloud/baijiahao/' || !ID.test(userId || '') ||
      typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(token) ||
      !store || typeof store.importSnapshot !== 'function' || typeof assertCurrent !== 'function') throw new Error('无法确认迁移账号');
  await assertCurrent();
  if (typeof store.hasCompletedCloudMigration === 'function' && await store.hasCompletedCloudMigration()) {
    return { exhibitions: 0, articles: 0, assets: 0, skipped: 0, alreadyComplete: true };
  }
  const get = route => fetchImpl(new URL(`api/${route}`, root), {
    headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(120000),
  });
  const json = async route => {
    const data = await limitedBytes(await get(route), MAX_LIST);
    try { return JSON.parse(data.toString('utf8')); }
    catch { throw new Error('云端数据格式不正确'); }
  };
  const me = await json('auth/me');
  if (me?.id !== userId) throw new Error('账号已变化，请重新登录后重试');
  const [exhibitions, articles, assets] = await Promise.all(['exhibitions', 'articles', 'assets'].map(json));
  for (const list of [exhibitions, articles, assets]) {
    if (!Array.isArray(list) || list.length > 10000 || list.some(item => !item || !ID.test(item.id || '')) ||
        new Set(list.map(item => item.id)).size !== list.length) throw new Error('云端数据格式不正确');
  }
  const imageIds = new Set(assets.map(item => item.id));
  if (articles.some(item => !Array.isArray(item.asset_ids) || item.asset_ids.some(id => !imageIds.has(id))) ||
      exhibitions.some(item => !Array.isArray(item.asset_refs) || item.asset_refs.some(ref => !imageIds.has(ref.asset_id)))) {
    throw new Error('云端图片关联不完整，请检查资料后重试');
  }
  const exhibitionIds = new Set(exhibitions.map(item => item.id));
  if (articles.some(item => item.exhibition_id && !exhibitionIds.has(item.exhibition_id))) throw new Error('云端展会关联不完整，请检查资料后重试');
  let total = 0;
  const downloaded = [];
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'baijiahao-migration-'));
  try {
  for (const item of assets) {
    if (!HASH.test(item.sha256 || '') || !IMAGE_TYPES.has(item.content_type) || !Number.isSafeInteger(item.size) || item.size < 1 || item.size > MAX_IMAGE) throw new Error('云端图片信息不正确');
    total += item.size;
    if (total > MAX_TOTAL) throw new Error('图片总量超过迁移限制');
    const response = await get(`assets/${encodeURIComponent(item.id)}/content`);
    if ((response.headers.get('content-type') || '').split(';')[0].trim() !== item.content_type) throw new Error('云端图片类型不匹配');
    const bytes = await limitedBytes(response, item.size);
    if (bytes.length !== item.size || createHash('sha256').update(bytes).digest('hex') !== item.sha256) throw new Error('图片校验失败，请重试');
    const stagedPath = path.join(staging, item.id);
    await fs.writeFile(stagedPath, bytes, { flag: 'wx', mode: 0o600 });
    downloaded.push({ ...item, stagedPath });
    await assertCurrent();
  }
  const current = await json('auth/me');
  if (current?.id !== userId) throw new Error('账号已变化，请重新登录后重试');
  await assertCurrent();
  return await store.importSnapshot({ exhibitions, articles, assets: downloaded });
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

module.exports = { migrateCloud };
