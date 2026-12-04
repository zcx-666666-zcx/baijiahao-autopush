'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openStore } = require('./store.cjs');

test('persists browser data and exhibition assets in an isolated local directory', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bjh-store-'));
  try {
    let store = openStore(root);
    store.addVisit({url:'https://example.com/a', title:'Example'});
    store.toggleBookmark({url:'https://example.com/', title:'Example'});
    const exhibition = store.saveExhibition({name:'展会', fields:{city:'深圳'}});
    const asset = store.addAsset({filename:'photo.png', bytes:Buffer.from('89504e470d0a1a0a0102','hex')});
    const article = store.saveArticle({title:'标题',body:'正文',exhibition_id:exhibition.id,asset_ids:[asset.id]});
    store.close();
    store = openStore(root);
    assert.equal(store.listHistory({limit:10})[0].title,'Example');
    assert.equal(store.listBookmarks()[0].url,'https://example.com/');
    assert.equal(store.listExhibitions()[0].fields.city,'深圳');
    assert.deepEqual(store.getArticle(article.id).asset_ids,[asset.id]);
    assert.deepEqual(fs.readFileSync(store.getAsset(asset.id).path), Buffer.from('89504e470d0a1a0a0102','hex'));
    await store.backup(path.join(root,'backup'));
    assert.ok(fs.existsSync(path.join(root,'backup','data.sqlite3')));
    store.close();
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('refuses invalid asset types and foreign keys without leaving partial records', () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'bjh-store-'));
  try { const s=openStore(root); assert.throws(()=>s.addAsset({filename:'bad.txt',bytes:Buffer.from('bad')}));
    assert.throws(()=>s.saveArticle({title:'x',body:'x',asset_ids:['missing']}));
    assert.equal(s.listArticles().length,0); s.close();
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('rolls back imported image metadata if an article fails',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'bjh-transaction-'));
  try {const s=openStore(root);let image;
    assert.throws(()=>s.transaction(()=>{image=s.addAsset({filename:'x.png',bytes:Buffer.from('89504e470d0a1a0a01','hex')});s.saveArticle({title:'x',body:'x',exhibition_id:'missing',asset_ids:[image.id]});}));
    assert.throws(()=>s.getAsset(image.id));assert.equal(s.listArticles().length,0);s.close();
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});
