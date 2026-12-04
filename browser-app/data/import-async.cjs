'use strict';
const {Worker}=require('node:worker_threads');
const path=require('node:path');
function importLegacyAsync(source,directory) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(path.join(__dirname,'import-worker.cjs'),{workerData:{source,directory}});
    let done=false;
    worker.once('message',value=>{done=true;if(value?.ok) resolve(value.result);else reject(new Error(value?.message||'导入失败'));});
    worker.once('error',error=>{if(!done)reject(error);});
    worker.once('exit',code=>{if(!done)reject(new Error(`导入进程意外结束 (${code})`));});
  });
}
module.exports={importLegacyAsync};
