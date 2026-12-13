/** A narrow PUBLIC projection for tabletop games. No World, roll
 * requests, GM notes, private layers, asset URLs or authentication tokens. */
import { check, isObject, key, nat, type Model } from './protocol.ts'
const fields = ['hp', 'stress', 'hope'] as const
type Track = (typeof fields)[number]
type Gauge = { value: number; max: number; revision: number }
type Actor = { id: string; controller: string | null } & Record<Track, Gauge>
type Piece = { id: string; actorId: string; x: number; y: number; locked: boolean; revision: number }
type Receipt = {
  id: string
  seat: string
  seq: number
  result: 'ok' | 'stale' | 'forbidden' | 'missing' | 'invalid'
}
export interface Table {
  sceneId: string
  actors: Actor[]
  tokens: Piece[]
  rolls: { id: string; actorId: string; hope: number; fear: number }[]
  recent: Receipt[]
}
export type Action =
  | {
      type: 'move'
      sceneId: string
      tokenId: string
      actorId: string
      revision: number
      x: number
      y: number
    }
  | { type: 'set'; actorId: string; track: Track; revision: number; value: number }
  | { type: 'roll'; actorId: string; hope: number; fear: number }
  | { type: 'control'; actorId: string; seat: string | null }

const xy = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e6
const die = (v: unknown): v is number => nat(v) && v >= 1 && v <= 12
function only(v: Record<string, unknown>, keys: string) {
  return Object.keys(v).every((k) => keys.split(' ').includes(k))
}
export function parseAction(v: unknown): Action | null {
  if (!isObject(v) || !key(v.actorId)) return null
  switch (v.type) {
    case 'move':
      if (
        only(v, 'type actorId sceneId tokenId x y revision') &&
        key(v.sceneId) &&
        key(v.tokenId) &&
        xy(v.x) &&
        xy(v.y) &&
        nat(v.revision)
      )
        return {
          type: 'move',
          sceneId: v.sceneId,
          tokenId: v.tokenId,
          actorId: v.actorId,
          x: v.x,
          y: v.y,
          revision: v.revision,
        }
      break
    case 'set':
      if (
        only(v, 'type actorId track value revision') &&
        nat(v.value) &&
        nat(v.revision) &&
        fields.some((f) => v.track === f)
      )
        return {
          type: 'set',
          track: v.track as Track,
          actorId: v.actorId,
          revision: v.revision,
          value: v.value,
        }
      break
    case 'roll':
      if (only(v, 'type actorId hope fear') && die(v.hope) && die(v.fear))
        return { type: 'roll', actorId: v.actorId, hope: v.hope, fear: v.fear }
      break
    case 'control':
      if (only(v, 'type actorId seat') && (v.seat === null || key(v.seat)))
        return { type: 'control', actorId: v.actorId, seat: v.seat }
  }
  return null
}
export const TABLE_GAME = 'table.v1'
export function tableGate(game: string, owner: string, seat: string, body: unknown) {
  if (game !== TABLE_GAME) return true
  const c = parseAction(body)
  return c !== null && (owner === seat || (c.type !== 'roll' && c.type !== 'control'))
}
function gauge(v: unknown) {
  return (
    isObject(v) &&
    only(v, 'value max revision') &&
    nat(v.revision) &&
    nat(v.value) &&
    nat(v.max) &&
    v.value <= v.max
  )
}
export function validTable(v: unknown): v is Table {
  if (
    !isObject(v) ||
    !only(v, 'sceneId actors tokens rolls recent') ||
    !key(v.sceneId) ||
    !Array.isArray(v.actors) ||
    !Array.isArray(v.tokens) ||
    !Array.isArray(v.rolls) ||
    !Array.isArray(v.recent) ||
    v.rolls.length > 100 ||
    v.recent.length > 64
  )
    return false
  return (
    v.actors.every(
      (a) =>
        isObject(a) &&
        only(a, 'id controller hope hp stress') &&
        key(a.id) &&
        (a.controller === null || key(a.controller)) &&
        fields.every((k) => gauge(a[k])),
    ) &&
    new Set(v.actors.map((a) => a.id)).size === v.actors.length &&
    v.tokens.every(
      (t) =>
        isObject(t) &&
        only(t, 'id actorId x y locked revision') &&
        key(t.id) &&
        key(t.actorId) &&
        xy(t.x) &&
        xy(t.y) &&
        nat(t.revision) &&
        typeof t.locked === 'boolean',
    ) &&
    new Set(v.tokens.map((t) => t.id)).size === v.tokens.length &&
    v.rolls.every(
      (r) =>
        isObject(r) &&
        only(r, 'id actorId hope fear') &&
        key(r.id) &&
        key(r.actorId) &&
        die(r.hope) &&
        die(r.fear),
    ) &&
    v.recent.every(
      (r) =>
        isObject(r) &&
        only(r, 'id seat seq result') &&
        key(r.id) &&
        key(r.seat) &&
        nat(r.seq) &&
        typeof r.result === 'string' &&
        ['ok', 'stale', 'forbidden', 'missing', 'invalid'].includes(r.result),
    )
  )
}
export const publicFrame = (game: string, state: unknown) => game !== TABLE_GAME || validTable(state)
function apply(t: Table, command: Action, seat: string, owner: string, id: string): Receipt['result'] {
  const a = t.actors.find((x) => x.id === command.actorId)
  if (!a) return 'missing'
  if (command.type === 'control') {
    if (seat !== owner) return 'forbidden'
    a.controller = command.seat
    return 'ok'
  }
  if (command.type === 'roll') {
    if (seat !== owner) return 'forbidden'
    // Never call a dice generator during replay.
    t.rolls.push({ id, actorId: a.id, hope: command.hope, fear: command.fear })
    if (t.rolls.length > 100) t.rolls.shift()
    return 'ok'
  }
  if (seat !== owner && seat !== a.controller) return 'forbidden'
  if (command.type === 'set') {
    const g = a[command.track]
    if (g.revision !== command.revision) return 'stale'
    if (command.value > g.max) return 'invalid'
    g.value = command.value
    g.revision++
  } else {
    const p = t.tokens.find((x) => x.id === command.tokenId && x.actorId === a.id)
    if (!p || t.sceneId !== command.sceneId) return 'missing'
    if (p.locked && seat !== owner) return 'forbidden'
    if (p.revision !== command.revision) return 'stale'
    p.x = command.x
    p.y = command.y
    p.revision++
  }
  return 'ok'
}
export const tableModel: Model<Table, Action> = {
  game: TABLE_GAME,
  encode(t) {
    check(validTable(t), 'invalid-table')
    return t
  },
  decode(v) {
    check(validTable(v), 'invalid-table')
    return structuredClone(v)
  },
  parse: parseAction,
  apply(t, c, e, owner) {
    const result = apply(t, c, e.seat, owner, e.id)
    t.recent.push({ id: e.id, seat: e.seat, seq: e.seq, result })
    if (t.recent.length > 64) t.recent.shift()
  },
}
