'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseAddress } = require('../address.cjs');

test('accepts web addresses and searches plain words', () => {
  assert.equal(parseAddress('example.com/path'), 'https://example.com/path');
  assert.equal(parseAddress('https://example.org/a?q=1'), 'https://example.org/a?q=1');
  assert.equal(parseAddress('展会 2027'), 'https://www.baidu.com/s?wd=%E5%B1%95%E4%BC%9A%202027');
  assert.equal(parseAddress('localhost:3000'), 'http://localhost:3000/');
});

test('rejects privileged, credential-bearing and excessively long addresses', () => {
  for (const input of ['file:///etc/passwd', 'javascript:alert(1)', 'https://user:pass@example.com', 'x'.repeat(4097)]) {
    assert.throws(() => parseAddress(input));
  }
});
