import {
  check,
  hash,
  isObject,
  json,
  key,
  nat,
  LEASE,
  MAX_BATCH,
  MAX_OP,
  MAX_SKIP,
  PAGE,
  ttl,
  type Request,
  type Report,
  type Presence,
  type Create,
  type Pull,
  type Cursor,
  type Mode,
  type Entry,
} from './protocol.ts'

type Param = string | number | null
export interface Transaction {
  query<T>(sql: string, params: Param[]): Promise<T[]>
  /** Milliseconds from the database clock, sampled after acquiring the room lock. */
  now: number
}
export interface Store {
  /** Must serialize by room, commit on success and roll back on error. */
  transaction<T>(room: string, fn: (tx: Transaction) => Promise<T>): Promise<T>
}

interface Row {
  id: string
  game: string
  owner: string
  creator: string
  creation_hash: string
  mode: Mode
  clock: number
  leader: string
  instance: string
  epoch: number
  lease_until: number | string
  expires: number | string
  head: number
  tick: number
  base_seq: number
  base_tick: number
  digest: string
}
type Seat = { subject: string | null; ticket_hash: string | null }
type Item = { seq: number; tick: number; seat: string; op: string; digest: string; payload: string | null }
const baseOf = (row: Row) => ({ seq: row.base_seq, tick: row.base_tick, hash: row.digest })
const atHead = (row: Row, cur: Cursor | null) => cur?.seq === row.head && cur.tick === row.tick

async function create(tx: Transaction, uid: string, msg: Create, room: Row | undefined) {
  check(msg.mode === 'fixed' || msg.mode === 'migrate', 'bad-mode')
  check(typeof msg.clock === 'boolean' && isObject(msg.seats), 'bad-create')
  const seats = Object.entries(msg.seats)
  check(
    seats.length <= 15 &&
      seats.every(([name, pass]) => key(name) && name !== msg.seat && key(pass) && pass.length >= 32),
    'bad-invites',
  )
  check(new Set(Object.values(msg.seats)).size === seats.length, 'reused-invite')
  const creation = await hash(json(msg, 540 * 1024))
  if (room) {
    check(room.creator === uid && room.creation_hash === creation, 'room-exists', 409)
    return room
  }
  const data = json(msg.state)
  const digest = await hash(data)
  const row: Row = {
    id: msg.room,
    game: msg.game,
    owner: msg.seat,
    creator: uid,
    creation_hash: creation,
    mode: msg.mode,
    clock: Number(msg.clock),
    leader: msg.seat,
    instance: msg.instance,
    epoch: 1,
    lease_until: tx.now + LEASE,
    expires: tx.now + ttl,
    head: 0,
    tick: 0,
    base_seq: 0,
    base_tick: 0,
    digest,
  }
  await tx.query(
    'insert into rl_rooms(id,game,owner,creator,creation_hash,mode,clock,leader,instance,epoch,' +
      'lease_until,expires,head,tick,base_seq,base_tick,digest) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10,$11,0,0,0,0,$12)',
    [
      msg.room,
      msg.game,
      msg.seat,
      uid,
      creation,
      msg.mode,
      row.clock,
      msg.seat,
      msg.instance,
      tx.now + LEASE,
      tx.now + ttl,
      digest,
    ],
  )
  await tx.query('insert into rl_frames(room,payload) values ($1,$2)', [msg.room, data])
  await tx.query('insert into rl_seats(room,seat,subject) values ($1,$2,$3)', [msg.room, msg.seat, uid])
  for (const [name, pass] of seats) {
    await tx.query('insert into rl_seats(room,seat,ticket_hash) values ($1,$2,$3)', [
      msg.room,
      name,
      await hash(pass),
    ])
  }
  return row
}

async function admit(tx: Transaction, uid: string, msg: Pull) {
  const [seat] = await tx.query<Seat>('select subject,ticket_hash from rl_seats where room=$1 and seat=$2', [
    msg.room,
    msg.seat,
  ])
  check(seat, 'not-member', 403)
  if (seat.subject === uid) return
  check(
    seat.subject === null && key(msg.invitation) && (await hash(msg.invitation)) === seat.ticket_hash,
    'not-member',
    403,
  )
  const existing = await tx.query('select 1 from rl_seats where room=$1 and subject=$2', [msg.room, uid])
  check(!existing.length, 'already-seated', 409)
  await tx.query('update rl_seats set subject=$1,ticket_hash=null where room=$2 and seat=$3', [
    uid,
    msg.room,
    msg.seat,
  ])
}

