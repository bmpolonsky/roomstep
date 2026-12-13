import { createServer } from 'node:http'
import { handler } from '../dist/server.js'
import { publicFrame, tableGate } from '../dist/table.js'
import { sqlite } from './sqlite.mjs'

// Smoke test on loopback only. Supply distinct, random bearer tokens through
// ROOMSTEP_TOKENS as a JSON object mapping a secret token to a stable subject.
const users = new Map(Object.entries(JSON.parse(process.env.ROOMSTEP_TOKENS ?? '{}')))
if (users.size === 0) throw new Error('Provide ROOMSTEP_TOKENS, see README')
const store = sqlite(process.env.ROOMSTEP_DB ?? './rooms.sqlite')
const serve = handler({
  store,
  gate: tableGate,
  validateFrame: publicFrame,
  origins: (process.env.ROOMSTEP_ORIGINS ?? 'http://localhost:5173').split(','),
  identify: async (token) => users.get(token) ?? null,
})
const server = createServer(async (req, res) => {
  try {
    if (req.url !== '/roomstep') {
      res.writeHead(404).end()
      return
    }
    const request = new Request('http://localhost/roomstep', {
      method: req.method,
      headers: req.headers,
      ...(req.method === 'POST' ? { body: req, duplex: 'half' } : {}),
    })
    const result = await serve(request)
    res.writeHead(result.status, Object.fromEntries(result.headers))
    res.end(Buffer.from(await result.arrayBuffer()))
  } catch {
    res.writeHead(500).end()
  }
})
server.listen(8787, '127.0.0.1', () => console.log('http://127.0.0.1:8787/roomstep'))
