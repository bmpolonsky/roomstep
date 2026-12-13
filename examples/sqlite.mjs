// A single-process local reference store. This is also the integration-test
// database. It uses exactly the application tables and statements from the PG build.
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
const sql = readFileSync(new URL('../supabase/migrations/202612130001_roomstep.sql', import.meta.url), 'utf8')
const tables = sql.split('-- BEGIN PORTABLE')[1].split('-- END PORTABLE')[0]
export function sqlite(filename = ':memory:', time = Date.now) {
  const db = new DatabaseSync(filename)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
  if (!db.prepare("select 1 from sqlite_master where type='table' and name='rl_rooms'").get()) db.exec(tables)
  let tail = Promise.resolve()
  const query = async (statement, params) => {
    const keys = Object.fromEntries(params.map((value, i) => [String(i + 1), value]))
    return db.prepare(statement).all(keys)
  }
  return {
    db,
    close: () => db.close(),
    transaction(_room, work) {
      const promise = tail.then(async () => {
        db.exec('BEGIN IMMEDIATE')
        try {
          const result = await work({ query, now: time() })
          db.exec('COMMIT')
          return result
        } catch (e) {
          db.exec('ROLLBACK')
          throw e
        }
      })
      tail = promise.then(
        () => {},
        () => {},
      )
      return promise
    },
  }
}
