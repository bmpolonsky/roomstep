# Roomstep

Keep a multiplayer game in sync by sending commands. Each client runs the game locally. A small HTTP service assigns each command a sequence number, keeps a checkpoint and returns the events a client missed.

Use **fixed** rooms for shared boards where one person owns the session. Use **migrate** rooms when another participant should be able to take over the simulation clock. In both modes, switching the clock leader preserves the players’ identities.

## Install from GitHub

```sh
npm install github:bmpolonsky/roomstep
```

Commit your lockfile for reproducible installs. Append `#<commit-sha>` to pin a revision explicitly. The repository includes compiled ESM and TypeScript declarations. The client has no runtime package dependencies. It uses Fetch, AbortController, Web Crypto and structuredClone in a secure browser context.

## Try it offline

```sh
git clone https://github.com/bmpolonsky/roomstep.git
cd roomstep
node examples/demo.mjs
```

Use Node 24 for this example. Two clients talk to a local SQLite relay through in-process Fetch requests. One changes a counter, the other tries to edit its old value and retries an already accepted roll. Look for `stale` in the event list and a roll count of one. The demo needs no account, port or database setup.

## Define the shared state

In this example both clients can add points. The model runs once per new command, in the order the relay assigned. The optional `advance(state, steps)` hook is for games with a fixed simulation step.

```ts
import { Session, http, invitations, type Model } from '@bmpolonsky/roomstep'

type Score = { points: number }
const score: Model<Score, number> = {
  game: 'score.v1',
  encode: state => ({ points: state.points }),
  decode(data) {
    const points = (data as Score)?.points
    if (!Number.isSafeInteger(points)) throw Error('Invalid score')
    return { points }
  },
  parse: n => n === 1 || n === 2 ? n : null,
  apply(state, n) { state.points += n },
}

function connect(url: string, accessToken: () => Promise<string>, apiKey?: string) {
  return http({ url, accessToken, apiKey })
}
```

Each participant supplies their own transport using `connect` and a current user token. The organizer creates the room and sends only the invited player's entry from `room.guests` to that player.

```ts
const room = invitations('host', ['blue'])
const host = new Session(score, hostTransport, room.owner)
await host.create({ points: 0 }, room.seats, 'fixed')
host.run({ onUpdate: () => console.log(host.state.points), onError: console.error })

// In the guest client, invitation is the received room.guests[0].
const player = new Session(score, playerTransport, invitation)
await player.sync()
player.run({ onUpdate: () => console.log(player.state.points), onError: console.error })
player.send(2)
```

Call `close()` when leaving. After the invitation has been redeemed, the same authenticated user can resume with just `{ room, seat }` and `sync()`. Use a separate seat for every participant. Treat invitation links as secrets.

## Delivery and conflicts

- `send(command, id?)` enqueues a command. Retrying an operation with the same ID and body returns its original sequence. The relay rejects reuse of an ID with a different body. During `run()` a new command wakes the polling loop. Use `await session.sync()` to exchange data manually.
- To persist pending actions across a tab reload, pass `{ store: sessionStorage, partition: userId }` as the fourth constructor argument. Use separate storage keys for separate users. Keep credentials out of commands and snapshots.
- A positive sequence number confirms journal order. Game rules decide whether to apply an event. Model a contested edit with an expected revision. The optional [table model](src/table.ts) shows per-field conflicts, permissions and resolved dice rolls.
- Keep `apply` deterministic and free of external side effects. Record random outcomes or persist the generator state. Change `game` when rules or snapshot formats become incompatible. Only call `advance` through the session. Interpolate graphics separately.
- Clients recover from the most recent checkpoint and replay its tail. A checkpoint also compacts old command payloads. Deduplication keys survive compaction. Use `sync({ reload: true })` to force recovery.
- The clock lease lasts 6.5 seconds. In a migrating room the first caught-up participant to claim an expired lease gets a new epoch. The old tab loses authority over time and checkpoints. A relay outage pauses confirmed progress.

## Pause a clocked room on disconnect

By default a room keeps its original clock and delivery rules. To require all invited seats for a particular game, apply [the presence migration](supabase/migrations/202612140001_presence.sql) and enable a server policy. The SQLite example installs the two extra tables on open. A custom SQLite or D1 adapter needs the portable section of the same migration and transactional access to the new tables.

```ts
import { isObject } from '@bmpolonsky/roomstep'
import { handler, type PresencePolicy } from '@bmpolonsky/roomstep/server'

const presence: PresencePolicy = game => game === 'duel.v2' ? {
  timeoutMs: 9500,
  allowWhilePaused: (_game, _owner, _seat, body) =>
    isObject(body) && body.type === 'resign',
} : undefined

const serve = handler({ ...serverOptions, presence })
```

