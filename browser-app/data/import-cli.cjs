'use strict';
const path=require('node:path');
const fs=require('node:fs');
const {importLegacyAsync}=require('./import-async.cjs');

const [sourceArg,destinationArg,...extra]=process.argv.slice(2);
if(!sourceArg||!destinationArg||extra.length) {
  console.error('用法: node data/import-cli.cjs <展会合集目录> <本地资料目录>');
  process.exitCode=2;
} else {
  const source=path.resolve(sourceArg),destination=path.resolve(destinationArg);
  const realSource=fs.realpathSync(source);
  let ancestor=destination;
  while(!fs.existsSync(ancestor)) {const parent=path.dirname(ancestor);if(parent===ancestor) break;ancestor=parent;}
  const realDestination=path.resolve(fs.realpathSync(ancestor),path.relative(ancestor,destination));
  const relative=path.relative(realSource,realDestination);
  if(!relative||(!relative.startsWith(`..${path.sep}`)&&relative!=='..'&&!path.isAbsolute(relative))) {
    console.error('本地资料目录不能位于原项目内');process.exitCode=2;
  } else {
    importLegacyAsync(realSource,realDestination).then(result=>{
      console.log(JSON.stringify(result,null,2));if(result.errors.length)process.exitCode=1;
    }).catch(error=>{console.error(`导入失败: ${error.message}`);process.exitCode=1;});
  }
}
