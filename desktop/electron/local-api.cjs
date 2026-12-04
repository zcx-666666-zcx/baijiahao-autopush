'use strict';

const fs = require('node:fs/promises');
const ID = '[A-Za-z0-9_-]{1,128}';
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

function isLocalContentPath(pathname) {
  return /^\/api\/(?:articles|assets|exhibitions|import|jobs)(?:\/|$)/.test(pathname);
}

async function handleLocalContentRequest(request, store) {
  const pathname = new URL(request.url).pathname;
  const method = request.method.toUpperCase();
  if (!isLocalContentPath(pathname)) return null;
  const match = pathname.match(new RegExp(`^/api/(articles|assets|exhibitions)/(${ID})(?:/(approve|content|exhibition))?$`));
  try {
    if (pathname === '/api/articles' && method === 'GET') return json(await store.listArticles());
    if (pathname === '/api/jobs' && method === 'GET') return json(await store.listPublications());
    if (pathname === '/api/articles' && method === 'POST') return json(await store.createArticle(await request.json()), 201);
    if (pathname === '/api/assets' && method === 'GET') return json(await store.listAssets());
    if (pathname === '/api/assets' && method === 'POST') {
      const body = await request.formData(); const file = body.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || file.size > 10 * 1024 * 1024) return json({ detail: '请选择 10 MB 以内的图片' }, 400);
      return json(await store.addAsset({ filename: file.name, bytes: Buffer.from(await file.arrayBuffer()) }), 201);
    }
    if (pathname === '/api/exhibitions' && method === 'GET') return json(await store.listExhibitions());
    if (pathname === '/api/exhibitions' && method === 'POST') return json(await store.createExhibition(await request.json()), 201);
    if (!match) return json({ detail: '本地接口不存在' }, 404);
    const [, kind, id, action] = match;
    if (kind === 'articles' && !action && method === 'PATCH') return json(await store.updateArticle(id, await request.json()));
    if (kind === 'articles' && !action && method === 'DELETE') return json(await store.deleteArticle(id));
    if (kind === 'articles' && action === 'approve' && method === 'POST') return json(await store.approveArticle(id));
    if (kind === 'articles' && action === 'exhibition' && method === 'GET') return json({ exhibition_id: (await store.getArticle(id)).exhibition_id });
    if (kind === 'exhibitions' && !action && method === 'GET') return json(await store.getExhibition(id));
    if (kind === 'exhibitions' && !action && method === 'PATCH') return json(await store.updateExhibition(id, await request.json()));
    if (kind === 'assets' && action === 'content' && method === 'GET') {
      const asset = await store.getAsset(id); const bytes = await fs.readFile(asset.path);
      return new Response(bytes, { headers: { 'Content-Type': asset.content_type, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
    }
    return json({ detail: '操作不受支持' }, 405);
  } catch (error) {
    return json({ detail: error.status ? error.message : '本地资料操作失败，请检查磁盘' }, error.status || 500);
  }
}
module.exports = { isLocalContentPath, handleLocalContentRequest };
