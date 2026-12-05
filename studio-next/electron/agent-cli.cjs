'use strict';

const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');

async function main() {
  const [metadata, action, tabId, snapshotId, ref, value] = process.argv.slice(2);
  if (!metadata || !path.isAbsolute(metadata) || !['list', 'snapshot', 'navigate', 'click', 'fill', 'scroll'].includes(action)) throw new Error('用法：node agent-cli.cjs <接入文件绝对路径> <list|snapshot|navigate|click|fill|scroll> [参数]');
  const info = JSON.parse(await fs.readFile(metadata, 'utf8'));
  if (info.version !== 1 || typeof info.endpoint !== 'string' || !/^[a-f0-9]{64}$/.test(info.token || '')) throw new Error('接入文件无效');
  const request = { token: info.token, action };
  if (action !== 'list') request.tabId = tabId;
  if (action === 'navigate') request.url = snapshotId;
  if (action === 'scroll') { request.direction = snapshotId; request.pixels = Number(ref); }
  if (action === 'click' || action === 'fill') { request.snapshotId = snapshotId; request.ref = Number(ref); }
  if (action === 'fill') request.value = value;
  const reply = await new Promise((resolve, reject) => {
    const socket = net.createConnection(info.endpoint);
    let buffer = '';
    socket.setTimeout(18000, () => socket.destroy(new Error('连接超时；操作结果可能未知')));
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 2 * 1024 * 1024) { socket.destroy(new Error('返回内容过大')); return; }
      if (buffer.includes('\n')) { socket.end(); try { resolve(JSON.parse(buffer.slice(0, buffer.indexOf('\n')))); } catch { reject(new Error('返回格式无效')); } }
    });
    socket.on('error', reject);
    socket.on('end', () => { if (!buffer.includes('\n')) reject(new Error('连接已关闭；操作结果可能未知')); });
  });
  if (!reply.ok) throw new Error(reply.error || '操作失败');
  process.stdout.write(`${JSON.stringify(reply.value, null, 2)}\n`);
}
main().catch(error => { process.stderr.write(`${error.message || '操作失败'}\n`); process.exitCode = 1; });
