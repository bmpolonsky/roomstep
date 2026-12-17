import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Session, invitations, MAX_BATCH } from '../dist/index.js'
import { handler } from '../dist/server.js'
import { setup, counter, start } from './harness.mjs'

const timeoutMs = 9500
const presence = (game) => game === counter.game ? {
  timeoutMs,
  allowWhilePaused: (_game, _owner, _seat, body) => body === -1,
} : undefined

async function duel(t, policy = presence, mode = 'migrate') {
  const env = setup(undefined, undefined, policy)
  t.after(() => env.store.close())
  const seats = invitations('a', ['b'])
  const a = env.client('alice', seats.owner)
  const b = env.client('bob', seats.guests[0])
  await a.create(start(), seats.seats, mode)
  assert.deepEqual(a.status.missing, ['b'])
  assert.equal(a.status.paused, true)
  assert.equal((await a.sync({ steps: 10 })).tick, 0)
  assert.equal((await b.sync()).paused, false)
  assert.equal((await a.sync({ steps: 10 })).tick, 0)
  await a.sync({ steps: 5 })
  await b.sync()
  assert.equal(a.status.tick, 5)
  return { ...env, a, b, seats }
}

for (const lost of ['a', 'b']) {
  test('seat ' + lost + ' times out at 9500ms, migration and reconnect preserve the frozen tick', async (t) => {
    const env = await duel(t)
    const { timer, store } = env
    const gone = env[lost], live = lost === 'a' ? env.b : env.a
    timer.now += 5000
    await live.sync()
    timer.now += 4499
    assert.equal((await live.sync()).paused, false)
    timer.now++
    live.send(10, 'move')
    const hold = await live.sync({ steps: 20 })
    assert.deepEqual(hold.missing, [lost])
    assert.equal(hold.mine, true)
    assert.equal(hold.epoch, lost === 'a' ? 2 : 1)
    assert.equal(hold.tick, 5)
    assert.deepEqual(hold.skipped, ['move'])
    assert.equal(hold.pending, 0)
    for (let i = 0; i < 30; i++) {
      timer.now += 4000
      await live.sync({ steps: 20, checkpoint: true })
    }
    assert.equal(live.state.elapsed, 5)
    assert.equal(store.db.prepare('select count(*) n from rl_events').get().n, 0)
    gone.send(30, 'old-input')
    const resumed = await gone.sync({ steps: 20 })
    assert.deepEqual(resumed.skipped, ['old-input'])
    assert.equal(resumed.paused, false)
    assert.equal((await live.sync({ steps: 20 })).tick, 5)
    live.send(1, 'fresh')
    await live.sync({ steps: 2 })
    await gone.sync()
    assert.equal(gone.state.elapsed, 7)
    assert.equal(gone.state.total, 1)
    assert.deepEqual(live.state, gone.state)
  })
}

test('negative receipts survive lost replies, compaction, a new session and manual retries', async (t) => {
  const { a, b, link, seats, timer, store } = await duel(t)
  const data = new Map()
  const persistence = {
    store: { getItem: (k) => data.get(k), setItem: (k, v) => data.set(k, v) },
    partition: 'bob',
  }
  let lose = false
  const submit = link('bob')
  const tab = new Session(counter, async (req) => {
    const reply = await submit(req)
    if (lose) throw Error('reply lost')
    return reply
  }, seats.guests[0], persistence)
  await tab.sync()
  timer.now += timeoutMs
  tab.send(6, 'drop')
  tab.send(-1, 'resign')
  lose = true
  await assert.rejects(tab.sync(), /reply lost/)
  tab.close()
  await a.sync()
  await a.sync({ checkpoint: true })
  assert.equal(a.state.total, -1)
  const restored = new Session(counter, submit, seats.guests[0], persistence)
  assert.deepEqual(restored.pending, ['drop', 'resign'])
  assert.deepEqual((await restored.sync()).skipped, ['drop'])
  assert.deepEqual(restored.pending, [])
  restored.send(6, 'drop')
  restored.send(-1, 'resign')
  assert.deepEqual((await restored.sync()).skipped, ['drop'])
  assert.equal(restored.status.seq, 1)
  b.send(7, 'drop')
  await assert.rejects(b.sync(), /id-reused/)
  assert.equal(store.db.prepare('select count(*) n from rl_paused_ops').get().n, 1)
  store.db.exec('delete from rl_rooms')
  for (const table of ['rl_presence', 'rl_paused_ops'])
    assert.equal(store.db.prepare('select count(*) n from ' + table).get().n, 0)
})

