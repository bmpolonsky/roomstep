// Run separately with node --test test/presence.stress.mjs. Uses virtual time.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Session, invitations } from '../dist/index.js'
import { setup, start, counter } from './harness.mjs'

for (let seed = 1; seed <= 24; seed++) {
  test('loss, retries and migration with presence enabled, seed ' + seed, async (t) => {
    let n = seed
    const random = () => ((n = (Math.imul(1664525, n) + 1013904223) >>> 0) / 2 ** 32)
    const writeIntervalMs = [0, 500, 3000][seed % 3]
    const timer = { now: 1_800_000_000_000 }
    const { link, store } = setup(undefined, timer, () => ({ timeoutMs: 9500, writeIntervalMs }))
    t.after(() => store.close())

    const offline = Error('simulated packet loss')
    let lossy = false, losses = 0
    function player(user, member) {
      const submit = link(user)
      return new Session(counter, async (request) => {
        if (lossy && random() < 0.06) throw offline
        const reply = await submit(request)
        if (lossy && random() < 0.12) throw offline
        return reply
      }, member)
    }
    const room = invitations('a', ['b'])
    const a = player('alice', room.owner)
    const b = player('bob', room.guests[0])
    await a.create(start(), room.seats, 'migrate')
    await b.sync()
    await a.sync()

    const issued = new Map(), skipped = new Set()
    async function exchange(session) {
      try {
        const status = await session.sync({ steps: 1 + Math.floor(random() * 20), checkpoint: random() < 0.07 })
        for (const id of status.skipped) skipped.add(id)
      } catch (err) {
        if (err !== offline) throw err
        losses++
      }
    }
    lossy = true
    for (let i = 0; i < 220; i++) {
      timer.now += Math.floor(100 + random() * 400)
      if (i % 53 === 44) timer.now += 10500
      const both = random() < 0.5 ? [a, b] : [b, a]
      for (const client of both) {
        const burst = i % 59 === 4 ? 19 : 1
        for (let j = 0; j < burst; j++) {
          if (random() >= 0.47) continue
          const id = 'cmd-' + issued.size
          const value = 1 + Math.floor(random() * 9)
          client.send(value, id)
          issued.set(id, value)
        }
      }
      // Alternate normal traffic, a single connected player and a total outage.
      const live = i % 89 < 43 ? both : i % 89 < 86 ? [i < 89 ? a : b] : []
      await Promise.all(live.map(exchange))
    }
    lossy = false
    for (let i = 0; i < 20 && (a.pending.length || b.pending.length || i < 3); i++)
      await Promise.all([exchange(a), exchange(b)])
    await a.sync()
    await b.sync()
    await a.sync()

    assert.deepEqual(a.state, b.state)
    assert.equal(a.status.tick, b.status.tick)
    assert.equal(a.pending.length + b.pending.length, 0)
    assert.equal(a.status.paused, false)
    const accepted = store.db.prepare('select op from rl_events order by seq').all().map((r) => r.op)
    const rejected = store.db.prepare('select op from rl_paused_ops').all().map((r) => r.op)
    assert.equal(accepted.length + rejected.length, issued.size)
    assert.deepEqual(new Set([...accepted, ...rejected]), new Set(issued.keys()))
    assert.deepEqual(skipped, new Set(rejected))
    assert.equal(a.state.total, accepted.reduce((sum, id) => sum + issued.get(id), 0))
    assert.equal(a.state.order.length, accepted.length)
    t.diagnostic(JSON.stringify({ losses, migrations: a.status.epoch - 1, accepted: accepted.length, rejected: rejected.length }))
  })
}