export type Gate = (game: string, owner: string, seat: string, body: unknown) => boolean

export interface PresenceOptions {
  timeoutMs: number
  /** Coalesce heartbeat writes. Detection may occur this much earlier than the last request. */
  writeIntervalMs?: number
  /** Exempt control commands only. The normal authorization gate still runs first. */
  allowWhilePaused?: Gate
}
export type PresencePolicy = (game: string) => PresenceOptions | undefined

type Heartbeat = {
  seat: string
  seen: number | string | null
  revision: number | null
  discarded: number | null
}
type Observation = { presence: Presence; discarded: number }

// Only an admitted seat can refresh its own heartbeat. Sum monotone seat revisions
// to fence old operations even if a client never observed the pause itself.
async function observe(
  tx: Transaction,
  msg: Request,
  creating: boolean,
  { timeoutMs, writeIntervalMs = 0 }: PresenceOptions,
): Promise<Observation> {
  check(nat(timeoutMs) && nat(writeIntervalMs) && writeIntervalMs < timeoutMs, 'invalid-presence', 500)
  // A store that batches writes may not see the new seats until commit.
  const rows: Heartbeat[] =
    creating && msg.action === 'create'
      ? [msg.seat, ...Object.keys(msg.seats)].map((seat) => ({ seat, seen: null, revision: null, discarded: 0 }))
      : await tx.query<Heartbeat>(
          'select s.seat,p.seen,p.revision,p.discarded from rl_seats s left join rl_presence p ' +
            'on p.room=s.room and p.seat=s.seat where s.room=$1',
          [msg.room],
        )
  const self = rows.find((row) => row.seat === msg.seat)
  check(self, 'missing-seat', 500)
  const away = (row: Heartbeat) => row.seen === null || tx.now - Number(row.seen) >= timeoutMs
  // Repeated requests can still arrive when all responses are being lost.
  // Only a recent reply issued at or after the last write renews presence.
  const ack = msg.action === 'sync' ? msg.acknowledgedAt : undefined
  const confirmed =
    ack !== undefined &&
    Number.isSafeInteger(ack) &&
    ack >= Number(self.seen) &&
    ack <= tx.now &&
    tx.now - ack < timeoutMs
  if (self.seen === null || (confirmed && tx.now - Number(self.seen) >= writeIntervalMs)) {
    if (away(self)) self.revision = (self.revision ?? 0) + 1
    self.seen = tx.now
    await tx.query(
      'insert into rl_presence(room,seat,seen,revision) values ($1,$2,$3,$4) ' +
        'on conflict(room,seat) do update set seen=excluded.seen,revision=excluded.revision',
      [msg.room, msg.seat, tx.now, self.revision],
    )
  }
  return {
    presence: {
      checkedAt: tx.now,
      generation: rows.reduce((sum, row) => sum + (row.revision ?? 0), 0),
      missing: rows.filter(away).map((row) => row.seat).sort(),
    },
    discarded: rows.reduce((sum, row) => sum + (row.discarded ?? 0), 0),
  }
}