test('more than one batch of paused commands cannot leak across a resume', async (t) => {
  const { a, b, timer } = await duel(t)
  timer.now += timeoutMs
  await a.sync()
  for (let i = 0; i < MAX_BATCH * 2 + 1; i++) a.send(2)
  assert.equal((await a.sync()).skipped.length, MAX_BATCH)
  await b.sync()
  assert.equal((await a.sync()).skipped.length, MAX_BATCH)
  a.send(4)
  assert.equal((await a.sync()).skipped.length, 1)
  await b.sync()
  assert.equal(b.status.seq, 1)
  assert.equal(b.state.total, 4)
})

test('a returning guest fences a leader that missed the entire pause', async (t) => {
  const { a, b, timer } = await duel(t)
  timer.now += 5000
  await a.sync()
  a.send(12)
  timer.now += 4600
  await b.sync()
  const status = await a.sync({ steps: 20 })
  assert.equal(status.mine, true)
  assert.equal(status.paused, false)
  assert.equal(status.tick, 5)
  assert.equal(status.skipped.length, 1)
  await a.sync({ steps: 1 })
  assert.equal(a.status.tick, 6)
})

test('the server blocks raw clock updates during a hold and normal authorization still wins', async (t) => {
  const { a, timer, store } = await duel(t)
  const serve = handler({
    store, origins: [], presence,
    identify: async () => 'alice',
    gate: (_game, _owner, _seat, n) => n !== -1,
  })
  const post = (ops) => serve(new Request('https://local.invalid/', {
    method: 'POST',
    headers: { authorization: 'Bearer alice', 'content-type': 'application/json' },
    body: JSON.stringify({
      ...a.member, game: counter.game, instance: a.instance, action: 'sync',
      cursor: { seq: 0, tick: 5 }, epoch: 1, generation: 2, toTick: 25, ops,
    }),
  }))
  timer.now += 5000
  await a.sync()
  timer.now += 4500
  const reply = await (await post([{ id: 'move', body: 2, generation: 2 }])).json()
  assert.equal(reply.head.tick, 5)
  assert.equal(reply.mine, true)
  assert.equal(reply.receipts[0].skipped, 'paused')
  assert.equal((await post([{ id: 'resign', body: -1 }])).status, 403)
})

test('all invited seats count, and a fixed room keeps its original leader', async (t) => {
  const env = setup(undefined, undefined, presence)
  t.after(() => env.store.close())
  const members = invitations('a', ['c', 'b'])
  const [a, c, b] = [members.owner, ...members.guests].map((seat) => env.client(seat.seat, seat))
  await a.create(start(), members.seats)
  assert.deepEqual(a.status.missing, ['b', 'c'])
  await c.sync()
  assert.deepEqual((await a.sync()).missing, ['b'])
  await b.sync()
  await a.sync()
  env.timer.now += timeoutMs
  assert.deepEqual((await c.sync()).missing, ['a', 'b'])
  assert.equal(c.status.mine, false)
  await b.sync()
  await a.sync()
  assert.equal(a.status.mine, true)
  assert.equal(a.status.paused, false)
})

test('unselected games and event-only rooms do not need the presence tables', async (t) => {
  const env = setup(undefined, undefined, presence)
  t.after(() => env.store.close())
  env.store.db.exec('drop table rl_presence; drop table rl_paused_ops')
  for (const model of [{ ...counter, game: 'other' }, { ...counter, advance: undefined }]) {
    const room = invitations('a', ['absent'])
    const a = env.client('a', room.owner, model)
    await a.create(start(), room.seats)
    a.send(8)
    const status = await a.sync({ steps: model.advance ? 2 : 0 })
    assert.equal(status.paused, undefined)
    assert.equal(a.state.total, 8)
  }
})

