// A single-process local reference store. This is also the integration-test
// database. It uses exactly the application tables and statements from the PG build.
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
function tables(name) {
  const sql = readFileSync(new URL('../supabase/migrations/' + name + '.sql', import.meta.url), 'utf8')
  return sql.split('-- BEGIN PORTABLE')[1].split('-- END PORTABLE')[0]
}
export function sqlite(filename = ':memory:', time = Date.now) {
  const db = new DatabaseSync(filename)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
  const exists = db.prepare("select 1 from sqlite_master where type='table' and name=?")
  if (!exists.get('rl_rooms')) db.exec(tables('202612130001_roomstep'))
  if (!exists.get('rl_presence')) db.exec(tables('202612140001_presence'))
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
