/** The backend assigns seat, sequence and tick. No client-supplied identity. */
export type Mode = 'fixed' | 'migrate'
export interface Cursor {
  seq: number
  tick: number
}
export interface Presence {
  /** Server time of this response, echoed by the next exchange. */
  checkedAt: number
  /** Changes when a seat joins or returns after a timeout, independently of the clock lease. */
  generation: number
  missing: string[]
}
export interface Operation {
  /** Captured when enqueued, never refreshed by retries. */
  generation?: number
  id: string
  body: unknown
}
export interface Entry extends Operation, Cursor {
  seat: string
}
export interface Frame extends Cursor {
  hash: string
  state: unknown
}
export interface RequestBase {
  room: string
  game: string
  seat: string
  instance: string
  /** Clocked clients send zero before learning the current presence generation. */
  generation?: number
}
export interface Create extends RequestBase {
  action: 'create'
  seats: Record<string, string> // one random, single-use invitation per guest
  mode: Mode
  clock: boolean
  state: unknown
}
export interface Pull extends RequestBase {
  action: 'sync'
  /** From the last received response, never a client wall clock. */
  acknowledgedAt?: number
  invitation?: string
  epoch: number
  cursor: Cursor | null
  ops: Operation[]
  takeOver?: boolean
  toTick?: number
  checkpoint?: unknown
}
export type Request = Create | Pull
export interface Report {
  room: string
  game: string
  seat: string
  owner: string
  leader: string
  epoch: number
  mine: boolean
  expired: boolean
  mode: Mode
  clock: boolean
  head: Cursor
  base: Cursor & { hash: string }
  frame?: Frame
  entries: Entry[]
  presence?: Presence
  /** seq=0 is a final negative receipt. There is no corresponding journal entry. */
  receipts: { id: string; seq: number; skipped?: 'paused' }[]
  saved: boolean
}

export type Transport = (request: Request, signal?: AbortSignal) => Promise<Report>
export interface Model<S, C> {
  game: string
  /** Only public simulation data may cross this boundary. */
  encode(state: S): unknown
  decode(data: unknown): S
  /** Validate untrusted events before mutating. Ignore malformed commands. */
  parse(data: unknown): C | null
  apply(state: S, command: C, entry: Entry, owner: string): void
  /** Consume exactly n fixed steps, independent of render frames. */
  advance?(state: S, n: number): void
}
export class RoomError extends Error {
  constructor(
    public readonly code: string,
    public readonly status = 400,
  ) {
    super(code)
    this.name = 'RoomError'
  }
}
export const MAX_BATCH = 16
export const PAGE = 64
export const MAX_SKIP = 20
export const MAX_FRAME = 512 * 1024
export const MAX_OP = 4096
export const LEASE = 6500
export const ttl = 24 * 60 * 60 * 1000
export const token = () => crypto.randomUUID() as string
export function key(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(value)
}
export function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}
export function check(ok: unknown, code: string, status = 400): asserts ok {
  if (!ok) throw new RoomError(code, status)
}
export function nat(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 2147483647
}
const encoder = new TextEncoder()
/** Stable JSON for hashing. Reject lossy values rather than changing the command. */
export function json(value: unknown, limit = MAX_FRAME): string {
  function normalize(v: unknown, depth: number): unknown {
    check(depth <= 48, 'too-deep')
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (Array.isArray(v)) return v.map((a) => normalize(a, depth + 1))
    check(isObject(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v)), 'invalid-json')
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, normalize(v[k], depth + 1)]),
    )
  }
  const s = JSON.stringify(normalize(value, 0))
  check(encoder.encode(s).length <= limit, 'too-large', 413)
  return s
}
export async function hash(text: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}
