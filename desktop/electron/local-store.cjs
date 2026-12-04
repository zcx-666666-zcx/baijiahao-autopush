'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const ROLES = new Set(['scene', 'contact', 'poster', 'other']);
const queues = new Map();
const fields = ['name','start_time','end_time','venue','address','city','organizer','scale','scope','highlights','edition','host','co_organizer','audience','exhibitors','zones','events','admission'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = (status, message) => Object.assign(new Error(message), { status });
const now = () => new Date().toISOString();
const copy = value => structuredClone(value);
const imageType = bytes => bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'image/png' :
  bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) ? 'image/jpeg' :
  bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : null;

function createLocalStore({ directory, userId }) {
  if (typeof directory !== 'string' || !ID.test(userId || '')) throw new Error('本地账号无效');
  const root = path.join(directory, 'local-content', sha(Buffer.from(userId)));
  const file = path.join(root, 'content.json');
  const images = path.join(root, 'images');
  async function load() {
    try {
      const data = JSON.parse(await fs.readFile(file, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.articles) || !Array.isArray(data.assets) || !Array.isArray(data.exhibitions) || !Array.isArray(data.publications)) throw new Error('bad local data');
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, articles: [], assets: [], exhibitions: [], publications: [] };
      throw new Error('本地资料无法读取，请检查文件或恢复备份');
    }
  }
  async function save(data) {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const temp = path.join(root, `content-${randomUUID()}.tmp`);
    try { await fs.writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 }); await fs.rename(temp, file); }
    catch (error) { await fs.rm(temp, { force: true }).catch(() => {}); throw error; }
  }
  const run = operation => {
    const previous = queues.get(root) || Promise.resolve();
    const result = previous.then(operation, operation);
    const tail = result.catch(() => {});
    queues.set(root, tail);
    void tail.then(() => { if (queues.get(root) === tail) queues.delete(root); });
    return result;
  };
  const read = fn => run(async () => copy(await fn(await load())));
  const change = fn => run(async () => { const data = await load(); const result = await fn(data); await save(data); return copy(result); });
  const get = (list, id, label) => { const item = list.find(x => x.id === id); if (!item) throw fail(404, `${label}不存在`); return item; };
  const locked = (data, id) => data.publications.some(p => p.article_id === id && ['preparing', 'unknown', 'confirmed'].includes(p.status));
  function refs(data, value) {
    if (!Array.isArray(value) || value.length > 50 || new Set(value.map(x => x?.asset_id)).size !== value.length ||
      value.some(x => !x || !ROLES.has(x.role) || !data.assets.some(a => a.id === x.asset_id))) throw fail(400, '图片选择无效');
    return copy(value);
  }
  function articleFields(data, input, old = {}) {
    const obj = { title: input.title ?? old.title ?? '', body: input.body ?? old.body ?? '', facts: input.facts ?? old.facts ?? '',
      asset_ids: input.asset_ids ?? old.asset_ids ?? [], exhibition_id: Object.hasOwn(input, 'exhibition_id') ? input.exhibition_id : old.exhibition_id ?? null };
    if (typeof obj.title !== 'string' || obj.title.length > 200 || typeof obj.body !== 'string' || obj.body.length > 100000 ||
      typeof obj.facts !== 'string' || obj.facts.length > 30000 || !Array.isArray(obj.asset_ids) || obj.asset_ids.length > 50 ||
      new Set(obj.asset_ids).size !== obj.asset_ids.length || obj.asset_ids.some(id => !data.assets.some(a => a.id === id)) ||
      (obj.exhibition_id !== null && !data.exhibitions.some(e => e.id === obj.exhibition_id))) throw fail(400, '文章内容或图片无效');
    return obj;
  }
  async function writeImage(asset, bytes) {
    if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes || []);
    const type = imageType(bytes);
    if (!type || bytes.length > 10 * 1024 * 1024) throw fail(400, '仅支持 10 MB 以内的 PNG、JPEG 或 WebP 图片');
    const hash = sha(bytes);
    if (asset.sha256 && asset.sha256 !== hash || asset.size != null && asset.size !== bytes.length || asset.content_type && asset.content_type !== type) throw fail(400, '图片校验失败');
    await fs.mkdir(images, { recursive: true, mode: 0o700 });
    const suffix = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' }[type];
    const target = path.join(images, hash + suffix);
    try { await fs.writeFile(target, bytes, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; if (sha(await fs.readFile(target)) !== hash) throw new Error('本地图片文件损坏'); }
    return { id: asset.id || randomUUID(), filename: path.basename(String(asset.filename || 'image')).slice(0, 255), content_type: type,
      size: bytes.length, sha256: hash, created_at: asset.created_at || now() };
  }
  const imagePath = asset => path.join(images, asset.sha256 + ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' }[asset.content_type] || ''));
  async function resolvedImage(asset) {
    let target = imagePath(asset);
    try { await fs.access(target); }
    catch { target = path.join(images, asset.sha256); await fs.access(target); }
    const bytes = await fs.readFile(target);
    if (bytes.length !== asset.size || sha(bytes) !== asset.sha256 || imageType(bytes) !== asset.content_type) throw fail(409, '本地图片损坏，请重新添加');
    if (target !== imagePath(asset)) { await fs.copyFile(target, imagePath(asset)); target = imagePath(asset); }
    return { ...asset, path: target };
  }
  const store = {
    listArticles: () => read(d => [...d.articles].sort((a,b) => b.updated_at.localeCompare(a.updated_at))),
    getArticle: id => read(d => get(d.articles, id, '文章')),
    listAssets: () => read(d => [...d.assets].sort((a,b) => b.created_at.localeCompare(a.created_at))),
    getAsset: id => read(async d => resolvedImage(get(d.assets, id, '图片'))),
    addAsset: input => change(async d => { const asset = await writeImage(input, input.bytes); d.assets.push(asset); return asset; }),
    listExhibitions: () => read(d => [...d.exhibitions].sort((a,b) => b.created_at.localeCompare(a.created_at))),
    getExhibition: id => read(d => get(d.exhibitions, id, '展会')),
    createExhibition: input => change(d => {
      if (typeof input.name !== 'string' || !input.name.trim()) throw fail(400, '展会名称不能为空');
      const stamp = now(); const item = Object.fromEntries(fields.map(key => [key, typeof input[key] === 'string' ? input[key] : '']));
      Object.assign(item, { id: randomUUID(), asset_refs: refs(d, input.asset_refs || []), visible: input.visible !== false, revision: 1, source: null, created_at: stamp, updated_at: stamp });
      d.exhibitions.push(item); return item;
    }),
    updateExhibition: (id, input) => change(d => {
      const item = get(d.exhibitions, id, '展会');
      if (input.revision !== item.revision) throw fail(409, '展会已被修改，请刷新后重试');
      for (const key of fields) if (Object.hasOwn(input, key)) { if (typeof input[key] !== 'string' || key === 'name' && !input[key].trim()) throw fail(400, '展会信息无效'); item[key] = input[key]; }
      if (Object.hasOwn(input, 'asset_refs')) item.asset_refs = refs(d, input.asset_refs);
      if (Object.hasOwn(input, 'visible')) { if (typeof input.visible !== 'boolean') throw fail(400, '展会信息无效'); item.visible = input.visible; }
      item.revision++; item.updated_at = now(); return item;
    }),
    createArticle: input => change(d => { const stamp = now(); const item = { id: randomUUID(), ...articleFields(d, input), status: 'draft', approved: false, created_at: stamp, updated_at: stamp }; d.articles.push(item); return item; }),
    updateArticle: (id, input) => change(d => { const item = get(d.articles, id, '文章'); if (locked(d, id)) throw fail(409, '文章发布状态待处理，无法修改'); Object.assign(item, articleFields(d, input, item), { approved: false, updated_at: now() }); return item; }),
    approveArticle: id => change(d => { const item = get(d.articles, id, '文章'); if (locked(d, id)) throw fail(409, '文章发布状态待处理，无法修改'); if (!item.title.trim() || !item.body.trim() || !item.facts.trim()) throw fail(400, '核对前请填写标题、正文和参考资料'); item.approved = true; return item; }),
    deleteArticle: id => change(d => { get(d.articles, id, '文章'); if (d.publications.some(p => p.article_id === id)) throw fail(409, '文章已有发布记录，不能删除'); d.articles = d.articles.filter(item => item.id !== id); return { ok: true }; }),
    listPublications: () => read(d => d.publications),
    recordPublication: (articleId, result) => change(d => { get(d.articles, articleId, '文章'); const entry = { ...copy(result), article_id: articleId, id: result.id || randomUUID(), created_at: result.created_at || now() }; d.publications.push(entry); return entry; }),
    beginPublication: (articleId, identity) => change(async d => {
      const article = get(d.articles, articleId, '文章');
      if (!identity || identity.kind !== 'baijiahao_id_sha256_v1' || !/^[a-f0-9]{64}$/.test(identity.value || '')) throw fail(400, '无法确认百家号账号');
      if (d.publications.some(p => p.article_id === articleId && ['preparing', 'unknown'].includes(p.status))) throw fail(409, '文章已有发布记录，请先核查');
      if (!article.approved || !article.title.trim() || !article.facts.trim() || article.body.split(/\n\s*\n/).filter(s => s.trim()).length !== 4 || article.asset_ids.length !== 4 || new Set(article.asset_ids).size !== 4) throw fail(400, '请先核对四段正文和四张图片');
      const assets = []; for (const id of article.asset_ids) assets.push(await resolvedImage(get(d.assets, id, '图片')));
      const contentHash = sha(Buffer.from(JSON.stringify([article.title, article.body, assets.map(a => a.sha256)])));
      if (d.publications.some(p => p.identity?.kind === identity.kind && p.identity?.value === identity.value && p.content_hash === contentHash && ['preparing', 'unknown', 'confirmed'].includes(p.status))) throw fail(409, '该账号已发布或正在处理相同内容，请先核查');
      const entry = { id: randomUUID(), article_id: articleId, status: 'preparing', identity: { kind: identity.kind, value: identity.value }, content_hash: contentHash, created_at: now(), updated_at: now() };
      d.publications.push(entry); return { publication: entry, article: copy(article), assets };
    }),
    markSubmitting: articleId => change(d => { const entry = d.publications.find(p => p.article_id === articleId && p.status === 'preparing'); if (!entry) throw fail(409, '发布状态已变化'); entry.status = 'unknown'; entry.updated_at = now(); return entry; }),
    finishPublication: (articleId, result) => change(d => { const entry = d.publications.find(p => p.article_id === articleId && p.status === 'unknown'); if (!entry || !['confirmed', 'unknown'].includes(result?.status)) throw fail(409, '发布状态已变化'); entry.status = result.status; entry.evidence = copy(result.evidence || {}); entry.updated_at = now(); return entry; }),
    abortPreparation: articleId => change(d => { const entry = d.publications.find(p => p.article_id === articleId && p.status === 'preparing'); if (!entry) throw fail(409, '发布状态已变化'); entry.status = 'failed'; entry.updated_at = now(); return entry; }),
    hasCompletedCloudMigration: () => read(d => d.cloudMigrationComplete === true),
    importSnapshot: snapshot => change(async d => {
      if (!snapshot || !['articles','assets','exhibitions'].every(k => Array.isArray(snapshot[k]))) throw fail(400, '迁移资料无效');
      const counts = { articles: 0, assets: 0, exhibitions: 0, skipped: 0 };
      if (d.cloudMigrationComplete === true) return { ...counts, alreadyComplete: true };
      for (const a of snapshot.assets) { if (!ID.test(a.id || '')) throw fail(400, '图片标识无效'); if (d.assets.some(x => x.id === a.id)) { counts.skipped++; continue; } const bytes = a.stagedPath ? await fs.readFile(a.stagedPath) : a.bytes; d.assets.push(await writeImage(a, bytes)); counts.assets++; }
      for (const e of snapshot.exhibitions) { if (!ID.test(e.id || '') || typeof e.name !== 'string') throw fail(400, '展会资料无效'); if (d.exhibitions.some(x => x.id === e.id)) { counts.skipped++; continue; } refs(d, e.asset_refs || []); d.exhibitions.push(copy(e)); counts.exhibitions++; }
      for (const a of snapshot.articles) { if (!ID.test(a.id || '')) throw fail(400, '文章标识无效'); if (d.articles.some(x => x.id === a.id)) { counts.skipped++; continue; } articleFields(d, a); d.articles.push(copy(a)); counts.articles++; }
      d.cloudMigrationComplete = true; return counts;
    }),
  };
  return store;
}
module.exports = { createLocalStore };
