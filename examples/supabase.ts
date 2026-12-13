import type { SupabaseClient } from '@supabase/supabase-js'
import { Session, http, invitations, key, type Seat } from '@bmpolonsky/roomstep'
import { tableModel, type Table } from '@bmpolonsky/roomstep/table'

/** Use a project URL + publishable key in the browser. Each user needs a
 * separate Supabase Auth session. Do not replace an existing GM login. */
export async function openTable(client: SupabaseClient, endpoint: string, publicKey: string, member: Seat) {
  let {
    data: { session },
  } = await client.auth.getSession()
  if (!session) {
    const auth = await client.auth.signInAnonymously()
    if (auth.error || !auth.data.session) throw auth.error ?? Error('Missing session')
    session = auth.data.session
  }
  const identity = session.user.id
  const link = http({
    url: endpoint,
    apiKey: publicKey,
    accessToken: async () => {
      const { data, error } = await client.auth.getSession()
      if (error) throw error
      return data.session?.user.id === identity ? data.session.access_token : undefined
    },
  })
  return new Session(tableModel, link, member, { store: sessionStorage, partition: identity })
}

export function inviteLink(base: URL, seat: Seat) {
  if (!seat.invitation) throw Error('A guest invite is required')
  const link = new URL(base)
  link.search = ''
  link.hash = new URLSearchParams({
    room: seat.room,
    seat: seat.seat,
    invitation: seat.invitation,
  }).toString()
  return link.href
}

export async function organize(client: SupabaseClient, url: string, publicKey: string, initial: Table) {
  const spec = invitations('gm', ['alice', 'bob'])
  const gm = await openTable(client, url, publicKey, spec.owner)
  await gm.create(initial, spec.seats, 'fixed')
  // Remember spec.owner for "resume", not the invitations or access tokens.
  return { gm, owner: spec.owner, links: spec.guests.map((s) => inviteLink(new URL(location.href), s)) }
}

export async function acceptLink(client: SupabaseClient, url: string, publicKey: string) {
  const args = new URLSearchParams(location.hash.slice(1))
  const room = args.get('room'),
    seat = args.get('seat'),
    invitation = args.get('invitation')
  if (!key(room) || !key(seat) || !key(invitation)) throw Error('Invalid invitation')
  const player = await openTable(client, url, publicKey, { room, seat, invitation })
  await player.sync()
  history.replaceState(history.state, '', location.pathname + location.search)
  return { player, member: { room, seat } }
}
