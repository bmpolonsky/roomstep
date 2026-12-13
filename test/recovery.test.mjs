import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Session, http, invitations, json, token } from '../dist/index.js'
import { tableModel } from '../dist/table.js'
import { setup, party, pair, counter, start } from './harness.mjs'
const eq = assert.deepStrictEqual

test('only the public table projection is allowed in shared frames', async (t) => {
  const { a, link } = await party(t)
  const bad = { ...a.state, gmNotes: 'restricted' }
  assert.throws(() => tableModel.encode(bad), /invalid-table/)
  await assert.rejects(
    link('u0')({
      action: 'sync',
      ...a.member,
      game: tableModel.game,
      instance: a.instance,
      epoch: 1,
      cursor: { seq: 0, tick: 0 },
      ops: [],
      checkpoint: bad,
    }),
    /invalid-frame/,
  )
  const badToken = structuredClone(a.state)
  badToken.tokens[0].hidden = true
  assert.throws(() => tableModel.encode(badToken), /invalid-table/)
})

test('join races only award one seat to one user', async (t) => {
  const env = setup()
  t.after(() => env.store.close())
  const i = invitations('master', ['guest'])
  const a = env.client('a', i.owner)
  await a.create(start(), i.seats)
  const race = await Promise.allSettled(['b', 'c'].map((u) => env.client(u, i.guests[0]).sync()))
  eq(race.filter((r) => r.status === 'fulfilled').length, 1)
  eq(race.filter((r) => r.status === 'rejected')[0].reason.code, 'not-member')
})

test('new checkpoint behind a healthy cursor replays the committed tail', async (t) => {
  const { a, b } = await pair(t)
  a.send(2)
  await a.sync({ steps: 2 })
  await b.sync()
  b.send(4)
  await b.sync()
  b.state.total = 999
  await a.sync({ checkpoint: true })
  await b.sync()
  eq(b.state, a.state)
  eq(b.state.total, 6)
  eq(b.status.repaired, 1)
})
test('an unchanged state can still compact rejected operations', async (t) => {
  const env = setup()
  t.after(() => env.store.close())
  const model = { ...counter, apply() {} }
  const i = invitations('one', [])
  const a = env.client('a', i.owner, model)
  await a.create(start(), i.seats)
  a.send(1)
  await a.sync()
  await a.sync({ checkpoint: true })
  const b = env.client('a', i.owner, model)
  await b.sync()
  eq(b.status.seq, 1)
  eq(b.state, start())
})
test('creation retry after response loss returns the original room', async (t) => {
  const env = setup()
  t.after(() => env.store.close())
  const i = invitations('a', ['b'])
  let first = true
  const a = new Session(
    counter,
    async (req) => {
      const res = await env.link('a')(req)
      if (first) {
        first = false
        throw Error('lost')
      }
      return res
    },
    i.owner,
  )
  await assert.rejects(a.create(start(), i.seats), /lost/)
  await a.create(start(), i.seats)
  eq(a.status.epoch, 1)
  eq(env.store.db.prepare('select count(*) n from rl_rooms').get().n, 1)
})

test('automatic pump retries an interrupted request without a second entry', async (t) => {
  const { b, link, a } = await pair(t)
  let calls = 0,
    errors = 0
  const client = new Session(
    counter,
    async (req, signal) => {
      const result = await link('u1')(req, signal)
      if (!calls++) throw Error('wire lost')
      return result
    },
    b.member,
  )
  t.after(() => client.close())
  client.send(8, 'offline')
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('timed out')), 3000)
    client.run({
      intervalMs: 50,
      onUpdate: () => {
        clearTimeout(timeout)
        client.close()
        resolve()
      },
      onError: () => errors++,
    })
  })
  eq(errors, 1)
  eq(calls, 2)
  eq(client.pending, [])
  await a.sync()
  eq(a.state.total, 8)
  eq(a.status.seq, 1)
})
test('failed frame verification is recoverable, no invalid local state exposed', async (t) => {
  const { link, b } = await pair(t)
  let once = true
  const client = new Session(
    counter,
    async (req) => {
      const report = await link('u1')(req)
      if (once) {
        once = false
        report.frame.state.total = -1
      }
      return report
    },
    b.member,
  )
  await assert.rejects(client.sync(), /corrupt-frame/)
  assert.throws(() => client.state, /not-ready/)
  await client.sync()
  eq(client.state, start())
})
test('network helper refuses cleartext remote URLs and sends the current access token', async () => {
  assert.throws(
    () => http({ url: 'http://example.com', accessToken: async () => undefined }),
    /https-required/,
  )
  let id = 0
  const observed = []
  const call = http({
    url: 'https://example.com',
    accessToken: async () => String(++id),
    fetch: async (_, init) => {
      observed.push(init.headers.authorization)
      return Response.json({})
    },
  })
  await call({})
  await call({})
  eq(observed, ['Bearer 1', 'Bearer 2'])
  eq(json({ z: 1, x: { b: 2, a: 1 } }), json({ x: { a: 1, b: 2 }, z: 1 }))
  const msg = { id: token() }
  msg.self = msg
  assert.throws(() => json(msg), /too-deep/)
})

test('event-only rooms slow down when idle and a local action wakes the next poll', async (t) => {
  const { b, link } = await party(t)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  let count = 0
  const c = new Session(tableModel, link('u1'), b.member)
  t.after(() => c.close())
  const flush = () => new Promise((resolve) => setImmediate(resolve))
  let pending
  function update() {
    return new Promise((resolve) => {
      pending = resolve
    })
  }
  let next = update()
  c.run({
    intervalMs: 1000,
    idleMs: 2400,
    onUpdate() {
      count++
      pending()
    },
  })
  await next
  for (let i = 0; i < 10; i++) {
    next = update()
    t.mock.timers.tick(1000)
    await next
  }
  t.mock.timers.tick(1500)
  await flush()
  eq(count, 11)
  next = update()
  c.send({ type: 'set', actorId: 'hero', track: 'hope', value: 1, revision: 0 })
  t.mock.timers.tick(0)
  await next
  eq(c.state.actors[0].hope.value, 1)
  eq(count, 12)
  c.close()
})