test('heartbeat coalescing bounds writes and rejected IDs share the room storage cap', async (t) => {
  const { a, timer, store } = await duel(t, () => ({ timeoutMs, writeIntervalMs: 3000 }))
  const row = () => store.db.prepare("select seen, discarded from rl_presence where seat='a'").get()
  const first = row().seen
  timer.now += 2999
  await a.sync()
  assert.equal(row().seen, first)
  timer.now++
  await a.sync()
  assert.equal(row().seen, first + 3000)
  timer.now += 6500
  store.db.exec("update rl_presence set discarded=249999 where seat='a'")
  a.send(3, 'paused')
  a.send(4, 'over-limit')
  await assert.rejects(a.sync(), /room-full/)
  assert.equal(row().discarded, 249999)
  a.discard('over-limit')
  await a.sync()
  assert.equal(row().discarded, 250000)
  a.send(3, 'paused')
  assert.deepEqual((await a.sync()).skipped, ['paused'])
  assert.equal(row().discarded, 250000)
})

test('automatic pumping resumes with one fresh interval and no catch-up', async (t) => {
  const { a, b, timer } = await duel(t)
  t.after(() => a.close())
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: timer.now })
  let next = Promise.withResolvers()
  a.run({
    intervalMs: 200,
    stepMs: 50,
    onUpdate: (s) => next.resolve(s),
    onError: (e) => next.reject(e),
  })
  await next.promise
  async function advance(ms) {
    next = Promise.withResolvers()
    timer.now += ms
    t.mock.timers.tick(ms)
    return next.promise
  }
  await advance(5000)
  const frozen = (await advance(4500)).tick
  assert.equal(a.status.paused, true)
  for (let i = 0; i < 12; i++) assert.equal((await advance(5000)).tick, frozen)
  await b.sync()
  assert.equal((await advance(200)).tick, frozen)
  assert.equal(a.status.paused, false)
  assert.equal((await advance(200)).tick, frozen + 4)
})

test('steps queued together during a pause cannot advance a resumed room', async (t) => {
  const { a, b, timer } = await duel(t)
  timer.now += 5000
  await a.sync()
  timer.now += 4500
  const frozen = await a.sync()
  assert.equal(frozen.paused, true)
  await b.sync()
  // The first request observes the resume. The other two were already scheduled.
  const pending = Array.from({ length: 3 }, () => a.sync({ steps: 10 }))
  const results = await Promise.all(pending)
  assert.deepEqual(results.map((s) => s.tick), Array(3).fill(frozen.tick))
  assert.equal((await a.sync({ steps: 2 })).tick, frozen.tick + 2)
})

test('queued advances keep their original generation even if the clock owner missed the pause', async (t) => {
  const { a, b, timer } = await duel(t)
  timer.now += 5000
  await a.sync()
  timer.now += 4500
  await b.sync()
  assert.equal(a.status.paused, false)
  const frozen = a.status.tick
  await Promise.all([a.sync(), a.sync({ steps: 15 }), a.sync({ steps: 15 })])
  assert.equal(a.status.tick, frozen)
  await Promise.all([a.sync({ steps: 2 }), a.sync({ steps: 3 })])
  assert.equal(a.status.tick, frozen + 5)
})

test('an incompatible client cannot create a presence room or consume its invitation', async (t) => {
  const env = setup(undefined, undefined, presence)
  t.after(() => env.store.close())
  const seats = invitations('a', ['b'])
  const legacy = (user, seat) => new Session(counter, (req) => {
    const { generation, ...old } = req
    return env.link(user)(old)
  }, seat)
  await assert.rejects(legacy('old', seats.owner).create(start(), seats.seats), /incompatible-room/)
  const a = env.client('alice', seats.owner)
  await a.create(start(), seats.seats)
  await assert.rejects(legacy('old', seats.guests[0]).sync(), /incompatible-room/)
  assert.deepEqual((await a.sync()).missing, ['b'])
  const b = env.client('bob', seats.guests[0])
  await b.sync()
  b.send(2)
  await b.sync()
  await a.sync()
  assert.equal(a.state.total, 2)
})

test('manual sync between automatic polls cannot carry elapsed pause time into the next tick', async (t) => {
  const { a, b, timer } = await duel(t, () => ({ timeoutMs: 100 }))
  t.after(() => a.close())
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: timer.now })
  let next = Promise.withResolvers()
  a.run({
    intervalMs: 200,
    stepMs: 50,
    onUpdate: (s) => next.resolve(s),
    onError: (e) => next.reject(e),
  })
  await next.promise
  const advance = (ms) => {
    timer.now += ms
    t.mock.timers.tick(ms)
  }
  advance(100)
  const frozen = await a.sync()
  assert.equal(frozen.paused, true)
  advance(90)
  await b.sync()
  assert.equal((await a.sync()).paused, false)
  next = Promise.withResolvers()
  advance(10)
  assert.equal((await next.promise).tick, frozen.tick)
})

