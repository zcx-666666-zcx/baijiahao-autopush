'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = workerData.directory;
const imageDirectory = path.join(root, 'images');
fs.mkdirSync(imageDirectory, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(path.join(root, 'studio.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS exhibitions (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, details TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS articles (
    id TEXT PRIMARY KEY, exhibition_id TEXT REFERENCES exhibitions(id),
    title TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'draft',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS images (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, digest TEXT NOT NULL,
    extension TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS article_images (
    article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
    image_id TEXT NOT NULL REFERENCES images(id), position INTEGER NOT NULL,
    PRIMARY KEY(article_id, position), UNIQUE(article_id, image_id)
  );
  CREATE INDEX IF NOT EXISTS article_exhibition ON articles(exhibition_id);
`);

const timestamp = () => new Date().toISOString();
const clean = row => row && { ...row };
const text = (value, max, required = false) => {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) throw new Error('请检查输入内容');
  return value.trim();
};
const transaction = action => {
  db.exec('BEGIN IMMEDIATE');
  try { const value = action(); db.exec('COMMIT'); return value; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
};
function exhibition(row) { return { ...row, details: JSON.parse(row.details) }; }
function article(row) {
  return { ...row, imageIds: db.prepare('SELECT image_id FROM article_images WHERE article_id=? ORDER BY position').all(row.id).map(item => item.image_id) };
}
function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return '.png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return '.jpg';
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return '.webp';
  throw new Error('请选择 PNG、JPEG 或 WebP 图片');
}
const operations = {
  listExhibitions() { return db.prepare('SELECT * FROM exhibitions ORDER BY updated_at DESC').all().map(exhibition); },
  saveExhibition(input) {
    const name = text(input.name, 200, true);
    const details = input.details && typeof input.details === 'object' && !Array.isArray(input.details) ? input.details : {};
    const serialized = JSON.stringify(details);
    if (serialized.length > 100000) throw new Error('展会资料过长');
    const id = input.id || randomUUID(), now = timestamp();
    if (input.id && !db.prepare('SELECT id FROM exhibitions WHERE id=?').get(id)) throw new Error('展会不存在');
    db.prepare(`INSERT INTO exhibitions VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,details=excluded.details,updated_at=excluded.updated_at`).run(id, name, serialized, now, now);
    return exhibition(db.prepare('SELECT * FROM exhibitions WHERE id=?').get(id));
  },
  listArticles() { return db.prepare('SELECT * FROM articles ORDER BY updated_at DESC').all().map(article); },
  saveArticle(input) {
    const title = text(input.title, 200, true), body = text(input.body, 100000);
    const exhibitionId = input.exhibitionId || null;
    const imageIds = input.imageIds || [];
    if (!Array.isArray(imageIds) || imageIds.length > 30 || new Set(imageIds).size !== imageIds.length) throw new Error('图片选择无效');
    const id = input.id || randomUUID(), now = timestamp();
    if (input.id && !db.prepare('SELECT id FROM articles WHERE id=?').get(id)) throw new Error('文章不存在');
    transaction(() => {
      db.prepare(`INSERT INTO articles(id,exhibition_id,title,body,created_at,updated_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET exhibition_id=excluded.exhibition_id,title=excluded.title,body=excluded.body,updated_at=excluded.updated_at`).run(id, exhibitionId, title, body, now, now);
      db.prepare('DELETE FROM article_images WHERE article_id=?').run(id);
      const insert = db.prepare('INSERT INTO article_images VALUES(?,?,?)');
      imageIds.forEach((imageId, position) => insert.run(id, imageId, position));
    });
    return article(db.prepare('SELECT * FROM articles WHERE id=?').get(id));
  },
  listImages() { return db.prepare('SELECT id,name,size,created_at FROM images ORDER BY created_at DESC').all().map(clean); },
  addImages(files) {
    if (!Array.isArray(files) || files.length > 30) throw new Error('图片数量过多');
    return files.map(file => {
      const stat = fs.statSync(file);
      if (!stat.isFile() || !stat.size || stat.size > 10 * 1024 * 1024) throw new Error('图片必须小于 10 MB');
      const bytes = fs.readFileSync(file), extension = imageType(bytes);
      const digest = createHash('sha256').update(bytes).digest('hex');
      const destination = path.join(imageDirectory, digest + extension);
      try { fs.writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const existing = db.prepare('SELECT id,name,size,created_at FROM images WHERE digest=? LIMIT 1').get(digest);
      if (existing) return clean(existing);
      const image = { id: randomUUID(), name: path.basename(file).slice(0, 255), size: bytes.length, created_at: timestamp() };
      db.prepare('INSERT INTO images VALUES(?,?,?,?,?,?)').run(image.id, image.name, digest, extension, image.size, image.created_at);
      return image;
    });
  },
  imageData(id) {
    const image = db.prepare('SELECT * FROM images WHERE id=?').get(id);
    if (!image) throw new Error('图片不存在');
    const bytes = fs.readFileSync(path.join(imageDirectory, image.digest + image.extension));
    if (bytes.length !== image.size || createHash('sha256').update(bytes).digest('hex') !== image.digest) throw new Error('图片文件损坏');
    return `data:image/${image.extension === '.jpg' ? 'jpeg' : image.extension.slice(1)};base64,${bytes.toString('base64')}`;
  }
};

parentPort.on('message', ({ id, action, payload }) => {
  try {
    if (!Object.hasOwn(operations, action)) throw new Error('操作不可用');
    parentPort.postMessage({ id, value: operations[action](payload) });
  } catch (error) { parentPort.postMessage({ id, error: error.message || '本地资料操作失败' }); }
});
