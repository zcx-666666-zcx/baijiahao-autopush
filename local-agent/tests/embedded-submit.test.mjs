import { test } from 'node:test';
import assert from 'node:assert/strict';
import { submitPreparedArticle } from '../embedded-submit.mjs';

function harness() {
  const events = [];
  const page = { targetId: 'target-1', url: async () => 'https://baijiahao.baidu.com/builder/rc/clue',
    evaluate: async () => ({ title: '文章', x: 100, y: 120, ready: true }) };
  const options = { page, article: { title: '文章' }, assertContext: async () => events.push('context'),
    beforeSubmit: async () => events.push('intent'),
    sealForSubmit: async () => { events.push('click'); return { dispatched: true }; },
    pause: async () => {} };
  return { options, events };
}

test('records submission intent before dispatching exactly once and confirms success URL', async () => {
  const { options, events } = harness();
  const result = await submitPreparedArticle(options);
  assert.equal(result.state, 'confirmed');
  assert.ok(events.indexOf('intent') < events.indexOf('click'));
  assert.equal(events.filter(event => event === 'click').length, 1);
});

test('never dispatches if intent recording fails', async () => {
  const { options, events } = harness();
  options.beforeSubmit = async () => { throw new Error('cannot persist'); };
  await assert.rejects(submitPreparedArticle(options));
  assert.equal(events.includes('click'), false);
});

test('unconfirmed or failed dispatch is unknown and never repeated', async () => {
  const { options, events } = harness();
  options.sealForSubmit = async () => { events.push('click'); throw new Error('connection lost'); };
  const result = await submitPreparedArticle(options);
  assert.equal(result.state, 'unknown');
  assert.equal(events.filter(event => event === 'click').length, 1);
});

test('rejects mismatch before recording intent', async () => {
  const { options, events } = harness();
  options.article.title = '另一篇';
  await assert.rejects(submitPreparedArticle(options));
  assert.equal(events.includes('intent'), false);
});

test('resolves a lazy page target before validating it', async () => {
  const { options } = harness();
  let target;
  options.page = { get targetId() { return target; },
    evaluate: async () => { target = 'target-1'; return { title: '文章', x: 100, y: 120, ready: true }; },
    url: async () => 'https://baijiahao.baidu.com/builder/rc/clue' };
  assert.equal((await submitPreparedArticle(options)).state, 'confirmed');
});
