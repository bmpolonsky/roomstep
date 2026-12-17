import { type Cursor, type Mode, type Model, type Transport } from './protocol.js';
export interface Seat {
    room: string;
    seat: string;
    invitation?: string;
}
export interface Outbox {
    getItem(key: string): string | null;
    setItem(key: string, data: string): void;
}
export declare function invitations(owner: string, guests: string[]): {
    owner: {
        room: string;
        seat: string;
    };
    seats: {
        [k: string]: string;
    };
    guests: {
        room: string;
        seat: string;
        invitation: string;
    }[];
};
export interface Status extends Cursor {
    epoch: number;
    leader: string;
    mine: boolean;
    expired: boolean;
    caughtUp: boolean;
    pending: number;
    repaired: number;
    /** Present only in rooms with server-side pause enabled. */
    paused?: boolean;
    missing?: string[];
    /** Operation IDs discarded by the server in this exchange. */
    skipped?: string[];
}
type Step = {
    steps?: number;
    checkpoint?: boolean;
    takeOver?: boolean;
    reload?: boolean;
};
type Pump = {
    /** Desired wall-clock time per fixed step, e.g. 50 for 20 Hz. */
    stepMs?: number;
    intervalMs?: number;
    /** For event-only rooms, idle polling begins after 10 seconds without activity. */
    idleMs?: number;
    checkpointMs?: number;
    onUpdate?: (status: Status) => void;
    onError?: (error: unknown) => void;
    takeOver?: boolean;
};
export declare class Session<S, C> {
    private readonly model;
    private readonly link;
    readonly member: Seat;
    private readonly persistence?;
    readonly instance: string;
    private current?;
    private seq;
    private tick;
    private last?;
    private reload;
    private queue;
    private repairs;
    private chain;
    private readonly storageKey;
    private running;
    private wake?;
    private stopPump?;
    private closed;
    private savedAt;
    private attempt?;
    /** Use one session per slot per tab. If using persistence pass the signed-in
     * user's stable ID as partition. Credentials are never stored in the outbox. */
    constructor(model: Model<S, C>, link: Transport, member: Seat, persistence?: {
        store: Outbox;
        partition: string;
    } | undefined);
    get state(): S;
    get status(): Status;
    private get activeGeneration();
    get pending(): string[];
    private replace;
    /** Check status.skipped for terminal pause rejections. Game rules decide legality. */
    send(command: C, id?: string): string;
    /** Removes an unsent/poisoned item, never undoes an already committed event. */
    discard(id: string): void;
    private base;
    private call;
    private refresh;
    private serial;
    create(initial: S, seats: Record<string, string>, mode?: Mode): Promise<Status>;
    sync(options?: Step): Promise<Status>;
    private accept;
    /** A single flight at a time. The loop and transport are independent:
     * manual sync() works with a game's own scheduler as well. */
    run(options?: Pump): () => void;
    close(): void;
}
export {};