Use a new game ID when enabling this for an existing game. Upgrade both clients and the relay together. Keep the policy stable for the lifetime of each room. An older client receives `incompatible-room` before it can claim an invitation in a room with this policy. Rooms without the policy still accept older clients. If you call the relay directly, pass the policy as the third argument to `relay(store, gate, presence)`.

`Session` handles the wire fields automatically. Custom clients send `generation: 0` on creation and first sync, then echo `presence.generation` and `presence.checkedAt` as `generation` and `acknowledgedAt` on each sync. Record the active generation on each operation at enqueue time and preserve it across retries. Leave it absent on operations queued while paused.

- Every invited seat is required, including guests who have yet to join. The first contact registers the seat. Subsequent requests acknowledge a recent server response. This lets the relay pause even when requests keep arriving but the player receives no replies. After a timeout, `Session.sync()` can make one extra confirmation request before play resumes. Keep the timeout comfortably above your polling interval and round-trip time.
- The timeout starts at the last recorded heartbeat. Set `writeIntervalMs` to coalesce writes. It defaults to zero and must be shorter than the timeout. A 3000 ms interval can make the last recorded heartbeat up to 3 seconds older than the last successful exchange.
- Read `session.status.paused` and `session.status.missing` to show a waiting screen and disable ordinary input. Keep syncing. Clock leases, migration, checkpoints and reconnection continue on pause. The automatic loop discards elapsed pause time. Manual schedulers should reset their elapsed-time accumulator on resume.
- The server drops ordinary commands while paused. It also drops commands queued before a disconnect or during a pause if delivered after everyone returns. A skipped command clears from the outbox and appears in `status.skipped` for that exchange. Its receipt has `seq: 0` and `skipped: 'paused'`. Accepted and skipped IDs retain their original outcome on retry and count toward the room limit. Skipped commands never reach the game journal.
- Allow only control messages that remain valid across a disconnect. The standard `gate` always checks authorization. Handle explicit resignation and any ready messages in the game model. If your lobby requires control messages before all seats join, include them in `allowWhilePaused`.
- Network presence checks communication in both directions. For games that require a successful first render, also wait for a ready command from each renderer before advancing the simulation. Event-only rooms ignore the policy.

## Run the relay

The package includes the server API at `@bmpolonsky/roomstep/server`. [The HTTP handler](src/server.ts) takes a verified identity provider and a transactional store. Only share data that every participant is allowed to see. The server orders commands and trusts the checkpoint writer. For competitive games, validate the simulation on an authoritative server.

**Local development.** Run `node examples/local.mjs` with `ROOMSTEP_TOKENS` set to a JSON object mapping random bearer tokens to distinct user IDs. The endpoint is `http://127.0.0.1:8787/roomstep`. The default allowed origin is `http://localhost:5173`. This single-process SQLite example is for local testing only.

**Supabase.** Clone the repository and run `npm install` and `npm run compile` to generate the shared function sources. Apply [the migration](supabase/migrations/202612130001_roomstep.sql) once to a test project. It creates a separate, access-restricted schema. Configure exact client origins and organizer user IDs as comma-separated lists.

```sh
supabase secrets set --project-ref "$PROJECT_REF" \
  ROOMSTEP_ORIGINS="$WEB_ORIGIN" ROOMSTEP_CREATORS="$ORGANIZER_UID"
supabase functions deploy roomstep --project-ref "$PROJECT_REF"
```

The function uses `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_DB_URL`. It verifies the signed user JWT, issuer, role and subject inside the function, so gateway JWT verification is disabled only for this endpoint. Keep database credentials server-side. See [the browser example](examples/supabase.ts) for public keys, optional anonymous guest sessions and link handling.

Use `npm run test:remote` to create one temporary room and measure latency on a test deployment. The [smoke test](examples/check-remote.mjs) lists the required environment variables. It needs two different user sessions.

## Operational limits

| Setting | Default |
| --- | --- |
| Seats per room | 16 including the owner |
| Commands | 4 KiB each, 16 per request, 250,000 per room |
| Checkpoint | 512 KiB, every 15 seconds when changed |
| Event-only polling | 900 ms active, 2.4 s after 10 s idle |
| Clocked polling | 180 ms, roughly 20,000 scheduled requests per player-hour |
| Room expiry | 24 hours after the last write or lease renewal |

Measure latency and request volume on your own network. Tune `intervalMs` and `idleMs` or provide another `Transport`. Limit creation and request rates before opening a service to untrusted clients. Expiry blocks access. Schedule physical deletion separately using the database operator role.

```sql
delete from roomstep.rl_rooms
where expires < floor(extract(epoch from now()) * 1000)::bigint;
```

## Development

Run `npm install` and `npm test` on Node 24. Tests exercise retries, reconnects, concurrent claims, compaction and conflicting edits with SQLite. Run `node --test test/presence.stress.mjs` for 24 reproducible scenarios with interrupted requests, lost replies and host migration. Commit regenerated `dist` alongside source changes. Check `git diff --exit-code -- dist` after testing.
