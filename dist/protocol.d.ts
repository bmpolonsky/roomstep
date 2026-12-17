/** The backend assigns seat, sequence and tick. No client-supplied identity. */
export type Mode = 'fixed' | 'migrate';
export interface Cursor {
    seq: number;
    tick: number;
}
export interface Presence {
    /** Server time of this response, echoed by the next exchange. */
    checkedAt: number;
    /** Changes when a seat joins or returns after a timeout, independently of the clock lease. */
    generation: number;
    missing: string[];
}
export interface Operation {
    /** Captured when enqueued, never refreshed by retries. */
    generation?: number;
    id: string;
    body: unknown;
}
export interface Entry extends Operation, Cursor {
    seat: string;
}
export interface Frame extends Cursor {
    hash: string;
    state: unknown;
}
export interface RequestBase {
    room: string;
    game: string;
    seat: string;
    instance: string;
    /** Clocked clients send zero before learning the current presence generation. */
    generation?: number;
}
export interface Create extends RequestBase {
    action: 'create';
    seats: Record<string, string>;
    mode: Mode;
    clock: boolean;
    state: unknown;
}
export interface Pull extends RequestBase {
    action: 'sync';
    /** From the last received response, never a client wall clock. */
    acknowledgedAt?: number;
    invitation?: string;
    epoch: number;
    cursor: Cursor | null;
    ops: Operation[];
    takeOver?: boolean;
    toTick?: number;
    checkpoint?: unknown;
}
export type Request = Create | Pull;
export interface Report {
    room: string;
    game: string;
    seat: string;
    owner: string;
    leader: string;
    epoch: number;
    mine: boolean;
    expired: boolean;
    mode: Mode;
    clock: boolean;
    head: Cursor;
    base: Cursor & {
        hash: string;
    };
    frame?: Frame;
    entries: Entry[];
    presence?: Presence;
    /** seq=0 is a final negative receipt. There is no corresponding journal entry. */
    receipts: {
        id: string;
        seq: number;
        skipped?: 'paused';
    }[];
    saved: boolean;
}
export type Transport = (request: Request, signal?: AbortSignal) => Promise<Report>;
export interface Model<S, C> {
    game: string;
    /** Only public simulation data may cross this boundary. */
    encode(state: S): unknown;
    decode(data: unknown): S;
    /** Validate untrusted events before mutating. Ignore malformed commands. */
    parse(data: unknown): C | null;
    apply(state: S, command: C, entry: Entry, owner: string): void;
    /** Consume exactly n fixed steps, independent of render frames. */
    advance?(state: S, n: number): void;
}
export declare class RoomError extends Error {
    readonly code: string;
    readonly status: number;
    constructor(code: string, status?: number);
}
export declare const MAX_BATCH = 16;
export declare const PAGE = 64;
export declare const MAX_SKIP = 20;
export declare const MAX_FRAME: number;
export declare const MAX_OP = 4096;
export declare const LEASE = 6500;
export declare const ttl: number;
export declare const token: () => string;
export declare function key(value: unknown): value is string;
export declare function isObject(v: unknown): v is Record<string, unknown>;
export declare function check(ok: unknown, code: string, status?: number): asserts ok;
export declare function nat(v: unknown): v is number;
/** Stable JSON for hashing. Reject lossy values rather than changing the command. */
export declare function json(value: unknown, limit?: number): string;
export declare function hash(text: string): Promise<string>;
