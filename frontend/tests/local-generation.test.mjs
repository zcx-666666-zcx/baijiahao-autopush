import { test } from 'node:test'
import assert from 'node:assert/strict'
import { localGenerationInput } from '../src/localGeneration.ts'

test('uses local exhibition facts and ordered images without a cloud exhibition id', () => {
  const exhibition = { id: 'local-1', name: '展会', city: '北京', venue: '展馆', asset_refs: [
    { asset_id: 's1', role: 'scene' }, { asset_id: 'c1', role: 'contact' },
    { asset_id: 's2', role: 'scene' }, { asset_id: 's3', role: 'scene' },
  ] }
  const result = localGenerationInput({ topic: '', facts: '补充信息', style: '简洁', exhibition }, ['s1', 'c1', 's2', 's3'])
  assert.equal(result.payload.topic, '展会')
  assert.match(result.payload.facts, /城市：北京/)
  assert.match(result.payload.facts, /补充信息/)
  assert.equal('exhibition_id' in result.payload, false)
  assert.deepEqual(result.imageSlots, ['s1', 'c1', 's2', 's3'])
})

test('requires all four available images before selecting them automatically', () => {
  const exhibition = { id: 'local-1', name: '展会', asset_refs: [
    { asset_id: 's1', role: 'scene' }, { asset_id: 'c1', role: 'contact' }, { asset_id: 's2', role: 'scene' }, { asset_id: 's3', role: 'scene' },
  ] }
  assert.deepEqual(localGenerationInput({ topic: '', facts: '', style: '', exhibition }, ['s1', 'c1', 's2']).imageSlots, [])
})

test('does not reuse the same image for multiple positions', () => {
  const exhibition = { id: 'local-1', name: '展会', asset_refs: [
    { asset_id: 's1', role: 'scene' }, { asset_id: 's1', role: 'scene' },
    { asset_id: 's2', role: 'scene' }, { asset_id: 'c1', role: 'contact' },
  ] }
  assert.deepEqual(localGenerationInput({ topic: '', facts: '', style: '', exhibition }, ['s1', 's2', 'c1']).imageSlots, [])
})
