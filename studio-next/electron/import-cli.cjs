'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { Worker } = require('node:worker_threads');

const [source, destination] = process.argv.slice(2);
if (!source || !destination || !path.isAbsolute(source) || !path.isAbsolute(destination)) {
  console.error('用法: node electron/import-cli.cjs <原项目绝对路径> <数据目录绝对路径>');
  process.exitCode = 2;
} else {
  const root = fs.realpathSync(source);
  const target = path.resolve(destination);
  const relative = path.relative(root, target);
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    console.error('数据目录必须在原项目之外');
    process.exitCode = 2;
  } else {
    const worker = new Worker(path.join(__dirname, 'database.cjs'), { workerData: { directory: target } });
    worker.once('message', result => {
      if (result.error) { console.error(result.error); process.exitCode = 1; }
      else { console.log(JSON.stringify(result.value, null, 2)); if (result.value.errors.length) process.exitCode = 1; }
      void worker.terminate();
    });
    worker.once('error', error => { console.error(error.message); process.exitCode = 1; });
    worker.postMessage({ id: 1, action: 'importCollection', payload: root });
  }
}