for (const lost of ['a', 'b']) {
  test('requests without replies cannot keep seat ' + lost + ' present or hold the lease', async (t) => {
    const env = setup(undefined, undefined, presence)
    t.after(() => env.store.close())
    const room = invitations('a', ['b'])
    let drop = false
    const player = (seat) => {
      const send = env.link(seat.seat)
      return new Session(counter, async (req) => {
        const reply = await send(req)
        if (drop && seat.seat === lost) throw Error('downlink offline')
        return reply
      }, seat)
    }
    const a = player(room.owner)
    const b = player(room.guests[0])
    await a.create(start(), room.seats, 'migrate')
    await b.sync()
    await a.sync()
    const [blocked, live] = lost === 'a' ? [a, b] : [b, a]
    drop = true
    let frozen
    for (let i = 1; i <= 30; i++) {
      env.timer.now += 1000
      await assert.rejects(blocked.sync(), /downlink offline/)
      const status = await live.sync({ steps: 20 })
      if (i >= 11) {
        assert.deepEqual(status.missing, [lost])
        frozen ??= status.tick
        assert.equal(status.tick, frozen)
      }
    }
    assert.equal(live.status.mine, true)
    drop = false
    assert.equal((await blocked.sync()).paused, false)
    assert.equal((await live.sync({ steps: 20 })).tick, frozen)
    await live.sync({ steps: 3 })
    await blocked.sync()
    assert.equal(live.status.tick, frozen + 3)
    assert.deepEqual(live.state, blocked.state)
  })
}

test('a delayed packet from an absent seat cannot by itself unpause the room', async (t) => {
  const { a, b, timer, link } = await duel(t)
  const post = link('bob')
  let packet
  const delayed = new Session(counter, async (req) => {
    packet = structuredClone(req)
    return post(req)
  }, b.member)
  await delayed.sync()
  await delayed.sync()
  timer.now += 5000
  await a.sync()
  timer.now += 4500
  const frozen = await a.sync()
  assert.equal(frozen.paused, true)
  await post(packet)
  const hold = await a.sync()
  assert.deepEqual(hold.missing, ['b'])
  assert.equal((await a.sync({ steps: 20 })).tick, frozen.tick)
  await delayed.sync()
  assert.equal((await a.sync()).paused, false)
})

test('lost confirmation reply retries the original receipts without duplicating controls', async (t) => {
  const { a, b, timer, link } = await duel(t)
  const post = link('bob')
  const calls = []
  const guest = new Session(counter, async (req) => {
    calls.push(req)
    const reply = await post(req)
    if (calls.length === 3) throw Error('confirmation reply lost')
    return reply
  }, b.member)
  await guest.sync()
  assert.equal(calls.length, 1)
  timer.now += 5000
  await a.sync()
  timer.now += 4500
  assert.equal((await a.sync()).paused, true)
  guest.send(8, 'stale')
  guest.send(-1, 'resign')
  await assert.rejects(guest.sync(), /confirmation reply lost/)
  assert.deepEqual(calls[2].ops, [])
  assert.equal(calls[2].toTick, undefined)
  assert.equal(calls[2].checkpoint, undefined)
  assert.deepEqual(guest.pending, ['stale', 'resign'])
  const retry = await guest.sync()
  assert.equal(retry.pending, 0)
  assert.deepEqual(retry.skipped, ['stale'])
  assert.equal(retry.seq, 1)
  await a.sync()
  assert.equal(a.state.total, -1)
  assert.deepEqual(a.state, guest.state)
})

test('a slow return path stays paused and triggers at most one extra confirmation', async (t) => {
  const { b, timer, link } = await duel(t)
  const post = link('bob')
  let calls = 0
  const guest = new Session(counter, (req) => {
    calls++
    timer.now += timeoutMs
    return post(req)
  }, b.member)
  assert.equal((await guest.sync()).paused, true)
  assert.equal(calls, 2)
})
