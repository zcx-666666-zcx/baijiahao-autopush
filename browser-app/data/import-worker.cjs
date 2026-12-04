'use strict';
const {parentPort,workerData}=require('node:worker_threads');
const {openStore}=require('./store.cjs');
const {importLegacy}=require('./legacy-import.cjs');
let store;
try {store=openStore(workerData.directory);parentPort.postMessage({ok:true,result:importLegacy(workerData.source,store)});}
catch(error){parentPort.postMessage({ok:false,message:String(error?.message||'导入失败')});}
finally {store?.close();}
