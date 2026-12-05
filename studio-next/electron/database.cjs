'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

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
  CREATE TABLE IF NOT EXISTS article_provenance (
    article_id TEXT PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
    origin TEXT NOT NULL CHECK(origin='ai_generated')
  );
  CREATE TABLE IF NOT EXISTS exhibition_images (
    exhibition_id TEXT NOT NULL REFERENCES exhibitions(id) ON DELETE CASCADE,
    image_id TEXT NOT NULL REFERENCES images(id),
    role TEXT NOT NULL CHECK(role IN ('scene','contact','other')),
    position INTEGER NOT NULL,
    PRIMARY KEY(exhibition_id, image_id), UNIQUE(exhibition_id, position)
  );
  CREATE INDEX IF NOT EXISTS article_exhibition ON articles(exhibition_id);
  CREATE TABLE IF NOT EXISTS imports (
    kind TEXT NOT NULL, source TEXT NOT NULL, local_id TEXT NOT NULL,
    PRIMARY KEY(kind, source)
  );
  CREATE TABLE IF NOT EXISTS browser_visits (
    id TEXT PRIMARY KEY, url TEXT NOT NULL, title TEXT NOT NULL, visited_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS browser_visits_recent ON browser_visits(visited_at DESC);
  CREATE TABLE IF NOT EXISTS browser_bookmarks (
    id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE, title TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS publication_attempts (
    id TEXT PRIMARY KEY, article_id TEXT NOT NULL REFERENCES articles(id),
    account_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('preparing','submitting','unknown','confirmed','cancelled')),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, evidence TEXT
  );
  CREATE INDEX IF NOT EXISTS publication_article ON publication_attempts(article_id, state);
  CREATE TABLE IF NOT EXISTS publication_touches (
    attempt_id TEXT PRIMARY KEY REFERENCES publication_attempts(id), touched_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS publication_resolutions (
    attempt_id TEXT PRIMARY KEY REFERENCES publication_attempts(id),
    outcome TEXT NOT NULL CHECK(outcome='user_confirmed_not_published'),
    notes TEXT NOT NULL, resolved_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS publication_confirmations (
    attempt_id TEXT PRIMARY KEY REFERENCES publication_attempts(id),
    work_id TEXT NOT NULL,
    platform_status TEXT NOT NULL CHECK(platform_status IN ('submitted','review','published')),
    notes TEXT NOT NULL, confirmed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS publication_public_checks (
    attempt_id TEXT PRIMARY KEY REFERENCES publication_confirmations(attempt_id),
    verified_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS publication_archives (
    attempt_id TEXT PRIMARY KEY REFERENCES publication_public_checks(attempt_id),
    fingerprint TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
    archived_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS publication_archive_assets (
    digest TEXT PRIMARY KEY,
    extension TEXT NOT NULL,
    bytes BLOB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS publication_archive_images (
    attempt_id TEXT NOT NULL REFERENCES publication_archives(attempt_id),
    position INTEGER NOT NULL CHECK(position BETWEEN 1 AND 4),
    digest TEXT NOT NULL REFERENCES publication_archive_assets(digest),
    PRIMARY KEY(attempt_id, position)
  );
`);

const timestamp = () => new Date().toISOString();
const clean = row => row && { ...row };
const text = (value, max, required = false) => {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) throw new Error('请检查输入内容');
  return value.trim();
};
let inTransaction = false;
const transaction = action => {
  if (inTransaction) return action();
  db.exec('BEGIN IMMEDIATE');
  inTransaction = true;
  try { const value = action(); db.exec('COMMIT'); return value; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
  finally { inTransaction = false; }
};
function exhibition(row) {
  return { ...row, details: JSON.parse(row.details), imageRefs: db.prepare('SELECT image_id AS id,role FROM exhibition_images WHERE exhibition_id=? ORDER BY position').all(row.id).map(clean) };
}
function article(row) {
  const origin = db.prepare('SELECT origin FROM article_provenance WHERE article_id=?').get(row.id);
  return { ...row, aiGenerated: origin?.origin === 'ai_generated', imageIds: db.prepare('SELECT image_id FROM article_images WHERE article_id=? ORDER BY position').all(row.id).map(item => item.image_id) };
}
function checkedPublicationArticle(articleId, expectedFingerprint) {
  const row = db.prepare('SELECT * FROM articles WHERE id=?').get(articleId);
  if (!row) throw new Error('文章不存在');
  const item = article(row);
  const getDigest = db.prepare('SELECT digest FROM images WHERE id=?');
  const digests = item.imageIds.map(id => getDigest.get(id)?.digest);
  const fingerprint = createHash('sha256').update(JSON.stringify([item.title, item.body, digests])).digest('hex');
  if (fingerprint !== expectedFingerprint) throw new Error('本机文章与原发布记录不一致，请人工核对');
  return item;
}
function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return '.png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return '.jpg';
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return '.webp';
  throw new Error('请选择 PNG、JPEG 或 WebP 图片');
}
const operations = {
  recoverPublications() {
    return transaction(() => {
      const now = timestamp();
      const uncertain = db.prepare("UPDATE publication_attempts SET state='unknown',updated_at=? WHERE state='submitting' OR (state='preparing' AND EXISTS (SELECT 1 FROM publication_touches WHERE attempt_id=publication_attempts.id))").run(now).changes;
      const cancelled = db.prepare("UPDATE publication_attempts SET state='cancelled',updated_at=? WHERE state='preparing'").run(now).changes;
      return { uncertain, cancelled };
    });
  },
  recordVisit(input) {
    const url = new URL(input.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || input.url.length > 4096) throw new Error('网页地址无效');
    const title = typeof input.title === 'string' ? input.title.slice(0, 300) : '';
    db.prepare('INSERT INTO browser_visits VALUES(?,?,?,?)').run(randomUUID(), url.href, title, timestamp());
    db.prepare('DELETE FROM browser_visits WHERE id IN (SELECT id FROM browser_visits ORDER BY visited_at DESC LIMIT -1 OFFSET 10000)').run();
  },
  listVisits() { return db.prepare('SELECT * FROM browser_visits ORDER BY visited_at DESC LIMIT 200').all().map(clean); },
  deleteVisit(id) { db.prepare('DELETE FROM browser_visits WHERE id=?').run(id); },
  clearVisits() { db.prepare('DELETE FROM browser_visits').run(); },
  listBookmarks() { return db.prepare('SELECT * FROM browser_bookmarks ORDER BY created_at DESC').all().map(clean); },
  toggleBookmark(input) {
    const url = new URL(input.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || input.url.length > 4096) throw new Error('网页地址无效');
    const existing = db.prepare('SELECT id FROM browser_bookmarks WHERE url=?').get(url.href);
    if (existing) { db.prepare('DELETE FROM browser_bookmarks WHERE id=?').run(existing.id); return false; }
    db.prepare('INSERT INTO browser_bookmarks VALUES(?,?,?,?)').run(randomUUID(), url.href, typeof input.title === 'string' ? input.title.slice(0, 300) : '', timestamp());
    return true;
  },
  deleteBookmark(id) { db.prepare('DELETE FROM browser_bookmarks WHERE id=?').run(id); },
  listExhibitions() { return db.prepare('SELECT * FROM exhibitions ORDER BY updated_at DESC').all().map(exhibition); },
  saveExhibition(input) {
    const name = text(input.name, 200, true);
    const details = input.details && typeof input.details === 'object' && !Array.isArray(input.details) ? input.details : {};
    const serialized = JSON.stringify(details);
    if (serialized.length > 100000) throw new Error('展会资料过长');
    const id = input.id || randomUUID(), now = timestamp();
    if (input.id && !db.prepare('SELECT id FROM exhibitions WHERE id=?').get(id)) throw new Error('展会不存在');
    const refs = input.imageRefs;
    if (refs !== undefined && (!Array.isArray(refs) || refs.length > 100 || refs.some(ref => !ref || typeof ref.id !== 'string' || !['scene', 'contact', 'other'].includes(ref.role)) || new Set(refs.map(ref => ref.id)).size !== refs.length)) throw new Error('展会图片选择无效');
    transaction(() => {
      db.prepare(`INSERT INTO exhibitions VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,details=excluded.details,updated_at=excluded.updated_at`).run(id, name, serialized, now, now);
      if (refs !== undefined) {
        db.prepare('DELETE FROM exhibition_images WHERE exhibition_id=?').run(id);
        const insert = db.prepare('INSERT INTO exhibition_images VALUES(?,?,?,?)');
        refs.forEach((ref, position) => insert.run(id, ref.id, ref.role, position));
        db.prepare("INSERT INTO imports(kind,source,local_id) VALUES('exhibition_images',?,?) ON CONFLICT(kind,source) DO NOTHING").run(id, id);
      }
    });
    return exhibition(db.prepare('SELECT * FROM exhibitions WHERE id=?').get(id));
  },
  listArticles() {
    return db.prepare(`SELECT a.id,a.exhibition_id,a.title,a.state,a.created_at,a.updated_at,
      CASE
        WHEN EXISTS(SELECT 1 FROM publication_attempts p WHERE p.article_id=a.id AND p.state IN ('unknown','submitting')) THEN 'unknown'
        WHEN EXISTS(SELECT 1 FROM publication_attempts p WHERE p.article_id=a.id AND p.state='preparing') THEN 'preparing'
        WHEN EXISTS(SELECT 1 FROM publication_attempts p JOIN publication_archives ar ON ar.attempt_id=p.id WHERE p.article_id=a.id) THEN 'archived'
        WHEN EXISTS(SELECT 1 FROM publication_attempts p JOIN publication_public_checks v ON v.attempt_id=p.id WHERE p.article_id=a.id) THEN 'public_verified'
        WHEN EXISTS(SELECT 1 FROM publication_attempts p WHERE p.article_id=a.id AND p.state='confirmed') THEN 'confirmed'
        ELSE NULL
      END AS publication_state
      FROM articles a ORDER BY a.updated_at DESC`).all().map(clean);
  },
  getArticle(id) {
    if (typeof id !== 'string' || id.length > 128) throw new Error('文章不存在');
    const row = db.prepare('SELECT * FROM articles WHERE id=?').get(id);
    if (!row) throw new Error('文章不存在');
    return article(row);
  },
  saveArticle(input) {
    const title = text(input.title, 200, true), body = text(input.body, 100000);
    const exhibitionId = input.exhibitionId || null;
    const imageIds = input.imageIds || [];
    if (!Array.isArray(imageIds) || imageIds.length > 30 || new Set(imageIds).size !== imageIds.length) throw new Error('图片选择无效');
    const id = input.id || randomUUID(), now = timestamp();
    if (input.id && !db.prepare('SELECT id FROM articles WHERE id=?').get(id)) throw new Error('文章不存在');
    if (input.id && db.prepare("SELECT id FROM publication_attempts WHERE article_id=? AND state IN ('preparing','submitting','unknown') LIMIT 1").get(id)) throw new Error('该文章正在发布或结果待核实，暂不能修改');
    transaction(() => {
      db.prepare(`INSERT INTO articles(id,exhibition_id,title,body,created_at,updated_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET exhibition_id=excluded.exhibition_id,title=excluded.title,body=excluded.body,updated_at=excluded.updated_at`).run(id, exhibitionId, title, body, now, now);
      db.prepare('DELETE FROM article_images WHERE article_id=?').run(id);
      const insert = db.prepare('INSERT INTO article_images VALUES(?,?,?)');
      imageIds.forEach((imageId, position) => insert.run(id, imageId, position));
      if (input.aiGenerated === true) db.prepare("INSERT INTO article_provenance VALUES(?,'ai_generated') ON CONFLICT(article_id) DO NOTHING").run(id);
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
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const existing = fs.readFileSync(destination);
        if (existing.length !== bytes.length || createHash('sha256').update(existing).digest('hex') !== digest) {
          throw new Error('本地已有图片文件损坏，请恢复备份后重试');
        }
      }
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
  },
  imagePath(id) {
    const image = db.prepare('SELECT * FROM images WHERE id=?').get(id);
    if (!image) throw new Error('图片不存在');
    const target = path.join(imageDirectory, image.digest + image.extension);
    const bytes = fs.readFileSync(target);
    if (bytes.length !== image.size || createHash('sha256').update(bytes).digest('hex') !== image.digest) throw new Error('图片文件损坏');
    return { path: target, digest: image.digest };
  },
  publicationPreview(id) {
    const row = db.prepare('SELECT * FROM articles WHERE id=?').get(id);
    if (!row) throw new Error('文章不存在');
    const item = article(row);
    const warnings = [];
    if (Array.from(item.title).length < 2 || Array.from(item.title).length > 64) warnings.push('标题须为 2 至 64 字');
    const paragraphs = item.body.split(/\n\s*\n/).map(part => part.trim()).filter(Boolean);
    if (paragraphs.length !== 4) warnings.push('正文需要四段');
    if (item.imageIds.length !== 4) warnings.push('需要按顺序选择四张图片');
    const checkedImages = [];
    for (const imageId of item.imageIds) {
      const image = db.prepare('SELECT * FROM images WHERE id=?').get(imageId);
      try {
        if (!image) throw new Error();
        const bytes = fs.readFileSync(path.join(imageDirectory, image.digest + image.extension));
        if (bytes.length !== image.size || createHash('sha256').update(bytes).digest('hex') !== image.digest) throw new Error();
        checkedImages.push(image);
      } catch { warnings.push('文章图片缺失或损坏'); break; }
    }
    if (item.imageIds.length === 4 && checkedImages.length === 4) {
      if (new Set(checkedImages.map(image => image.digest)).size !== 4) warnings.push('四张文章图片内容必须不同');
      if (!item.exhibition_id) warnings.push('请先为文章关联展会并设置图片用途');
      else {
        const findRoles = db.prepare('SELECT DISTINCT e.role FROM exhibition_images e JOIN images i ON i.id=e.image_id WHERE e.exhibition_id=? AND i.digest=?');
        const expectedRoles = ['scene', 'contact', 'scene', 'scene'];
        for (let index = 0; index < checkedImages.length; index++) {
          const roles = findRoles.all(item.exhibition_id, checkedImages[index].digest).map(row => row.role);
          if (roles.length !== 1 || roles[0] !== expectedRoles[index]) warnings.push(`第 ${index + 1} 张图片用途无法确认或顺序不符，请检查展会素材`);
        }
      }
    }
    const attempts = db.prepare(`SELECT p.id,p.state,p.created_at,p.updated_at,substr(p.account_id,-8) AS account_suffix,p.evidence,
      r.outcome AS resolution,r.notes AS resolution_notes,r.resolved_at,
      c.work_id AS confirmed_work_id,c.platform_status AS confirmed_platform_status,
      c.notes AS confirmation_notes,c.confirmed_at,v.verified_at AS public_verified_at,ar.archived_at
      FROM publication_attempts p LEFT JOIN publication_resolutions r ON r.attempt_id=p.id
      LEFT JOIN publication_confirmations c ON c.attempt_id=p.id
      LEFT JOIN publication_public_checks v ON v.attempt_id=p.id
      LEFT JOIN publication_archives ar ON ar.attempt_id=p.id
      WHERE p.article_id=? ORDER BY p.created_at DESC LIMIT 20`).all(id).map(({ evidence, ...attempt }) => {
        let submission = null;
        try {
          const parsed = JSON.parse(evidence || 'null');
          if (parsed?.kind === 'submit_observation') submission = parsed;
        } catch {}
        return { ...attempt, submission };
      });
    const blocked = db.prepare("SELECT DISTINCT state FROM publication_attempts WHERE article_id=? AND state IN ('preparing','submitting','unknown','confirmed')").all(id);
    if (blocked.some(attempt => ['preparing','submitting','unknown'].includes(attempt.state))) warnings.push('存在未结束或结果待核实的发布记录，请先核实');
    if (blocked.some(attempt => attempt.state === 'confirmed')) warnings.push('该文章已有人工确认的提交记录，请勿重复发布');
    return { id: item.id, title: item.title, paragraphs: paragraphs.length, images: item.imageIds.length, aiGenerated: item.aiGenerated, warnings, attempts };
  },
  publicationText(id) {
    const preview = operations.publicationPreview(id);
    if (preview.warnings.length) throw new Error(preview.warnings.join('；'));
    const item = db.prepare('SELECT title,body FROM articles WHERE id=?').get(id);
    return { title: item.title, body: item.body };
  },
  publicationImage(input) {
    if (!input || typeof input.id !== 'string' || !Number.isInteger(input.index) || input.index < 0 || input.index > 3) throw new Error('图片选择无效');
    const preview = operations.publicationPreview(input.id);
    if (preview.warnings.length) throw new Error(preview.warnings.join('；'));
    const selected = db.prepare('SELECT i.* FROM article_images a JOIN images i ON i.id=a.image_id WHERE a.article_id=? AND a.position=?').get(input.id, input.index);
    if (!selected) throw new Error('文章图片不存在');
    const target = path.join(imageDirectory, selected.digest + selected.extension);
    const bytes = fs.readFileSync(target);
    if (bytes.length !== selected.size || createHash('sha256').update(bytes).digest('hex') !== selected.digest) throw new Error('文章图片已损坏');
    return { path: target, size: selected.size };
  },
  publicationReconciliation(input) {
    if (!input || typeof input.articleId !== 'string' || typeof input.attemptId !== 'string') throw new Error('发布记录无效');
    const attempt = db.prepare("SELECT article_id,account_id,fingerprint,state FROM publication_attempts WHERE id=? AND article_id=? AND state IN ('unknown','submitting')").get(input.attemptId, input.articleId);
    if (!attempt) throw new Error('该记录不是待核实状态');
    const item = checkedPublicationArticle(input.articleId, attempt.fingerprint);
    return { title: item.title, accountId: attempt.account_id };
  },
  resolvePublicationNotPublished(input) {
    if (!input || typeof input.notes !== 'string' || input.notes.trim().length < 10 || input.notes.length > 500) throw new Error('请填写 10 至 500 字的核对说明');
    return transaction(() => {
      const expected = operations.publicationReconciliation(input);
      if (expected.accountId !== input.accountId) throw new Error('当前账号与发布记录不一致');
      const item = db.prepare('SELECT state FROM publication_attempts WHERE id=? AND article_id=?').get(input.attemptId, input.articleId);
      if (!item || item.state !== 'unknown') throw new Error('只能处理结果待核实的记录');
      const now = timestamp();
      db.prepare("INSERT INTO publication_resolutions VALUES(?,'user_confirmed_not_published',?,?)").run(input.attemptId, input.notes.trim(), now);
      const result = db.prepare("UPDATE publication_attempts SET state='cancelled',updated_at=? WHERE id=? AND article_id=? AND state='unknown'").run(now, input.attemptId, input.articleId);
      if (result.changes !== 1) throw new Error('发布记录已变化，请重新核对');
      return { state: 'cancelled' };
    });
  },
  confirmPublication(input) {
    if (!input || typeof input.workId !== 'string' || !/^\d{1,40}$/.test(input.workId)) throw new Error('作品 ID 无效');
    if (!['submitted', 'review', 'published'].includes(input.platformStatus)) throw new Error('作品状态无效');
    if (typeof input.notes !== 'string' || input.notes.trim().length < 10 || input.notes.length > 500) throw new Error('请填写 10 至 500 字的核对说明');
    return transaction(() => {
      const expected = operations.publicationReconciliation(input);
      if (expected.accountId !== input.accountId) throw new Error('当前账号与发布记录不一致');
      const item = db.prepare('SELECT state FROM publication_attempts WHERE id=? AND article_id=?').get(input.attemptId, input.articleId);
      if (!item || item.state !== 'unknown') throw new Error('只能处理结果待核实的记录');
      if (db.prepare('SELECT 1 FROM publication_confirmations WHERE work_id=?').get(input.workId)) {
        throw new Error('该百家号作品 ID 已关联另一条本机发布记录');
      }
      const now = timestamp();
      db.prepare('INSERT INTO publication_confirmations(attempt_id,work_id,platform_status,notes,confirmed_at) VALUES(?,?,?,?,?)')
        .run(input.attemptId, input.workId, input.platformStatus, input.notes.trim(), now);
      const result = db.prepare("UPDATE publication_attempts SET state='confirmed',updated_at=? WHERE id=? AND article_id=? AND state='unknown'").run(now, input.attemptId, input.articleId);
      if (result.changes !== 1) throw new Error('发布记录已变化，请重新核对');
      return { state: 'confirmed', workId: input.workId, platformStatus: input.platformStatus, confirmedAt: now };
    });
  },
  getPublicCheck(input) {
    const confirmation = db.prepare(`SELECT c.work_id,v.verified_at,p.fingerprint
      FROM publication_attempts p
      JOIN publication_confirmations c ON c.attempt_id=p.id
      LEFT JOIN publication_public_checks v ON v.attempt_id=p.id
      WHERE p.id=? AND p.article_id=? AND p.state='confirmed'`).get(input.attemptId, input.articleId);
    if (!confirmation) throw new Error('请先核对百家号作品并保存记录');
    if (confirmation.verified_at) return { workId: confirmation.work_id, verifiedAt: confirmation.verified_at };
    const { title, body } = checkedPublicationArticle(input.articleId, confirmation.fingerprint);
    return { workId: confirmation.work_id, title, body };
  },
  recordPublicCheck(input) {
    return transaction(() => {
      const confirmation = operations.getPublicCheck(input);
      if (confirmation.workId !== input.workId) throw new Error('作品 ID 已变化，请重新核对');
      if (confirmation.verifiedAt) return { verifiedAt: confirmation.verifiedAt };
      const verifiedAt = timestamp();
      db.prepare('INSERT INTO publication_public_checks(attempt_id,verified_at) VALUES(?,?)').run(input.attemptId, verifiedAt);
      return { verifiedAt };
    });
  },
  archivePublication(input) {
    return transaction(() => {
      const record = db.prepare(`SELECT p.fingerprint,ar.archived_at
        FROM publication_attempts p
        JOIN publication_public_checks v ON v.attempt_id=p.id
        LEFT JOIN publication_archives ar ON ar.attempt_id=p.id
        WHERE p.id=? AND p.article_id=? AND p.state='confirmed'`).get(input.attemptId, input.articleId);
      if (!record) throw new Error('请先完成公开页面核验');
      if (record.archived_at) return { archivedAt: record.archived_at };
      const item = checkedPublicationArticle(input.articleId, record.fingerprint);
      if (item.imageIds.length !== 4) throw new Error('归档稿件须有四张正文图');

      const archivedAt = timestamp();
      db.prepare('INSERT INTO publication_archives VALUES(?,?,?,?,?)')
        .run(input.attemptId, record.fingerprint, item.title, item.body, archivedAt);
      const findImage = db.prepare('SELECT digest,extension,size FROM images WHERE id=?');
      const saveAsset = db.prepare('INSERT INTO publication_archive_assets VALUES(?,?,?) ON CONFLICT(digest) DO NOTHING');
      const getAsset = db.prepare('SELECT extension, bytes FROM publication_archive_assets WHERE digest=?');
      const saveImage = db.prepare('INSERT INTO publication_archive_images VALUES(?,?,?)');
      for (const [index, id] of item.imageIds.entries()) {
        const image = findImage.get(id);
        if (!image || !/^[a-f0-9]{64}$/.test(image.digest) || !['.png', '.jpg', '.webp'].includes(image.extension)) {
          throw new Error(`第 ${index + 1} 张归档图片记录无效`);
        }
        let bytes;
        try { bytes = fs.readFileSync(path.join(imageDirectory, image.digest + image.extension)); }
        catch { throw new Error(`第 ${index + 1} 张归档图片无法读取`); }
        if (bytes.length !== image.size || createHash('sha256').update(bytes).digest('hex') !== image.digest) {
          throw new Error(`第 ${index + 1} 张归档图片完整性校验失败`);
        }
        saveAsset.run(image.digest, image.extension, bytes);
        const archived = getAsset.get(image.digest);
        if (archived.extension !== image.extension || !bytes.equals(Buffer.from(archived.bytes))) {
          throw new Error(`第 ${index + 1} 张已归档素材完整性校验失败`);
        }
        saveImage.run(input.attemptId, index + 1, image.digest);
      }
      return { archivedAt };
    });
  },
  beginPublication(input) {
    if (!input || typeof input.articleId !== 'string' || typeof input.accountId !== 'string' || !/^[a-f0-9]{64}$/.test(input.accountId)) throw new Error('发布账号无法确认');
    return transaction(() => {
      const preview = operations.publicationPreview(input.articleId);
      if (preview.warnings.length) throw new Error(preview.warnings.join('；'));
      const row = db.prepare('SELECT * FROM articles WHERE id=?').get(input.articleId);
      const value = article(row);
      const images = value.imageIds.map(id => {
        const image = db.prepare('SELECT id,name,digest,extension,size FROM images WHERE id=?').get(id);
        return { ...image, path: path.join(imageDirectory, image.digest + image.extension) };
      });
      const fingerprint = createHash('sha256').update(JSON.stringify([value.title, value.body, images.map(image => image.digest)])).digest('hex');
      if (db.prepare("SELECT id FROM publication_attempts WHERE account_id=? AND fingerprint=? AND state IN ('preparing','submitting','unknown','confirmed') LIMIT 1").get(input.accountId, fingerprint)) throw new Error('该账号已有相同内容的发布记录，请先核实');
      const id = randomUUID(), now = timestamp();
      db.prepare('INSERT INTO publication_attempts VALUES(?,?,?,?,?,?,?,?)').run(id, value.id, input.accountId, fingerprint, 'preparing', now, now, null);
      return { id, article: value, images, fingerprint };
    });
  },
  getPreparation(input) {
    const attempt = db.prepare('SELECT * FROM publication_attempts WHERE id=?').get(input.id);
    if (!attempt || attempt.state !== 'preparing' || attempt.account_id !== input.accountId) throw new Error('发布准备已失效');
    const row = db.prepare('SELECT * FROM articles WHERE id=?').get(attempt.article_id);
    if (!row) throw new Error('文章不存在');
    const value = article(row);
    const images = value.imageIds.map(id => {
      const image = db.prepare('SELECT id,digest,extension,size FROM images WHERE id=?').get(id);
      if (!image) throw new Error('文章图片不存在');
      const target = path.join(imageDirectory, image.digest + image.extension);
      const bytes = fs.readFileSync(target);
      if (bytes.length !== image.size || createHash('sha256').update(bytes).digest('hex') !== image.digest) throw new Error('文章图片已损坏');
      return { path: target, size: image.size, digest: image.digest };
    });
    const fingerprint = createHash('sha256').update(JSON.stringify([value.title, value.body, images.map(image => image.digest)])).digest('hex');
    if (fingerprint !== attempt.fingerprint || images.length !== 4) throw new Error('文章内容已变化，请重新准备');
    return { article: value, images };
  },
  touchPreparation(input) {
    return transaction(() => {
      const item = db.prepare('SELECT state,account_id FROM publication_attempts WHERE id=?').get(input.id);
      if (!item || item.state !== 'preparing' || item.account_id !== input.accountId) throw new Error('发布准备已失效');
      db.prepare('INSERT INTO publication_touches VALUES(?,?) ON CONFLICT(attempt_id) DO NOTHING').run(input.id, timestamp());
      return true;
    });
  },
  markSubmitting(input) {
    return transaction(() => {
      const item = db.prepare('SELECT * FROM publication_attempts WHERE id=?').get(input.id);
      if (!item || item.state !== 'preparing') throw new Error('发布状态已变化');
      if (item.account_id !== input.accountId || item.fingerprint !== input.fingerprint) throw new Error('发布账号或内容已变化');
      const row = db.prepare('SELECT * FROM articles WHERE id=?').get(item.article_id);
      const value = article(row);
      const digests = value.imageIds.map(id => {
        const image = db.prepare('SELECT digest,extension,size FROM images WHERE id=?').get(id);
        if (!image) throw new Error('文章图片不存在');
        const bytes = fs.readFileSync(path.join(imageDirectory, image.digest + image.extension));
        if (bytes.length !== image.size || createHash('sha256').update(bytes).digest('hex') !== image.digest) throw new Error('文章图片已损坏');
        return image.digest;
      });
      const actual = createHash('sha256').update(JSON.stringify([value.title, value.body, digests])).digest('hex');
      if (actual !== item.fingerprint) throw new Error('文章已变化，请重新核对');
      db.prepare("UPDATE publication_attempts SET state='submitting',updated_at=? WHERE id=?").run(timestamp(), item.id);
      return true;
    });
  },
  finishPublication(input) {
    return transaction(() => {
      const item = db.prepare('SELECT * FROM publication_attempts WHERE id=?').get(input.id);
      if (!item) throw new Error('发布记录不存在');
      if (input.state === 'cancelled' && item.state === 'preparing') {
        const touched = db.prepare('SELECT 1 FROM publication_touches WHERE attempt_id=?').get(item.id);
        db.prepare('UPDATE publication_attempts SET state=?,updated_at=? WHERE id=?').run(touched ? 'unknown' : 'cancelled', timestamp(), item.id);
        return { state: touched ? 'unknown' : 'cancelled' };
      } else if (input.state === 'unknown' && item.state === 'submitting') {
        const { dispatch, notice } = input.submission ?? {};
        if (!['sent', 'uncertain', 'not_sent'].includes(dispatch) ||
            (notice !== null && (dispatch !== 'sent' || typeof notice !== 'string' || !notice || notice.length > 40))) {
          throw new Error('提交观察记录无效');
        }
        const now = timestamp();
        const evidence = JSON.stringify({ kind: 'submit_observation', dispatch, notice, observedAt: now });
        db.prepare("UPDATE publication_attempts SET state='unknown',updated_at=?,evidence=? WHERE id=?").run(now, evidence, item.id);
      } else throw new Error('发布状态转换无效');
      return { state: input.state };
    });
  },
  importCollection(source) {
    const base = fs.realpathSync(source);
    const generation = path.join(base, '文章生成系统');
    const config = JSON.parse(fs.readFileSync(path.join(generation, '配置', '展会配置.json'), 'utf8'));
    if (!Array.isArray(config.exhibitions)) throw new Error('展会资料格式无效');
    const counts = { exhibitions: 0, articles: 0, images: 0, linkedImages: 0, skipped: 0, errors: [] };
    const mapping = new Map();
    const candidates = new Map();
    const getImport = db.prepare('SELECT local_id FROM imports WHERE kind=? AND source=?');
    const markImport = db.prepare('INSERT INTO imports VALUES(?,?,?)');
    for (const item of config.exhibitions) {
      if (typeof item?.id !== 'string' || typeof item?.fields?.name !== 'string' || !item.fields.name.trim()) continue;
      const sourceKey = item.id;
      const existing = getImport.get('exhibition', sourceKey);
      if (existing) { mapping.set(item.id, existing.local_id); continue; }
      try {
        const details = { ...item.fields, start: item.fields.start_time || '', end: item.fields.end_time || '' };
        const record = transaction(() => { const result = operations.saveExhibition({ name: item.fields.name, details }); markImport.run('exhibition', sourceKey, result.id); return result; });
        mapping.set(item.id, record.id); counts.exhibitions++;
      } catch (error) { counts.errors.push({ file: item.id, message: error.message }); }
    }
    const folder = path.join(generation, '各平台待发布文章', 'baijiahao');
    if (!fs.existsSync(folder)) return counts;
    function within(root, candidate) { const rel = path.relative(root, candidate); return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); }
    const roots = [path.join(generation, '文章生成数据源', '展会识别后图片'), path.join(generation, '展会录入', 'records')].filter(fs.existsSync).map(p => fs.realpathSync(p));
    function imagePath(reference) {
      if (!reference || path.isAbsolute(reference) || reference.includes('\\') || reference.split('/').includes('..')) throw new Error('图片路径无效');
      for (const root of roots) {
        const candidate = reference.startsWith('文章生成系统/') ? path.resolve(base, reference) : path.resolve(root, reference);
        if (!within(root, candidate) || !fs.existsSync(candidate)) continue;
        const real = fs.realpathSync(candidate);
        if (within(root, real)) return real;
      }
      throw new Error('找不到文章图片');
    }
    const files = [];
    function walk(dir) { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, entry.name); if (entry.isDirectory()) walk(full); else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) files.push(full); } }
    walk(folder);
    for (const file of files) {
      const relative = path.relative(folder, file).split(path.sep).join('/');
      const key = createHash('sha256').update(relative).digest('hex');
      const existingArticle = getImport.get('article', key);
      try {
        const real = fs.realpathSync(file);
        if (!within(fs.realpathSync(folder), real) || fs.statSync(real).size > 1024 * 1024) throw new Error('文章路径或大小无效');
        const raw = fs.readFileSync(real, 'utf8').replace(/\r\n/g, '\n');
        const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw);
        if (!match) throw new Error('文章格式无效');
        const meta = YAML.parse(match[1]);
        if (meta?.platform !== 'baijiahao' || meta.article_kind !== 'pending' || meta.state !== 'pending') { counts.skipped++; continue; }
        if (!mapping.has(meta.exhibition_id)) throw new Error('关联的展会不存在');
        const paragraphs = [], references = [];
        for (const part of match[2].split(/\n\s*\n/).map(value => value.trim()).filter(Boolean)) {
          const found = /^!\[[^\]]*\]\(([^\n]+)\)$/.exec(part);
          if (found) references.push(found[1].trim()); else if (part.includes('![')) throw new Error('文章图片格式无效'); else paragraphs.push(part);
        }
        if (!paragraphs.length || references.length > 30 || new Set(references).size !== references.length) throw new Error('文章内容或图片无效');
        const imageFiles = references.map(imagePath);
        let articleId = existingArticle?.local_id;
        if (!articleId) {
          transaction(() => {
            const images = operations.addImages(imageFiles);
            const result = operations.saveArticle({ title: meta.title, body: paragraphs.join('\n\n'), exhibitionId: mapping.get(meta.exhibition_id), imageIds: images.map(image => image.id) });
            articleId = result.id;
            markImport.run('article', key, articleId);
          });
          counts.articles++; counts.images += imageFiles.length;
        } else counts.skipped++;
        const exhibitionId = mapping.get(meta.exhibition_id);
        const current = db.prepare('SELECT exhibition_id FROM articles WHERE id=?').get(articleId);
        const savedImages = db.prepare('SELECT i.id,i.digest FROM article_images a JOIN images i ON i.id=a.image_id WHERE a.article_id=? ORDER BY a.position').all(articleId);
        const contactIndex = references.indexOf(meta.contact_image);
        if (current?.exhibition_id === exhibitionId && contactIndex >= 0 && references.lastIndexOf(meta.contact_image) === contactIndex && savedImages.length === imageFiles.length) {
          const digests = imageFiles.map(file => createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
          if (savedImages.every((image, index) => image.digest === digests[index])) {
            if (!candidates.has(exhibitionId)) candidates.set(exhibitionId, new Map());
            const entries = candidates.get(exhibitionId);
            savedImages.forEach((image, index) => {
              const role = index === contactIndex ? 'contact' : 'scene';
              const unique = `${role}:${image.digest}`;
              if (!entries.has(unique)) entries.set(unique, { id: image.id, role });
            });
          }
        }
      } catch (error) { counts.errors.push({ file: relative, message: error.message }); }
    }
    for (const [exhibitionId, entries] of candidates) {
      transaction(() => {
        if (getImport.get('exhibition_images', exhibitionId)) return;
        if (db.prepare('SELECT 1 FROM exhibition_images WHERE exhibition_id=? LIMIT 1').get(exhibitionId)) return;
        const seenIds = new Set();
        const refs = [...entries.values()].filter(ref => {
          if (seenIds.has(ref.id)) return false;
          seenIds.add(ref.id); return true;
        }).slice(0, 100);
        if (!refs.length) return;
        const insert = db.prepare('INSERT INTO exhibition_images VALUES(?,?,?,?)');
        refs.forEach((ref, index) => insert.run(exhibitionId, ref.id, ref.role, index));
        markImport.run('exhibition_images', exhibitionId, exhibitionId);
        counts.linkedImages += refs.length;
      });
    }
    return counts;
  }
};

parentPort.on('message', ({ id, action, payload }) => {
  try {
    if (!Object.hasOwn(operations, action)) throw new Error('操作不可用');
    parentPort.postMessage({ id, value: operations[action](payload) });
  } catch (error) { parentPort.postMessage({ id, error: error.message || '本地资料操作失败' }); }
});
