'use strict';

const { DatabaseSync, backup } = require('node:sqlite');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const LIMIT = 10 * 1024 * 1024;
const id = () => randomUUID();
const now = () => new Date().toISOString();
function validateUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || value.length > 8192) throw new Error('网页地址无效');
  return url.href;
}
function imageExtension(bytes) {
  if (bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return '.png';
  if (bytes.subarray(0,3).equals(Buffer.from('ffd8ff','hex'))) return '.jpg';
  if (bytes.subarray(0,4).toString('ascii') === 'RIFF' && bytes.subarray(8,12).toString('ascii') === 'WEBP') return '.webp';
  throw new Error('图片格式不支持');
}

function openStore(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('本地资料目录无效');
  const root = path.resolve(directory), images = path.join(root,'assets');
  fs.mkdirSync(images,{recursive:true,mode:0o700});
  const db = new DatabaseSync(path.join(root,'data.sqlite3'));
  if (db.prepare('PRAGMA user_version').get().user_version > 1) { db.close(); throw new Error('本地数据库版本较新，请更新应用'); }
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS visits(id TEXT PRIMARY KEY,url TEXT NOT NULL,title TEXT NOT NULL,visited_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS visits_recent ON visits(visited_at DESC);
    CREATE TABLE IF NOT EXISTS bookmarks(id TEXT PRIMARY KEY,url TEXT NOT NULL UNIQUE,title TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS exhibitions(id TEXT PRIMARY KEY,name TEXT NOT NULL,fields TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,source_id TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY,filename TEXT NOT NULL,sha256 TEXT NOT NULL,extension TEXT NOT NULL,size INTEGER NOT NULL,created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS assets_hash ON assets(sha256);
    CREATE TABLE IF NOT EXISTS articles(id TEXT PRIMARY KEY,exhibition_id TEXT REFERENCES exhibitions(id),title TEXT NOT NULL,body TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,source_id TEXT UNIQUE);
    CREATE INDEX IF NOT EXISTS articles_exhibition ON articles(exhibition_id);
    CREATE TABLE IF NOT EXISTS article_assets(article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,asset_id TEXT NOT NULL REFERENCES assets(id),position INTEGER NOT NULL,PRIMARY KEY(article_id,position),UNIQUE(article_id,asset_id));
    CREATE TABLE IF NOT EXISTS exhibition_assets(exhibition_id TEXT NOT NULL REFERENCES exhibitions(id) ON DELETE CASCADE,asset_id TEXT NOT NULL REFERENCES assets(id),role TEXT NOT NULL,position INTEGER NOT NULL,PRIMARY KEY(exhibition_id,position));
    CREATE TABLE IF NOT EXISTS publication_attempts(id TEXT PRIMARY KEY,article_id TEXT NOT NULL REFERENCES articles(id),platform TEXT NOT NULL,account_hash TEXT NOT NULL,state TEXT NOT NULL,evidence TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    PRAGMA user_version=1;`);
  let insideTransaction=false;
  const transaction = fn => { if(insideTransaction) return fn(); db.exec('BEGIN IMMEDIATE'); insideTransaction=true; try { const r=fn(); db.exec('COMMIT'); return r; } catch(e) {db.exec('ROLLBACK'); throw e;} finally {insideTransaction=false;} };
  const row = value => value && ({...value});
  return {
    transaction,
    addVisit({url,title='',visited_at=now()}) { url=validateUrl(url); transaction(()=>{db.prepare('INSERT INTO visits VALUES(?,?,?,?)').run(id(),url,String(title).slice(0,512),visited_at);db.exec('DELETE FROM visits WHERE id IN (SELECT id FROM visits ORDER BY visited_at DESC LIMIT -1 OFFSET 50000)');}); },
    listHistory({limit=100}={}) { return db.prepare('SELECT id,url,title,visited_at FROM visits ORDER BY visited_at DESC LIMIT ?').all(Math.max(1,Math.min(1000,Number(limit)||100))).map(row); },
    removeHistory(value) { db.prepare('DELETE FROM visits WHERE id=?').run(value); },
    clearHistory() { db.exec('DELETE FROM visits'); },
    listBookmarks() { return db.prepare('SELECT id,url,title FROM bookmarks ORDER BY created_at DESC').all().map(row); },
    toggleBookmark({url,title=''}) { url=validateUrl(url); const item=db.prepare('SELECT id FROM bookmarks WHERE url=?').get(url); if(item) {db.prepare('DELETE FROM bookmarks WHERE id=?').run(item.id); return false;} db.prepare('INSERT INTO bookmarks VALUES(?,?,?,?)').run(id(),url,String(title).slice(0,512),now()); return true; },
    removeBookmark(value) { db.prepare('DELETE FROM bookmarks WHERE id=?').run(value); },
    saveExhibition(input) { if (!input || typeof input.name !== 'string' || !input.name.trim() || input.name.length>200) throw new Error('展会名称无效');
      const key=input.id||id(), stamp=now(), fields=JSON.stringify(input.fields||{}); if(fields.length>100000) throw new Error('展会资料过大');
      db.prepare(`INSERT INTO exhibitions(id,name,fields,created_at,updated_at,source_id) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,fields=excluded.fields,updated_at=excluded.updated_at`).run(key,input.name.trim(),fields,stamp,stamp,input.source_id||null); return {id:key}; },
    listExhibitions() { return db.prepare('SELECT * FROM exhibitions ORDER BY updated_at DESC').all().map(v=>({...v,fields:JSON.parse(v.fields)})); },
    findExhibitionBySource(source) { return row(db.prepare('SELECT * FROM exhibitions WHERE source_id=?').get(source)); },
    addAsset({filename,bytes}) { if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>LIMIT) throw new Error('图片大小无效');
      const ext=imageExtension(bytes), hash=createHash('sha256').update(bytes).digest('hex'), target=path.join(images,hash+ext);
      try { fs.writeFileSync(target,bytes,{flag:'wx',mode:0o600}); } catch(e) {if(e.code!=='EEXIST') throw e; if(createHash('sha256').update(fs.readFileSync(target)).digest('hex')!==hash) throw new Error('本机图片校验失败');}
      const asset={id:id(),filename:path.basename(String(filename||'image')).slice(0,255),sha256:hash,extension:ext,size:bytes.length,created_at:now()};
      db.prepare('INSERT INTO assets VALUES(?,?,?,?,?,?)').run(...Object.values(asset)); return asset; },
    getAsset(key) {const item=db.prepare('SELECT * FROM assets WHERE id=?').get(key); if(!item) throw new Error('图片不存在');
      const target=path.join(images,item.sha256+item.extension); const stat=fs.statSync(target); if(!stat.isFile()||stat.size!==item.size||createHash('sha256').update(fs.readFileSync(target)).digest('hex')!==item.sha256) throw new Error('本机图片损坏'); return {...item,path:target};},
    saveArticle(input) { if(!input||typeof input.title!=='string'||!input.title.trim()||typeof input.body!=='string'||input.body.length>100000) throw new Error('文章内容无效');
      const assets=input.asset_ids||[]; if(!Array.isArray(assets)||assets.length>50||new Set(assets).size!==assets.length) throw new Error('图片选择无效');
      const key=input.id||id(), stamp=now(); transaction(()=>{db.prepare(`INSERT INTO articles(id,exhibition_id,title,body,status,created_at,updated_at,source_id) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET exhibition_id=excluded.exhibition_id,title=excluded.title,body=excluded.body,status=excluded.status,updated_at=excluded.updated_at`).run(key,input.exhibition_id||null,input.title,input.body,input.status||'draft',stamp,stamp,input.source_id||null); db.prepare('DELETE FROM article_assets WHERE article_id=?').run(key); const put=db.prepare('INSERT INTO article_assets VALUES(?,?,?)'); assets.forEach((asset,index)=>put.run(key,asset,index));}); return {id:key}; },
    getArticle(key) {const a=db.prepare('SELECT * FROM articles WHERE id=?').get(key); if(!a) throw new Error('文章不存在'); return {...a,asset_ids:db.prepare('SELECT asset_id FROM article_assets WHERE article_id=? ORDER BY position').all(key).map(v=>v.asset_id)};},
    listArticles() {return db.prepare('SELECT * FROM articles ORDER BY updated_at DESC').all().map(row);},
    findArticleBySource(source) {return row(db.prepare('SELECT * FROM articles WHERE source_id=?').get(source));},
    async backup(destination) {if(typeof destination!=='string'||!path.isAbsolute(destination)||fs.existsSync(destination)) throw new Error('请选择不存在的备份目录');
      fs.mkdirSync(destination,{recursive:false,mode:0o700}); try {await backup(db,path.join(destination,'data.sqlite3')); fs.cpSync(images,path.join(destination,'assets'),{recursive:true,errorOnExist:true,force:false});} catch(e) {fs.rmSync(destination,{recursive:true,force:true});throw e;}},
    close() {db.close();},
  };
}
module.exports={openStore};
