'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { apiRequestPolicy, readLimitedBody } = require('../workspace-policy.cjs');

const MB = 1024 * 1024;

test('model configuration allows PUT and normal APIs keep a 12 MiB limit', () => {
  assert.deepEqual(apiRequestPolicy('PUT', '/api/generation/model-config'), { allowed: true, limit: 12 * MB });
  assert.deepEqual(apiRequestPolicy('POST', '/api/assets'), { allowed: true, limit: 12 * MB });
  assert.deepEqual(apiRequestPolicy('PUT', '/api/import/preview'), { allowed: true, limit: 12 * MB });
});

test('only exact import POST routes get the larger bounded limit', () => {
  assert.deepEqual(apiRequestPolicy('POST', '/api/import/preview'), { allowed: true, limit: 101 * MB });
  assert.deepEqual(apiRequestPolicy('POST', '/api/import/commit'), { allowed: true, limit: 101 * MB });
  for (const path of ['/api/import/preview/extra', '/api/import/commit-other', '/api/import%2fpreview', '/api/import/../assets']) {
    assert.notEqual(apiRequestPolicy('POST', path).limit, 101 * MB);
  }
});

test('unsupported methods and encoded traversal are denied', () => {
  assert.equal(apiRequestPolicy('CONNECT', '/api/assets').allowed, false);
  assert.equal(apiRequestPolicy('POST', '/api/%2e%2e/assets').allowed, false);
  assert.equal(apiRequestPolicy('POST', '/api/assets%5cfoo').allowed, false);
});

test('body reader enforces declared and streamed size limits', async () => {
  let read = false;
  const declared = { headers: new Headers({ 'content-length': '5' }), body: { getReader() { read = true; throw new Error('must not read'); } } };
  assert.equal((await readLimitedBody(declared, 4)).tooLarge, true);
  assert.equal(read, false);

  let cancelled = false;
  const streamed = { headers: new Headers(), body: new ReadableStream({
    start(controller) { controller.enqueue(Uint8Array.of(1, 2, 3)); controller.enqueue(Uint8Array.of(4, 5)); },
    cancel() { cancelled = true; },
  }) };
  assert.equal((await readLimitedBody(streamed, 4)).tooLarge, true);
  assert.equal(cancelled, true);

  const valid = { headers: new Headers(), body: new ReadableStream({
    start(controller) { controller.enqueue(Uint8Array.of(1, 2)); controller.close(); },
  }) };
  assert.deepEqual(await readLimitedBody(valid, 4), { tooLarge: false, body: Buffer.from([1, 2]) });
});
