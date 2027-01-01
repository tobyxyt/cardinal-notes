import test from 'node:test'
import assert from 'node:assert/strict'
import { reconcile, dominates } from '../src/sync/merge.ts'
const card = { name: 'A', parent: null, paper: '{}', objects: [['a', '1']] }
const row = (data, n = 1) => ({ 'card:x': { v: { w: n }, data } })
const local = (data) => (data ? { 'card:x': data } : {})
const run = (a, b, base = row(card), choices) => reconcile(base, local(a), row(b, 2), 'i', choices)
test('first union, unknown ancestry and replay', () => {
  assert.equal(run(card, card, {}).conflicts.length, 0)
  assert.equal(run({ ...card, name: 'X' }, card, {}).conflicts.length, 1)
  const first = reconcile({}, local(card), {}, 'i')
  assert.deepEqual(reconcile(first.changes, local(card), first.changes, 'i').changes, {})
  assert.deepEqual(run(null, card, {}).output, local(card))
  assert.equal(run(card, null, {}).conflicts.length, 1)
})
test('independent edits merge while competing object order changes do not', () => {
  const many = {
    ...card,
    objects: [
      ['a', '1'],
      ['b', '2'],
      ['c', '3'],
    ],
  }
  const x = {
    ...many,
    objects: [
      ['b', '2'],
      ['c', '3'],
    ],
  }
  const y = {
    ...many,
    objects: [
      ['a', '1'],
      ['b', '4'],
      ['c', '3'],
    ],
  }
  assert.deepEqual(run(x, y, row(many)).output['card:x'].objects, [
    ['b', '4'],
    ['c', '3'],
  ])
  const [a, b, c] = many.objects
  assert.equal(run({ ...many, objects: [b, a, c] }, { ...many, objects: [c, b, a] }, row(many)).conflicts.length, 1)
})
test('rename and move can merge, different moves cannot', () => {
  const moved = { ...card, parent: 'folder' }
  assert.deepEqual(run(moved, { ...card, name: 'new' }).output, local({ ...moved, name: 'new' }))
  assert.equal(run(moved, { ...card, parent: 'other' }).conflicts.length, 1)
})
test('concurrent strokes and independent metadata', () => {
  const a = { ...card, name: 'B', objects: [...card.objects, ['b', '2']] }
  const b = { ...card, parent: 'folder', objects: [...card.objects, ['c', '3']] }
  const result = run(a, b)
  assert.deepEqual(result.output, local({ ...a, parent: 'folder', objects: [...b.objects, ['b', '2']] }))
  assert.ok(dominates(result.changes['card:x'].v, { w: 2, i: 1 }))
})
test('delete vs edit and conflicting object edits require explicit resolution', () => {
  const a = { ...card, objects: [['a', '2']] },
    b = { ...card, objects: [['a', '3']] }
  for (const [x, y] of [
    [a, b],
    [null, b],
    [a, null],
    [{ ...card, objects: [] }, b],
  ]) {
    const [conflict] = run(x, y).conflicts
    assert.ok(conflict)
    assert.deepEqual(run(x, y, row(card), new Map([[conflict.signature, 'remote']])).output, local(y))
  }
  const both = run(a, b, row(card), new Map([[run(a, b).conflicts[0].signature, 'both']]))
  assert.equal(Object.keys(both.output).length, 2)
  assert.deepEqual(run(null, null).changes, {})
})
test('tombstone, rollback and stale decisions', () => {
  assert.equal(reconcile(row(card), {}, row(card), 'i', new Map(), new Set()).conflicts.length, 1)
  assert.equal(
    reconcile(row(card), {}, row(card), 'i', new Map(), new Set(['card:x'])).changes['card:x'].data,
    null,
  )
  assert.equal(reconcile(row(card), {}, row(card), 'i').changes['card:x'].data, null)
  assert.throws(() => reconcile(row(card, 3), {}, row(card), 'i'))
  const a = { ...card, name: 'B' },
    b = { ...card, name: 'C' }
  const choice = new Map([[run(a, b).conflicts[0].signature, 'local']])
  assert.equal(run({ ...a, name: 'D' }, b, row(card), choice).conflicts.length, 1)
})
