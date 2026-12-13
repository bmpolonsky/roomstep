import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LEASE } from '../dist/index.js'
import { tableModel } from '../dist/table.js'
import { party } from './harness.mjs'
const set = (value, rev = 0, track = 'hope') => ({
  type: 'set',
  actorId: 'hero',
  track,
  value,
  revision: rev,
})
const move = (x, revision = 0) => ({
  type: 'move',
  sceneId: 'village',
  tokenId: 'chess',
  actorId: 'hero',
  x,
  y: 8,
  revision,
})
const roll = { type: 'roll', actorId: 'hero', hope: 9, fear: 3 }
const eq = assert.deepStrictEqual

test('concurrent moves resolve once, unrelated tracks do not block each other', async (t) => {
  const { a, b, c } = await party(t)
  a.send(move(18))
  b.send(move(72))
  a.send(set(5))
  b.send(set(4, 0, 'stress'))
  await Promise.all([a.sync(), b.sync()])
  await Promise.all([a.sync(), b.sync(), c.sync()])
  eq(a.state, b.state)
  eq(a.state, c.state)
  eq(a.state.tokens[0].revision, 1)
  eq(a.state.actors[0].hope.value, 5)
  eq(a.state.actors[0].stress.value, 4)
  eq(a.state.recent.filter((r) => r.result === 'stale').length, 1)
})
test('forged ownership, unrelated character and protected fields are ignored', async (t) => {
  const { a, b, c } = await party(t)
  c.send(set(1))
  c.send(move(55))
  b.send(set(99))
  assert.throws(() => c.send({ ...move(12), seat: 'gm' }), /invalid-command/)
  assert.throws(() => c.send({ ...set(3), track: '__proto__' }), /invalid-command/)
  await c.sync()
  await b.sync()
  await a.sync()
  eq(
    a.state.recent.map((r) => r.result),
    ['forbidden', 'forbidden', 'invalid'],
  )
  eq(a.state.actors[0].hope.revision, 0)
  eq(a.state.tokens[0].x, 1)
})
test('a host timeout never grants a player GM privileges', async (t) => {
  const { a, b, timer, client, invites } = await party(t)
  timer.now += LEASE + 2
  eq((await b.sync()).mine, false)
  const forbidden = b.send(roll)
  await assert.rejects(b.sync(), /forbidden-command/)
  b.discard(forbidden)
  const tab = client('u0', invites.owner, tableModel)
  await tab.sync()
  eq((await tab.sync()).mine, true)
  tab.send({ type: 'control', actorId: 'hero', seat: 'hero2' })
  await tab.sync()
  b.send(set(0))
  await b.sync()
  eq(b.state.recent.at(-1).result, 'forbidden')
  await a.sync()
  eq(a.status.mine, false)
})
test('a resolved roll is not rerolled or repeated on retry, even after compaction', async (t) => {
  const { a, b, c } = await party(t)
  a.send(roll, 'roll-1')
  await a.sync()
  await a.sync({ checkpoint: true })
  a.send(roll, 'roll-1')
  await a.sync()
  await b.sync()
  await c.sync()
  eq(b.state.rolls, [{ id: 'roll-1', actorId: 'hero', hope: 9, fear: 3 }])
  eq(a.state, b.state)
  eq(a.state, c.state)
})
