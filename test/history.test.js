import { test } from 'node:test'
import assert from 'node:assert/strict'

import { COMPACT_CHECKPOINT, scanHistory, indexRefreshReason } from '../lib/history.js'

const KIND = 'persistent-memory'
const index = (digest, dir = '/mem/') => ({ role: 'user', source: { kind: KIND, form: 'instructions', baseline: true, dir, digest } })
const checkpoint = (id) => ({ role: 'user', id: `m-${id}`, source: { kind: COMPACT_CHECKPOINT, compactionId: id } })
const typed = { role: 'user', source: { kind: 'user' } }
const reply = { role: 'assistant' }
const state = (over = {}) => ({ dir: '/mem/', injected: true, checkpoints: new Set(), ...over })
const none = new Set()

test('scanning finds the newest injected index copy and the compaction checkpoints', () => {
  const { visible, checkpoints } = scanHistory([checkpoint('c1'), index('old'), typed, reply, index('new'), reply, checkpoint('c2')], [], KIND)
  assert.equal(visible.digest, 'new')
  assert.deepEqual([...checkpoints].sort(), ['c1', 'c2'])
})

test('a copy in the incoming batch is newer than any in the history; only user messages count', () => {
  assert.equal(scanHistory([index('old')], [index('batch')], KIND).visible.digest, 'batch')
  const impostor = { role: 'assistant', source: { kind: KIND, form: 'instructions', digest: 'x' } }
  const ghost = { role: 'assistant', source: { kind: COMPACT_CHECKPOINT, compactionId: 'g' } }
  const scanned = scanHistory([impostor, ghost], [], KIND)
  assert.equal(scanned.visible, undefined)
  assert.equal(scanned.checkpoints.size, 0)
  // a checkpoint that carries no compaction id is still told apart, by its message id
  assert.deepEqual([...scanHistory([{ role: 'user', id: 'm9', source: { kind: COMPACT_CHECKPOINT } }], [], KIND).checkpoints], ['m9'])
})

test('the index is loaded at the first look and when the memory folder changes', () => {
  assert.equal(indexRefreshReason({ state: undefined, dir: '/mem/', visible: undefined, checkpoints: none }), 'session-start')
  assert.equal(indexRefreshReason({ state: state(), dir: '/other/', visible: { dir: '/mem/' }, checkpoints: none }), 'folder-changed')
})

test('a copy that compaction hid is loaded again', () => {
  assert.equal(indexRefreshReason({ state: state({ injected: true }), dir: '/mem/', visible: undefined, checkpoints: new Set(['c1']) }), 'compacted')
  assert.equal(indexRefreshReason({ state: state({ injected: true }), dir: '/mem/', visible: undefined, checkpoints: none }), 'compacted')
})

test('a copy that is still in the conversation is left alone, compaction or not', () => {
  assert.equal(indexRefreshReason({ state: state({ injected: true }), dir: '/mem/', visible: { dir: '/mem/' }, checkpoints: new Set(['c1']) }), undefined)
})

test('a session that began without an index loads one after its first compaction, and after each later one', () => {
  const began = state({ injected: false })
  // nothing has happened yet: no work, no reload on every step
  assert.equal(indexRefreshReason({ state: began, dir: '/mem/', visible: undefined, checkpoints: none }), undefined)
  // the conversation was condensed since the last look
  assert.equal(indexRefreshReason({ state: began, dir: '/mem/', visible: undefined, checkpoints: new Set(['c1']) }), 'compacted')
  // having looked once, the same checkpoint is not new again; a later compaction is
  const looked = state({ injected: false, checkpoints: new Set(['c1']) })
  assert.equal(indexRefreshReason({ state: looked, dir: '/mem/', visible: undefined, checkpoints: new Set(['c1']) }), undefined)
  assert.equal(indexRefreshReason({ state: looked, dir: '/mem/', visible: undefined, checkpoints: new Set(['c2']) }), 'compacted')
})

test('compactions that were already in the history when the session was first seen are not new', () => {
  // the first look records the checkpoints it finds (index.js stores them with the state)
  const seen = scanHistory([checkpoint('old'), typed, reply], [], KIND).checkpoints
  const afterFirstLook = state({ injected: false, checkpoints: seen })
  assert.equal(indexRefreshReason({ state: afterFirstLook, dir: '/mem/', visible: undefined, checkpoints: scanHistory([checkpoint('old'), typed, reply, typed], [], KIND).checkpoints }), undefined)
})
