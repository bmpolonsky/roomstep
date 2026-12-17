import { check, hash, json, key, nat, token, MAX_BATCH, MAX_OP, MAX_SKIP, RoomError, } from "./protocol.js";
export function invitations(owner, guests) {
    check(key(owner) &&
        guests.length <= 15 &&
        guests.every(key) &&
        new Set([owner, ...guests]).size === guests.length + 1, 'bad-seats');
    const room = token();
    const seats = Object.fromEntries(guests.map((seat) => [seat, token()]));
    return {
        owner: { room, seat: owner },
        seats,
        guests: guests.map((seat) => ({ room, seat, invitation: seats[seat] })),
    };
}
export class Session {
    model;
    link;
    member;
    persistence;
    instance = token();
    current;
    seq = 0;
    tick = 0;
    last;
    reload = true;
    queue;
    repairs = 0;
    chain = Promise.resolve();
    storageKey;
    running = false;
    wake;
    stopPump;
    closed = false;
    savedAt = 0;
    attempt;
    /** Use one session per slot per tab. If using persistence pass the signed-in
     * user's stable ID as partition. Credentials are never stored in the outbox. */
    constructor(model, link, member, persistence) {
        this.model = model;
        this.link = link;
        this.member = member;
        this.persistence = persistence;
        this.storageKey = JSON.stringify([
            'roomstep:1',
            member.room,
            model.game,
            member.seat,
            persistence?.partition,
        ]);
        const stored = persistence?.store.getItem(this.storageKey);
        this.queue = stored ? JSON.parse(stored) : [];
        check(Array.isArray(this.queue) && this.queue.every((op) => key(op?.id) && model.parse(op.body) !== null), 'bad-outbox');
    }
    get state() {
        check(this.current !== undefined && !this.reload, 'not-ready', 409);
        return this.current;
    }
    get status() {
        const r = this.last;
        return {
            seq: this.seq,
            tick: this.tick,
            epoch: r?.epoch ?? 0,
            leader: r?.leader ?? '',
            mine: r?.mine ?? false,
            expired: r?.expired ?? true,
            pending: this.queue.length,
            caughtUp: !!r && !this.reload && this.seq === r.head.seq && this.tick === r.head.tick,
            repaired: this.repairs,
            ...(r?.presence && {
                paused: r.presence.missing.length > 0,
                missing: [...r.presence.missing],
                skipped: r.receipts.filter((a) => a.skipped).map((a) => a.id),
            }),
        };
    }
    get activeGeneration() {
        const presence = this.last?.presence;
        return presence && !presence.missing.length ? presence.generation : undefined;
    }
    get pending() {
        return this.queue.map((op) => op.id);
    }
    replace(ops) {
        this.persistence?.store.setItem(this.storageKey, JSON.stringify(ops));
        this.queue = ops;
    }
    /** Check status.skipped for terminal pause rejections. Game rules decide legality. */
    send(command, id = token()) {
        check(!this.closed && key(id), 'bad-operation');
        const body = JSON.parse(json(command, MAX_OP));
        check(this.model.parse(body) !== null, 'invalid-command');
        const existing = this.queue.find((o) => o.id === id);
        if (existing)
            check(json(existing.body) === json(body), 'id-reused', 409);
        else {
            check(this.queue.length < 256, 'outbox-full', 409);
            const op = { id, body };
            const generation = this.activeGeneration;
            if (generation !== undefined)
                op.generation = generation;
            this.replace([...this.queue, op]);
            this.wake?.();
        }
        return id;
    }
    /** Removes an unsent/poisoned item, never undoes an already committed event. */
    discard(id) {
        this.replace(this.queue.filter((o) => o.id !== id));
    }
    base() {
        return {
            room: this.member.room,
            seat: this.member.seat,
            game: this.model.game,
            instance: this.instance,
            ...(this.model.advance && { generation: this.last?.presence?.generation ?? 0 }),
        };
    }
    async call(request) {
        check(!this.closed, 'closed', 410);
        const ctrl = (this.attempt = new AbortController());
        const r = await this.link(request, ctrl.signal);
        check(!this.closed, 'closed', 410);
        return r;
    }
    // Follow up without repeating any commands, elapsed time or checkpoint.
    async refresh(reply, cursor, takeOver = false) {
        const req = { ...this.base(), action: 'sync', cursor, epoch: reply.epoch, ops: [], takeOver };
        if (reply.presence) {
            req.generation = reply.presence.generation;
            req.acknowledgedAt = reply.presence.checkedAt;
        }
        const next = await this.call(req);
        return { ...next, receipts: reply.receipts, saved: reply.saved };
    }
    serial(work) {
        const result = this.chain.then(work);
        this.chain = result.then(() => { }, () => { });
        return result;
    }
    create(initial, seats, mode = 'fixed') {
        const req = JSON.parse(json({
            ...this.base(),
            action: 'create',
            mode,
            seats,
            clock: !!this.model.advance,
            state: this.model.encode(initial),
        }, 540 * 1024));
        return this.serial(async () => {
            check(!this.last, 'already-open');
            await this.accept(await this.call(req));
            this.savedAt = Date.now();
            return this.status;
        });
    }
    sync(options = {}) {
        // Capture intent before serialization. An earlier queued sync can finish
        // a pause before this request is sent, invalidating its elapsed steps.
        const generation = this.activeGeneration;
        return this.serial(async () => {
            const count = options.steps ?? 0;
            check(nat(count) && count <= MAX_SKIP && (!count || this.model.advance), 'bad-advance');
            const cur = options.reload || this.reload ? null : { seq: this.seq, tick: this.tick };
            const canLead = !!cur && this.status.mine && this.status.caughtUp;
            const req = {
                ...this.base(),
                action: 'sync',
                cursor: cur,
                epoch: this.status.epoch,
                ops: this.queue.slice(0, MAX_BATCH),
                takeOver: options.takeOver !== false,
            };
            if (!this.last && this.member.invitation)
                req.invitation = this.member.invitation;
            if (this.last?.presence)
                req.acknowledgedAt = this.last.presence.checkedAt;
            const sameRun = !this.last?.presence || (generation !== undefined && generation === this.activeGeneration);
            if (canLead && count && sameRun)
                req.toTick = this.tick + count;
            if (canLead && options.checkpoint)
                req.checkpoint = this.model.encode(this.state);
            let reply = await this.call(req);
            // After a long outage, prove the return path works before resuming.
            // At most one confirmation per sync, even on a very slow connection.
            if (reply.presence?.missing.includes(this.member.seat))
                reply = await this.refresh(reply, cur, req.takeOver);
            // Compare hashes only when the local cursor identifies the same instant.
            const proof = reply.base;
            const changed = this.last?.base.seq !== proof.seq ||
                this.last?.base.tick !== proof.tick ||
                this.last.base.hash !== proof.hash;
            if (!reply.frame && cur && !reply.saved && changed) {
                // A client can already be *past* a new frame. Comparing unlike ticks
                // would be meaningless; replay the short tail from that frame instead.
                if (proof.seq !== cur.seq ||
                    proof.tick !== cur.tick ||
                    (await hash(json(this.model.encode(this.state)))) !== proof.hash) {
                    this.reload = true;
                    this.repairs++;
                    reply = await this.refresh(reply, null);
                }
            }
            await this.accept(reply);
            if (reply.saved)
                this.savedAt = Date.now();
            const ack = new Set(reply.receipts.map((a) => a.id));
            if (ack.size)
                this.replace(this.queue.filter((op) => !req.ops.includes(op) || !ack.has(op.id)));
            return this.status;
        });
    }
    async accept(r) {
        check(r.room === this.member.room &&
            r.seat === this.member.seat &&
            r.game === this.model.game &&
            r.clock === !!this.model.advance &&
            r.epoch >= (this.last?.epoch ?? 0), 'incompatible-room', 409);
        // A partially applied mutable simulation must never be used as a new base.
        this.reload = true;
        if (r.frame) {
            const frame = r.frame;
            check(frame.seq === r.base.seq &&
                frame.tick === r.base.tick &&
                (await hash(json(frame.state))) === r.base.hash, 'corrupt-frame', 409);
            this.current = this.model.decode(frame.state);
            this.seq = frame.seq;
            this.tick = frame.tick;
        }
        const state = this.current;
        check(state !== undefined && this.seq >= r.base.seq && this.tick >= r.base.tick, 'missing-frame', 409);
        const advance = (to) => {
            check(nat(to) && to >= this.tick && to <= r.head.tick, 'clock-order', 409);
            if (to > this.tick)
                this.model.advance?.(state, to - this.tick);
            this.tick = to;
        };
        for (const e of r.entries) {
            check(e.seq === this.seq + 1 && e.seq <= r.head.seq && key(e.seat) && key(e.id), 'journal-gap', 409);
            advance(e.tick);
            const command = this.model.parse(e.body);
            if (command !== null)
                this.model.apply(state, command, e, r.owner);
            this.seq = e.seq;
        }
        // A paginated page can end in the middle of a tick.
        if (this.seq === r.head.seq)
            advance(r.head.tick);
        else
            check(this.seq < r.head.seq && r.entries.length, 'journal-gap', 409);
        this.last = r;
        this.reload = false;
    }
    /** A single flight at a time. The loop and transport are independent:
     * manual sync() works with a game's own scheduler as well. */
    run(options = {}) {
        check(!this.running && !this.closed, 'already-running');
        const period = options.intervalMs ?? (this.model.advance ? 180 : 900);
        const step = options.stepMs ?? 50;
        const idle = options.idleMs ?? Math.max(period, 2400);
        check(Number.isFinite(idle) && idle >= period, 'bad-idle-period');
        check(Number.isFinite(period) && period >= 25 && Number.isFinite(step) && step >= 1, 'bad-period');
        this.running = true;
        let timer, stopped = false, failures = 0, clock = Date.now(), clockGeneration = this.activeGeneration, activeAt = clock;
        const stop = () => {
            if (stopped)
                return;
            stopped = true;
            this.running = false;
            this.wake = undefined;
            this.stopPump = undefined;
            clearTimeout(timer);
        };
        const repeat = async () => {
            if (stopped || this.closed)
                return;
            timer = undefined;
            const now = Date.now(), prev = this.status;
            const sameRun = !prev.paused && clockGeneration === this.activeGeneration;
            const steps = this.model.advance && prev.mine && prev.caughtUp && sameRun
                ? Math.max(0, Math.min(MAX_SKIP, Math.floor((now - clock) / step)))
                : 0;
            let wait = period;
            try {
                const due = now - this.savedAt >= (options.checkpointMs ?? 15000);
                const dirty = prev.seq !== (this.last?.base.seq ?? 0) || prev.tick !== (this.last?.base.tick ?? 0);
                const next = await this.sync({ steps, checkpoint: due && dirty, takeOver: options.takeOver });
                if (stopped || this.closed)
                    return;
                if (prev.paused || next.paused || clockGeneration !== this.activeGeneration)
                    clock = Date.now();
                else if (!prev.mine || !next.mine || steps === MAX_SKIP || prev.epoch !== next.epoch)
                    clock = now;
                else
                    clock += steps * step;
                clockGeneration = this.activeGeneration;
                failures = 0;
                if (prev.pending || prev.seq !== next.seq || prev.epoch !== next.epoch)
                    activeAt = now;
                const cadence = !this.model.advance && now - activeAt >= 10000 ? idle : period;
                wait = next.caughtUp && !next.pending ? Math.max(10, cadence - (Date.now() - now)) : 0;
                options.onUpdate?.(next);
            }
            catch (e) {
                if (stopped || this.closed)
                    return;
                if (e instanceof RoomError &&
                    e.status < 500 &&
                    e.status !== 429 &&
                    e.code !== 'journal-gap' &&
                    e.code !== 'corrupt-frame')
                    stop();
                wait = Math.min(4000, 200 * 2 ** Math.min(5, failures++)) + Math.random() * 80;
                options.onError?.(e);
            }
            if (!stopped && !this.closed)
                timer = setTimeout(repeat, !failures && this.queue.length ? 0 : wait);
        };
        this.wake = () => {
            if (timer !== undefined && !failures) {
                clearTimeout(timer);
                timer = setTimeout(repeat, 0);
            }
        };
        this.stopPump = stop;
        void repeat();
        return stop;
    }
    close() {
        this.closed = true;
        this.stopPump?.();
        this.attempt?.abort();
    }
}
