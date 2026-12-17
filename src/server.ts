import { check, RoomError, type Request as Message } from './protocol.ts'
import { relay, type Gate, type PresencePolicy, type Store } from './relay.ts'
export * from './relay.ts'

/** PostgreSQL adapter. Transactional advisory locks also serialize simultaneous
 * creates for the same room, where there is no row to lock yet. */
export type Query = (text: string, params: (number | string | null)[]) => Promise<unknown[]>
export type Begin = <T>(fn: (query: Query) => Promise<T>) => Promise<T>
export function postgresStore(begin: Begin): Store {
  return {
    transaction(room, work) {
      return begin(async (query) => {
        await query('set local search_path = roomstep, pg_catalog', [])
        await query('select pg_advisory_xact_lock(hashtextextended($1::text,0))', [room])
        const [row] = await query(
          'select floor(extract(epoch from clock_timestamp())*1000)::bigint as ms',
          [],
        )
        const now = Number((row as { ms: string | number }).ms)
        check(Number.isSafeInteger(now), 'invalid-clock', 500)
        return work({
          now,
          query: <T>(s: string, p: (number | string | null)[]) => query(s, p) as Promise<T[]>,
        })
      })
    },
  }
}

export interface ServerOptions {
  store: Store
  /** Exact web origins. Client origin is never a proof of identity. */
  origins: readonly string[]
  identify(accessToken: string): Promise<string | null>
  allowCreate?: (uid: string, msg: Extract<Message, { action: 'create' }>) => boolean
  gate?: Gate
  presence?: PresencePolicy
  validateFrame?: (game: string, state: unknown) => boolean
}
const limit = 640 * 1024
async function readJson(req: Request) {
  check(Number(req.headers.get('content-length') ?? 0) <= limit, 'too-large', 413)
  const reader = req.body?.getReader()
  check(reader, 'no-body')
  const decoder = new TextDecoder()
  let text = '',
    size = 0
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    size += chunk.value.length
    if (size > limit) {
      await reader.cancel()
      throw new RoomError('too-large', 413)
    }
    text += decoder.decode(chunk.value, { stream: true })
  }
  try {
    return JSON.parse(text + decoder.decode()) as Message
  } catch {
    throw new RoomError('invalid-json')
  }
}

export function handler(options: ServerOptions) {
  const serve = relay(options.store, options.gate, options.presence)
  return async (req: Request): Promise<Response> => {
    const headers = new Headers({ 'cache-control': 'no-store', vary: 'Origin' })
    try {
      const origin = req.headers.get('origin')
      if (origin) {
        check(options.origins.includes(origin), 'origin-denied', 403)
        headers.set('access-control-allow-origin', origin)
        headers.set('access-control-allow-methods', 'POST, OPTIONS')
        headers.set('access-control-max-age', '600')
        headers.set('access-control-allow-headers', 'authorization, apikey, content-type, x-client-info')
      }
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers })
      check(req.method === 'POST', 'method', 405)
      check(
        req.headers.get('content-type')?.split(';')[0]?.trim() === 'application/json',
        'content-type',
        415,
      )
      const bearer = /^Bearer ([^\s]+)$/i.exec(req.headers.get('authorization') ?? '')?.[1]
      check(bearer, 'unauthorized', 401)
      const uid = await options.identify(bearer)
      check(uid, 'unauthorized', 401)
      const msg = await readJson(req)
      if (msg?.action === 'create' && options.allowCreate)
        check(options.allowCreate(uid, msg), 'creation-denied', 403)
      if (options.validateFrame) {
        if (msg?.action === 'create') check(options.validateFrame(msg.game, msg.state), 'invalid-frame')
        else if (msg?.action === 'sync' && msg.checkpoint !== undefined)
          check(options.validateFrame(msg.game, msg.checkpoint), 'invalid-frame')
      }
      return Response.json(await serve(uid, msg), { headers })
    } catch (err) {
      const error = err instanceof RoomError ? err : new RoomError('relay-error', 500)
      return Response.json({ error: error.code }, { status: error.status, headers })
    }
  }
}
