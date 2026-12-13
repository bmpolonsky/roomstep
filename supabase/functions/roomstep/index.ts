import { TABLE_GAME, publicFrame, tableGate } from '../_shared/roomstep/table.ts'
import postgres from 'npm:postgres@3.4.7'
import { createClient } from 'npm:@supabase/supabase-js@2.108.2'
import { handler, postgresStore, type Query } from '../_shared/roomstep/server.ts'

const required = (key: string) => {
  const value = Deno.env.get(key)
  if (!value) throw new Error('Missing ' + key)
  return value
}
const list = (key: string) =>
  required(key)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
const origins = list('ROOMSTEP_ORIGINS')
const creators = new Set(list('ROOMSTEP_CREATORS'))
const auth = createClient(required('SUPABASE_URL'), required('SUPABASE_ANON_KEY'), {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
})
const sql = postgres(required('SUPABASE_DB_URL'), {
  prepare: false,
  max: 1,
  idle_timeout: 10,
  connect_timeout: 5,
})
const store = postgresStore(async <T>(work: (query: Query) => Promise<T>): Promise<T> => {
  return (await sql.begin(async (tx) =>
    work(async (text, params) => Array.from(await tx.unsafe(text, params))),
  )) as T
})
Deno.serve(
  handler({
    store,
    origins,
    gate: tableGate,
    validateFrame: publicFrame,
    async identify(jwt) {
      const { data, error } = await auth.auth.getClaims(jwt)
      const c = data?.claims
      if (error || c?.role !== 'authenticated' || !c.sub || c.iss !== required('SUPABASE_URL') + '/auth/v1')
        return null
      return c.sub
    },
    // Only explicitly admitted organizers may allocate rooms. Anonymous players
    // with a verified Supabase token may redeem a single-use invitation.
    allowCreate: (uid, msg) =>
      creators.has(uid) && (msg.game !== TABLE_GAME || (msg.mode === 'fixed' && msg.clock === false)),
  }),
)
