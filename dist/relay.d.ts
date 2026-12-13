import { type Request, type Report } from './protocol.js';
type Param = string | number | null;
export interface Transaction {
    query<T>(sql: string, params: Param[]): Promise<T[]>;
    /** Milliseconds from the database clock, sampled after acquiring the room lock. */
    now: number;
}
export interface Store {
    /** Must serialize by room, commit on success and roll back on error. */
    transaction<T>(room: string, fn: (tx: Transaction) => Promise<T>): Promise<T>;
}
export type Gate = (game: string, owner: string, seat: string, body: unknown) => boolean;
/** uid must come from verified authentication, never from the request body. */
export declare function relay(store: Store, gate?: Gate): (uid: string, msg: Request) => Promise<Report>;
export {};
