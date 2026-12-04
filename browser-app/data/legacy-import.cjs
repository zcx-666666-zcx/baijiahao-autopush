'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const YAML=require('yaml');

function within(root, candidate) {const relative=path.relative(root,candidate);return relative && relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative);}
function importLegacy(source,store) {
  const root=fs.realpathSync(source);
  const base=path.join(root,'文章生成系统');
  const config=JSON.parse(fs.readFileSync(path.join(base,'配置','展会配置.json'),'utf8'));
  if(!Array.isArray(config.exhibitions)) throw new Error('展会配置格式无效');
  const result={exhibitions:0,articles:0,images:0,skipped:0,errors:[]};
  const exhibitions=new Map();
  for(const e of config.exhibitions) {
    if(!e||typeof e.id!=='string'||typeof e.fields?.name!=='string'||!e.fields.name.trim()) continue;
    const sourceId=`exhibition-collection:${e.id}`;
    const existing=store.findExhibitionBySource(sourceId);
    if(existing) exhibitions.set(e.id,existing.id);
    else {const added=store.saveExhibition({source_id:sourceId,name:e.fields.name,fields:e.fields}); exhibitions.set(e.id,added.id); result.exhibitions++;}
  }
  const pending=path.join(base,'各平台待发布文章','baijiahao');
  const roots=[path.join(base,'文章生成数据源','展会识别后图片'),path.join(base,'展会录入','records')].filter(p=>fs.existsSync(p)).map(p=>fs.realpathSync(p));
  function image(reference) {
    if(typeof reference!=='string'||!reference||path.isAbsolute(reference)||reference.includes('\\')||reference.split('/').includes('..')) throw new Error('图片路径无效');
    for(const allowed of roots) {const target=reference.startsWith('文章生成系统/')?path.resolve(root,reference):path.resolve(allowed,reference); if(!within(allowed,target)||!fs.existsSync(target)) continue; const real=fs.realpathSync(target); if(!within(allowed,real)) throw new Error('图片路径超出来源目录');
      const stat=fs.statSync(real); if(!stat.isFile()||stat.size>10*1024*1024) throw new Error('图片不可用'); return {filename:path.basename(real),bytes:fs.readFileSync(real)};}
    throw new Error('文章图片不存在');
  }
  if(!fs.existsSync(pending)) return result;
  function walk(dir) {for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {const file=path.join(dir,entry.name);
    if(entry.isDirectory()) {walk(file);continue;} if(!entry.isFile()||!entry.name.toLowerCase().endsWith('.md')) continue;
    if(!within(root,fs.realpathSync(file))) {result.errors.push({file:path.relative(pending,file),message:'文章路径超出来源目录'});continue;}
    const sourceId='exhibition-collection:'+createHash('sha256').update(path.relative(pending,file).split(path.sep).join('/')).digest('hex');
    if(store.findArticleBySource(sourceId)) {result.skipped++;continue;}
    try {if(fs.statSync(file).size>1024*1024) throw new Error('文章文件过大'); const raw=fs.readFileSync(file,'utf8').replace(/\r\n/g,'\n');
      const match=/^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw); if(!match) throw new Error('文章格式无效');
      const meta=YAML.parse(match[1]); if(!meta||meta.platform!=='baijiahao'||meta.article_kind!=='pending'||meta.state!=='pending') {result.skipped++;continue;}
      if(typeof meta.title!=='string'||!meta.title.trim()||!exhibitions.has(meta.exhibition_id)) throw new Error('文章标题或展会关联无效');
      const paragraphs=[],references=[];
      for(const part of match[2].split(/\n\s*\n/).map(x=>x.trim()).filter(Boolean)) {const m=/^!\[[^\]]*\]\(([^\n]+)\)$/.exec(part); if(m) references.push(m[1].trim()); else {if(part.includes('![')) throw new Error('文章图片格式无效');paragraphs.push(part.replace(/\n/g,''));}}
      if(!paragraphs.length||references.length>50||new Set(references).size!==references.length) throw new Error('文章图片不符合要求');
      const bytes=references.map(image);
      store.transaction(()=>{const assets=bytes.map(item=>store.addAsset(item).id);
        store.saveArticle({source_id:sourceId,title:meta.title,body:paragraphs.join('\n\n'),exhibition_id:exhibitions.get(meta.exhibition_id),asset_ids:assets,status:'draft'});});
      result.images+=bytes.length; result.articles++;
    } catch(error) {result.errors.push({file:path.relative(pending,file),message:error.message});}
  }}
  walk(pending);return result;
}
module.exports={importLegacy};
