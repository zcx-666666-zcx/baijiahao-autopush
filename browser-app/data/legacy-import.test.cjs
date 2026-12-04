'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {openStore}=require('./store.cjs');
const {importLegacy}=require('./legacy-import.cjs');

test('imports local exhibition and pending article once, leaving source untouched',()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'bjh-import-')), source=path.join(tmp,'source');
  const config=path.join(source,'文章生成系统','配置');
  const pending=path.join(source,'文章生成系统','各平台待发布文章','baijiahao','展会');
  const image=path.join(source,'文章生成系统','文章生成数据源','展会识别后图片','图');
  try {
    fs.mkdirSync(config,{recursive:true}); fs.mkdirSync(pending,{recursive:true}); fs.mkdirSync(image,{recursive:true});
    fs.writeFileSync(path.join(config,'展会配置.json'),JSON.stringify({exhibitions:[{id:'x',fields:{name:'展会',city:'深圳'}}]}));
    fs.writeFileSync(path.join(image,'a.png'),Buffer.from('89504e470d0a1a0a01','hex'));
    const content='---\ntitle: 标题\nplatform: baijiahao\narticle_kind: pending\nstate: pending\nexhibition_id: x\n---\n\n第一段\n\n![图](图/a.png)\n\n第二段';
    const file=path.join(pending,'a.md'); fs.writeFileSync(file,content);
    const db=openStore(path.join(tmp,'database'));
    const first=importLegacy(source,db); assert.equal(first.exhibitions,1); assert.equal(first.articles,1);
    const article=db.getArticle(db.listArticles()[0].id); assert.equal(article.asset_ids.length,1); assert.equal(article.body,'第一段\n\n第二段');
    const next=importLegacy(source,db); assert.equal(next.articles,0); assert.equal(next.exhibitions,0); assert.equal(db.listArticles().length,1);
    assert.equal(fs.readFileSync(file,'utf8'),content); db.close();
  } finally {fs.rmSync(tmp,{recursive:true,force:true});}
});
