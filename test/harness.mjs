import { sqlite } from '../examples/sqlite.mjs'
import { http, Session, invitations } from '../dist/index.js'
import { handler } from '../dist/server.js'
import { publicFrame, tableGate, tableModel } from '../dist/table.js'

export const counter = {
  game: 'count.v1',
  encode: (s) => s,
  decode: structuredClone,
  parse: (cmd) => (Number.isInteger(cmd) ? cmd : null),
  apply: (s, n, e) => {
    s.total += n
    s.order.push([e.seq, e.seat, e.tick])
  },
  advance: (s, n) => {
    s.elapsed += n
    s.integral += n * s.total
  },
}
export function setup(filename, timer = { now: 1234567 }, presence) {
  const store = sqlite(filename, () => timer.now)
  const origin = 'https://test.example'
  const serve = handler({
    store,
    origins: [origin],
    gate: tableGate,
    presence,
    validateFrame: publicFrame,
    identify: async (bearer) => (bearer === 'reject' ? null : bearer),
  })
  const link = (user) =>
    http({
      url: 'https://relay.test/roomstep',
      accessToken: async () => user,
      apiKey: 'public',
      fetch: (url, options) =>
        serve(new Request(url, { ...options, headers: { ...options.headers, origin } })),
    })
  const client = (user, seat, model = counter, pers) => new Session(model, link(user), seat, pers)
  return { store, link, client, timer, serve, origin }
}
export const start = () => ({ total: 0, order: [], elapsed: 0, integral: 0 })
export async function pair(t, mode = 'migrate') {
  const env = setup()
  t.after(() => env.store.close())
  const invites = invitations('host', ['alice', 'bob'])
  const a = env.client('u0', invites.owner)
  const b = env.client('u1', invites.guests[0])
  const c = env.client('u2', invites.guests[1])
  await a.create(start(), invites.seats, mode)
  await Promise.all([b.sync(), c.sync()])
  return { ...env, a, b, c, invites }
}
export async function party(t) {
  const env = setup()
  t.after(() => env.store.close())
  const invites = invitations('gm', ['hero1', 'hero2'])
  const [a, b, c] = [invites.owner, ...invites.guests].map((m, i) => env.client('u' + i, m, tableModel))
  const g = { value: 2, max: 6, revision: 0 }
  await a.create(
    {
      actors: [{ id: 'hero', controller: 'hero1', hp: g, stress: g, hope: g }],
      tokens: [{ id: 'chess', actorId: 'hero', locked: false, x: 1, y: 1, revision: 0 }],
      sceneId: 'village',
      rolls: [],
      recent: [],
    },
    invites.seats,
  )
  await Promise.all([b.sync(), c.sync()])
  return { ...env, a, b, c, invites }
}