async function append(
  tx: Transaction,
  r: Row,
  msg: Pull,
  observation?: Observation,
  allowWhilePaused?: Gate,
): Promise<Report['receipts']> {
  const presence = observation?.presence
  let dropped = 0
  const ids = new Set<string>()
  const receipts: Report['receipts'] = []
  for (const op of msg.ops) {
    check(isObject(op) && key(op.id) && !ids.has(op.id), 'bad-operation')
    ids.add(op.id)
    const body = json(op.body, MAX_OP)
    const digest = await hash(body)
    const [old] = await tx.query<Item>(
      'select seq,digest from rl_events where room=$1 and seat=$2 and op=$3' +
        (presence ? ' union all select 0,digest from rl_paused_ops where room=$1 and seat=$2 and op=$3' : ''),
      [r.id, msg.seat, op.id],
    )
    if (old) {
      check(old.digest === digest, 'id-reused', 409)
      receipts.push(old.seq ? { id: op.id, seq: old.seq } : { id: op.id, seq: 0, skipped: 'paused' })
      continue
    }
    // Both kinds of receipts share the existing room storage budget.
    check(r.head + (observation?.discarded ?? 0) + dropped < 250_000, 'room-full', 409)
    if (
      presence &&
      (presence.missing.length || op.generation !== presence.generation) &&
      !allowWhilePaused?.(r.game, r.owner, msg.seat, op.body)
    ) {
      await tx.query('insert into rl_paused_ops(room,seat,op,digest) values ($1,$2,$3,$4)', [
        r.id,
        msg.seat,
        op.id,
        digest,
      ])
      dropped++
      receipts.push({ id: op.id, seq: 0, skipped: 'paused' })
      continue
    }
    const seq = ++r.head
    await tx.query(
      'insert into rl_events(room,seq,tick,seat,op,digest,payload) values ($1,$2,$3,$4,$5,$6,$7)',
      [r.id, seq, r.tick, msg.seat, op.id, digest, body],
    )
    receipts.push({ id: op.id, seq })
  }
  if (dropped)
    await tx.query('update rl_presence set discarded=discarded+$1 where room=$2 and seat=$3', [
      dropped,
      r.id,
      msg.seat,
    ])
  return receipts
}

/** Check the proposed snapshot describes an actual prefix, even if another
 * player has already appended commands or the clock has advanced. */
async function checkpoint(tx: Transaction, r: Row, cur: Cursor, state: unknown) {
  if (cur.seq < r.base_seq || cur.tick < r.base_tick || (cur.seq === r.base_seq && cur.tick === r.base_tick))
    return false
  const [prev] = await tx.query<Item>('select tick from rl_events where room=$1 and seq=$2', [r.id, cur.seq])
  const [next] = await tx.query<Item>('select tick from rl_events where room=$1 and seq=$2', [
    r.id,
    cur.seq + 1,
  ])
  check((prev?.tick ?? 0) <= cur.tick && cur.tick <= (next?.tick ?? r.tick), 'invalid-prefix', 409)
  const body = json(state)
  r.digest = await hash(body)
  await tx.query('update rl_frames set payload=$1 where room=$2', [body, r.id])
  // Preserve receipts for all retries, including a lost ACK before a compaction.
  await tx.query('update rl_events set payload=null where room=$1 and seq>$2 and seq<=$3', [
    r.id,
    r.base_seq,
    cur.seq,
  ])
  r.base_seq = cur.seq
  r.base_tick = cur.tick
  return true
}

function validate(msg: Request) {
  check(
    isObject(msg) &&
      key(msg.room) &&
      msg.room.length >= 16 &&
      key(msg.game) &&
      key(msg.seat) &&
      key(msg.instance) &&
      msg.instance.length >= 16,
    'bad-request',
  )
  if (msg.action === 'create') return
  check(
    msg.action === 'sync' && nat(msg.epoch) && Array.isArray(msg.ops) && msg.ops.length <= MAX_BATCH,
    'bad-sync',
  )
  check(
    msg.cursor === null || (isObject(msg.cursor) && nat(msg.cursor.seq) && nat(msg.cursor.tick)),
    'bad-cursor',
  )
  check(msg.toTick === undefined || nat(msg.toTick), 'bad-tick')
}

