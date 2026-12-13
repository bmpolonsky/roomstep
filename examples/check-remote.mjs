// Opt-in smoke test. Creates a single temporary room on the specified relay.
// Provide two distinct user JWTs. Never log tokens or invite links.
import assert from 'node:assert/strict'
import { Session, http, invitations } from '../dist/index.js'
import { tableModel } from '../dist/table.js'

function env(k) {
  if (!process.env[k]) throw Error('Missing ' + k)
  return process.env[k]
}
const url = env('ROOMSTEP_URL')
const apiKey = env('ROOMSTEP_PUBLIC_KEY')
const origin = env('ROOMSTEP_WEB_ORIGIN')
const gm = env('ROOMSTEP_GM_JWT')
const guest = env('ROOMSTEP_GUEST_JWT')
assert.notEqual(gm, guest)
function participant(jwt, seat) {
  return new Session(
    tableModel,
    http({
      url,
      apiKey,
      accessToken: async () => jwt,
      fetch: async (u, o) => {
        const resp = await fetch(u, { ...o, headers: { ...o.headers, origin } })
        assert.equal(resp.headers.get('access-control-allow-origin'), origin)
        return resp
      },
    }),
    seat,
  )
}
const pre = await fetch(url, {
  method: 'OPTIONS',
  headers: {
    origin,
    'access-control-request-method': 'POST',
    'access-control-request-headers': 'content-type,authorization,apikey',
  },
})
assert.ok(pre.ok)
assert.equal(pre.headers.get('access-control-allow-origin'), origin)
const room = invitations('gm', ['player'])
const a = participant(gm, room.owner),
  b = participant(guest, room.guests[0])
const g = { value: 1, revision: 0, max: 6 }
await a.create(
  {
    sceneId: 'test',
    tokens: [],
    rolls: [],
    recent: [],
    actors: [{ id: 'test', controller: 'player', hp: g, hope: g, stress: g }],
  },
  room.seats,
)
await b.sync()
const command = { type: 'set', actorId: 'test', track: 'hope', revision: 0, value: 3 }
b.send(command, 'retry')
await b.sync()
await a.sync()
assert.equal(a.state.actors[0].hope.value, 3)
await a.sync({ checkpoint: true })
b.send(command, 'retry')
await b.sync()
assert.equal(b.status.seq, 1)
const back = participant(guest, { room: room.owner.room, seat: 'player' })
await back.sync()
assert.deepStrictEqual(a.state, back.state)
const timings = []
for (let i = 0; i < 12; i++) {
  const start = performance.now()
  await back.sync()
  timings.push(Math.round(performance.now() - start))
}
timings.sort((x, y) => x - y)
console.log('Room replay and retry OK. Idle sync ms, median', timings[6], 'max', timings.at(-1))
