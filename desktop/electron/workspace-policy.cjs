'use strict';

const MIB = 1024 * 1024;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const IMPORT_ROUTES = new Set(['/api/import/preview', '/api/import/commit']);

function apiRequestPolicy(method, pathname) {
  const allowed = METHODS.has(method) && typeof pathname === 'string' &&
    pathname.startsWith('/api/') && !/%2f|%5c|%2e/i.test(pathname);
  return { allowed, limit: method === 'POST' && IMPORT_ROUTES.has(pathname) ? 101 * MIB : 12 * MIB };
}

async function readLimitedBody(request, limit) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > limit) return { tooLarge: true };
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return { tooLarge: true };
    }
    chunks.push(Buffer.from(value));
  }
  return { tooLarge: false, body: Buffer.concat(chunks, size) };
}

module.exports = { apiRequestPolicy, readLimitedBody };
