'use strict';
const net = require('node:net');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const OPERATIONS = new Set(['listTabs', 'snapshot', 'navigate', 'click', 'fill']);
const LIMIT = 64 * 1024;

async function startLocalChannel({ directory, controller }) {
  const token = randomBytes(32).toString('hex');
  const id = randomBytes(16).toString('hex');
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\bjh-agent-${id}` : `/tmp/bjh-agent-${id}.sock`;
  const metadata = path.join(directory, 'agent-connection.json');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const server = net.createServer(socket => {
    let input = '';
    socket.setTimeout(15000, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', async data => {
      input += data.toString('utf8');
      if (Buffer.byteLength(input) > LIMIT) return socket.destroy();
      if (!input.includes('\n')) return;
      socket.pause();
      try {
        const req = JSON.parse(input.slice(0, input.indexOf('\n')));
        const candidate = typeof req.token === 'string' ? Buffer.from(req.token) : Buffer.alloc(0);
        const expected = Buffer.from(token);
        if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) throw new Error('Authentication failed');
        if (!OPERATIONS.has(req.operation) || typeof controller[req.operation] !== 'function' || !Array.isArray(req.args)) throw new Error('Unsupported operation');
        const result = await controller[req.operation](...req.args);
        socket.end(JSON.stringify({ ok: true, result }) + '\n');
      } catch (error) { socket.end(JSON.stringify({ ok: false, error: String(error.message || 'Request failed') }) + '\n'); }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); });
  if (process.platform !== 'win32') await fs.chmod(endpoint, 0o600);
  await fs.writeFile(metadata, JSON.stringify({ endpoint, token }), { mode: 0o600 });
  return { async close() {
    await new Promise(resolve => server.close(resolve));
    try { const current = JSON.parse(await fs.readFile(metadata, 'utf8')); if (current.endpoint === endpoint) await fs.rm(metadata); } catch {}
    if (process.platform !== 'win32') await fs.rm(endpoint, { force: true });
  } };
}

async function request({ directory, operation, args = [], overrideToken }) {
  const info = JSON.parse(await fs.readFile(path.join(directory, 'agent-connection.json'), 'utf8'));
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(info.endpoint);
    let output = '';
    socket.setTimeout(15000, () => socket.destroy(new Error('Request timed out')));
    socket.on('error', reject);
    socket.on('connect', () => socket.write(JSON.stringify({ token: overrideToken ?? info.token, operation, args }) + '\n'));
    socket.on('data', data => { output += data.toString('utf8'); if (Buffer.byteLength(output) > 4 * 1024 * 1024) socket.destroy(new Error('Response too large')); });
    socket.on('end', () => { try { const value = JSON.parse(output); value.ok ? resolve(value.result) : reject(new Error(value.error)); } catch (e) { reject(e); } });
  });
}
module.exports = { startLocalChannel, request };