/** uid must come from verified authentication, never from the request body. */
export function relay(store: Store, gate?: Gate, policy?: PresencePolicy) {
  return async (uid: string, msg: Request): Promise<Report> => {
    check(key(uid), 'unauthorized', 401)
    validate(msg)
    return store.transaction(msg.room, async (tx) => {
      const [old] = await tx.query<Row>('select * from rl_rooms where id=$1', [msg.room])
      if (old) check(Number(old.expires) > tx.now, 'expired', 410)
      const r = msg.action === 'create' ? await create(tx, uid, msg, old) : old
      check(r, 'missing-room', 404)
      check(r.game === msg.game, 'incompatible-game', 409)
      let saved = false
      let receipts: Report['receipts'] = []
      const cur = msg.action === 'sync' ? msg.cursor : null
      const owns = () =>
        r.leader === msg.seat && r.instance === msg.instance && Number(r.lease_until) > tx.now
      const options = r.clock ? policy?.(r.game) : undefined
      // Older clients would silently lose every command and could hold the
      // clock lease indefinitely. Reject before redeeming the invitation.
      if (options) check(nat(msg.generation), 'incompatible-room', 409)
      if (msg.action === 'sync') await admit(tx, uid, msg)
      const observation = options && (await observe(tx, msg, !old, options))
      const presence = observation?.presence
      const present = !presence?.missing.includes(msg.seat)
      if (msg.action === 'sync') {
        check(!cur || (cur.seq <= r.head && cur.tick <= r.tick), 'cursor-ahead', 409)
        const before = [r.head, r.tick, r.epoch, r.lease_until, r.base_seq, r.base_tick].join('/')
        // The old leader cannot extend its lease after expiry. Claiming a new
        // epoch and writing as that leader require separate round trips.
        if (present && msg.epoch === r.epoch && owns() && cur) {
          if (msg.checkpoint !== undefined) saved = await checkpoint(tx, r, cur, msg.checkpoint)
          if (msg.toTick !== undefined) {
            check(r.clock && msg.toTick >= cur.tick && msg.toTick - cur.tick <= MAX_SKIP, 'bad-advance')
            if (!presence || (!presence.missing.length && msg.generation === presence.generation))
              r.tick = Math.max(r.tick, msg.toTick)
          }
          if (Number(r.lease_until) - tx.now <= (LEASE * 2) / 3 && cur.seq >= r.base_seq)
            r.lease_until = tx.now + LEASE
        } else if (
          present &&
          msg.takeOver === true &&
          msg.epoch === r.epoch &&
          Number(r.lease_until) <= tx.now &&
          atHead(r, cur) &&
          (r.mode === 'migrate' || r.owner === msg.seat)
        ) {
          r.leader = msg.seat
          r.instance = msg.instance
          r.epoch++
          r.lease_until = tx.now + LEASE
        }
        if (gate)
          for (const op of msg.ops)
            check(isObject(op) && gate(r.game, r.owner, msg.seat, op.body), 'forbidden-command', 403)
        receipts = await append(tx, r, msg, observation, options?.allowWhilePaused)
        if (before !== [r.head, r.tick, r.epoch, r.lease_until, r.base_seq, r.base_tick].join('/')) {
          await tx.query(
            'update rl_rooms set leader=$1,instance=$2,epoch=$3,lease_until=$4,expires=$5,' +
              'head=$6,tick=$7,base_seq=$8,base_tick=$9,digest=$10 where id=$11',
            [
              r.leader,
              r.instance,
              r.epoch,
              Number(r.lease_until),
              tx.now + ttl,
              r.head,
              r.tick,
              r.base_seq,
              r.base_tick,
              r.digest,
              r.id,
            ],
          )
        }
      }
      const base = baseOf(r)
      let frame: Report['frame']
      if (!cur || cur.seq < base.seq || cur.tick < base.tick) {
        const [row] = await tx.query<{ payload: string }>('select payload from rl_frames where room=$1', [
          r.id,
        ])
        check(row, 'missing-frame', 500)
        frame = { ...base, state: JSON.parse(row.payload) }
      }
      const start = frame?.seq ?? cur!.seq
      const rows =
        start === r.head
          ? []
          : await tx.query<Item>(
              'select seq,tick,seat,op,payload from rl_events where room=$1 and seq>$2 order by seq limit $3',
              [r.id, start, PAGE],
            )
      const entries: Entry[] = rows.map((e) => {
        check(e.payload !== null, 'journal-gap', 500)
        return { seq: e.seq, tick: e.tick, seat: e.seat, id: e.op, body: JSON.parse(e.payload) }
      })
      return {
        room: r.id,
        game: r.game,
        seat: msg.seat,
        owner: r.owner,
        leader: r.leader,
        epoch: r.epoch,
        mine: owns(),
        expired: Number(r.lease_until) <= tx.now,
        mode: r.mode,
        clock: !!r.clock,
        head: { seq: r.head, tick: r.tick },
        base,
        frame,
        entries,
        receipts,
        ...(presence && { presence }),
        saved,
      }
    })
  }
}
