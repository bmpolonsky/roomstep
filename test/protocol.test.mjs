import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Session, LEASE, PAGE, invitations, token, json } from '../dist/index.js'
import { setup, pair, counter, start } from './harness.mjs'
const eq = assert.deepStrictEqual

test('simultaneous commands have one order and a shared, sparse clock', async (t) => {
  const { a, b, c, store } = await pair(t)
  for (const s of [b, a, c]) s.send(1, 'same-id')
  await Promise.all([b.sync(), a.sync({ steps: 5 }), c.sync()])
  await a.sync({ steps: 5 })
  await Promise.all([b.sync(), c.sync()])
  eq(a.state, b.state)
  eq(b.state, c.state)
  eq(a.state.total, 3)
  eq(a.state.elapsed, 10)
  eq(
    a.state.order.map((e) => e[0]),
    [1, 2, 3],
  )
  eq(store.db.prepare('select count(*) n from rl_events').get().n, 3)
  eq((await b.sync({ steps: 20 })).tick, 10)
})
test('lost ACK, checkpoint compaction, reload and retry of same intent', async (t) => {
  const { a, b, link, invites, store } = await pair(t)
  const out = new Map()
  const persistence = {
    partition: 'u1',
    store: { getItem: (k) => out.get(k), setItem: (k, v) => out.set(k, v) },
  }
  const submit = link('u1')
  const unreliable = new Session(
    counter,
    async (m) => {
      await submit(m)
      throw Error('offline')
    },
    invites.guests[0],
    persistence,
  )
  unreliable.send(5, 'request-42')
  await assert.rejects(unreliable.sync(), /offline/)
  eq(unreliable.pending, ['request-42'])
  await a.sync({ steps: 3 })
  await a.sync({ checkpoint: true })
  eq(store.db.prepare('select payload from rl_events').get().payload, null)
  const reload = new Session(counter, submit, invites.guests[0], persistence)
  await reload.sync()
  eq(reload.pending, [])
  eq(reload.state, a.state)
  eq(reload.state.total, 5)
  await b.sync()
  eq(b.state, reload.state)
  reload.send(1, 'new-op')
  reload.send(6, 'request-42')
  await assert.rejects(reload.sync(), /id-reused/)
  await a.sync()
  eq(a.state.total, 5) // rollback the entire failed batch
  reload.discard('request-42')
  await reload.sync()
  eq(reload.state.total, 6)
})
test('host loss, simultaneous takeover, returning stale tab cannot tick or publish', async (t) => {
  const { a, b, c, timer, link, invites } = await pair(t)
  a.send(3)
  await a.sync({ steps: 4 })
  await b.sync()
  await c.sync()
  timer.now += LEASE + 1
  const winners = (await Promise.all([b.sync(), c.sync()])).filter((x) => x.mine)
  eq(winners.length, 1)
  const winner = b.status.mine ? b : c
  eq(winner.status.epoch, 2)
  await winner.sync({ steps: 2 })
  a.state.total = -100
  await a.sync({ steps: 10, checkpoint: true })
  eq(a.status.mine, false)
  eq(a.status.tick, 6)
  const observer = new Session(counter, link('u0'), invites.owner)
  await observer.sync()
  eq(observer.state, winner.state)
  await a.sync({ reload: true })
  eq(a.state, winner.state)
})
test('behind client must catch up before acquiring expired lease', async (t) => {
  const { a, b, timer } = await pair(t)
  a.send(5)
  await a.sync({ steps: 4 })
  timer.now += LEASE + 5
  const first = await b.sync()
  eq(first.mine, false)
  eq(first.caughtUp, true)
  eq(b.state, a.state)
  eq((await b.sync()).mine, true)
})
test('lost clock ACK does not double advance on retry', async (t) => {
  const env = setup()
  t.after(() => env.store.close())
  const invite = invitations('one', [])
  const transport = env.link('u0')
  let drop = true
  const a = new Session(
    counter,
    async (msg) => {
      const r = await transport(msg)
      if (msg.action === 'sync' && drop) {
        drop = false
        throw Error('response lost')
      }
      return r
    },
    invite.owner,
  )
  await a.create(start(), {})
  await assert.rejects(a.sync({ steps: 7 }), /response lost/)
  await a.sync({ steps: 7 })
  eq(a.status.tick, 7)
})
test('same user two tabs have one clock lease and fixed owner never migrates', async (t) => {
  const { a, b, client, invites, timer } = await pair(t, 'fixed')
  const tab = client('u0', invites.owner)
  await tab.sync()
  eq(tab.status.mine, false)
  timer.now += LEASE + 1
  eq((await b.sync()).mine, false)
  eq((await tab.sync()).mine, true)
  eq((await a.sync({ steps: 3 })).tick, 0)
})
test('partial pages do not simulate past outstanding events', async (t) => {
  const { a, b } = await pair(t)
  for (let i = 0; i < PAGE + 4; i++) a.send(i + 1)
  while (a.pending.length) await a.sync({ steps: 2 })
  await a.sync({ steps: 7 })
  const first = await b.sync()
  eq(first.seq, PAGE)
  eq(first.caughtUp, false)
  assert.ok(first.tick < a.status.tick)
  await b.sync()
  eq(b.status.caughtUp, true)
  eq(a.state, b.state)
})
test('client serializes concurrent syncs and keeps commands added in flight', async (t) => {
  const { a, b } = await pair(t)
  b.send(1)
  await Promise.all([
    b.sync(),
    Promise.resolve().then(() => {
      b.send(2)
      return b.sync()
    }),
    b.sync(),
  ])
  await a.sync()
  eq(a.state.total, 3)
  eq(b.state, a.state)
  eq(b.pending, [])
})
test('equal-cursor divergence is repaired at next leader proof', async (t) => {
  const { a, b } = await pair(t)
  a.send(6)
  await a.sync()
  await b.sync()
  b.state.total = 456
  await a.sync({ checkpoint: true })
  await b.sync()
  eq(b.status.repaired, 1)
  eq(b.state, a.state)
})
test('out-of-order response is discarded and next sync restores from checkpoint', async (t) => {
  const { a, b, link } = await pair(t)
  const send = link('u1')
  let corrupt = true
  const replica = new Session(
    counter,
    async (msg) => {
      const r = await send(msg)
      if (corrupt && r.entries.length > 0) {
        r.entries.shift()
        corrupt = false
      }
      return r
    },
    b.member,
  )
  await replica.sync()
  a.send(1)
  a.send(2)
  await a.sync()
  await assert.rejects(replica.sync(), /journal-gap/)
  assert.throws(() => replica.state, /not-ready/)
  await replica.sync()
  eq(replica.state, a.state)
})
test('invites are single-use, identities bound to seats and rooms', async (t) => {
  const env = setup()
  t.after(() => env.store.close())
  const i = invitations('master', ['bob', 'alice'])
  const a = env.client('u0', i.owner)
  await a.create(start(), i.seats)
  await assert.rejects(env.client('u1', i.owner).sync(), /not-member/)
  await assert.rejects(env.client('u1', { ...i.guests[0], invitation: 'wrong' }).sync(), /not-member/)
  await env.client('u1', i.guests[0]).sync()
  await assert.rejects(env.client('u1', i.guests[1]).sync(), /already-seated/)
  await assert.rejects(env.client('u2', i.guests[0]).sync(), /not-member/)
  await assert.rejects(env.client('u1', i.guests[0], { ...counter, game: 'v2' }).sync(), /incompatible-game/)
  await assert.rejects(env.client('u3', i.owner).create(start(), i.seats), /room-exists/)
  await assert.rejects(env.client('u2', { ...i.guests[0], room: token() }).sync(), /missing-room/)
})
test('HTTP boundaries enforce origin, content, auth and payload limits', async (t) => {
  const { serve, origin, a } = await pair(t)
  const call = (body, headers = {}, method = 'POST') =>
    serve(
      new Request('https://test.example', {
        method,
        headers: { origin, authorization: 'Bearer u0', 'content-type': 'application/json', ...headers },
        body,
      }),
    )
  const preflight = await call(undefined, {}, 'OPTIONS')
  eq(preflight.status, 204)
  eq(preflight.headers.get('access-control-allow-origin'), origin)
  eq((await call('{}', { origin: 'https://other.example' })).status, 403)
  eq((await call('{}', { authorization: 'Bearer reject' })).status, 401)
  eq((await call('{bad')).status, 400)
  eq((await call('{}', { 'content-type': 'text/plain' })).status, 415)
  eq((await call('x'.repeat(700000))).status, 413)
  eq((await call('null')).status, 400)
  assert.throws(() => a.send(1, 'bad id'), /bad-operation/)
  assert.throws(() => a.send('x'.repeat(4100)), /too-large/)
  assert.throws(() => json({ a: Infinity }), /invalid-json/)
})
test('restart server using same database and resume with no saved browser state', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roomstep-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'local.sqlite')
  const i = invitations('p0', ['p1'])
  let env = setup(file)
  const a = env.client('u0', i.owner)
  await a.create(start(), i.seats, 'migrate')
  a.send(10)
  await a.sync({ steps: 3 })
  await a.sync({ checkpoint: true })
  a.send(4)
  await a.sync({ steps: 2 })
  env.store.close()
  env = setup(file)
  try {
    const b = env.client('u1', i.guests[0])
    await b.sync()
    eq(a.state, b.state)
  } finally {
    env.store.close()
  }
})
test('expired rooms cannot be revived by a stale peer', async (t) => {
  const { b, timer } = await pair(t)
  timer.now += 86400001
  await assert.rejects(b.sync(), /expired/)
})
