import { type Request as Message } from './protocol.js';
import { type Gate, type PresencePolicy, type Store } from './relay.js';
export * from './relay.js';
/** PostgreSQL adapter. Transactional advisory locks also serialize simultaneous
 * creates for the same room, where there is no row to lock yet. */
export type Query = (text: string, params: (number | string | null)[]) => Promise<unknown[]>;
export type Begin = <T>(fn: (query: Query) => Promise<T>) => Promise<T>;
export declare function postgresStore(begin: Begin): Store;
export interface ServerOptions {
    store: Store;
    /** Exact web origins. Client origin is never a proof of identity. */
    origins: readonly string[];
    identify(accessToken: string): Promise<string | null>;
    allowCreate?: (uid: string, msg: Extract<Message, {
        action: 'create';
    }>) => boolean;
    gate?: Gate;
    presence?: PresencePolicy;
    validateFrame?: (game: string, state: unknown) => boolean;
}
export declare function handler(options: ServerOptions): (req: Request) => Promise<Response>;
