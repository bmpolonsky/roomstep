// Two real Session instances connected to the same relay via Fetch in-process.
// No listener, remote account, browser, or installed database is required.
import { Session, http, invitations, LEASE } from '../dist/index.js'
import { handler } from '../dist/server.js'
import { tableGate, publicFrame, tableModel } from '../dist/table.js'
import { sqlite } from './sqlite.mjs'

let now = Date.now()
const store = sqlite(':memory:', () => now)
const serve = handler({
  store,
  origins: [],
  gate: tableGate,
  validateFrame: publicFrame,
  identify: async (bearer) => ({ host: 'user-1', guest: 'user-2' })[bearer] ?? null,
})
const connect = (user, seat) =>
  new Session(
    tableModel,
    http({
      url: 'https://demo.invalid/roomstep',
      accessToken: async () => user,
      fetch: (url, opts) => serve(new Request(url, opts)),
    }),
    seat,
  )
try {
  const room = invitations('gm', ['player'])
  const gm = connect('host', room.owner)
  const player = connect('guest', room.guests[0])
  const gauge = { value: 2, max: 6, revision: 0 }
  await gm.create(
    {
      sceneId: 'garden',
      actors: [{ id: 'hero1', controller: 'player', hp: gauge, stress: gauge, hope: gauge }],
      tokens: [],
      rolls: [],
      recent: [],
    },
    room.seats,
  )
  await player.sync()
  player.send({ type: 'set', actorId: 'hero1', track: 'hope', value: 1, revision: 0 }, 'spend-hope')
  await player.sync()
  gm.send({ type: 'set', actorId: 'hero1', track: 'hope', value: 3, revision: 0 }, 'stale-edit')
  gm.send({ type: 'roll', actorId: 'hero1', hope: 9, fear: 2 }, 'roll-1')
  await gm.sync()
  await gm.sync({ checkpoint: true })
  gm.send({ type: 'roll', actorId: 'hero1', hope: 9, fear: 2 }, 'roll-1')
  await gm.sync()
  await player.sync()
  console.table(player.state.recent)
  console.log('Hope after conflict', player.state.actors[0].hope.value)
  console.log('Rolls after retry', player.state.rolls.length)
  gm.close()
  now += LEASE + 1
  await player.sync()
  console.log('Did the player inherit the GM role?', player.status.mine ? 'yes' : 'no')
  console.log('Reconnecting as the GM')
  const back = connect('host', room.owner)
  await back.sync()
  await back.sync()
  console.log('Last event', back.status.seq, '· GM back online', back.status.mine)
} finally {
  store.close()
}
