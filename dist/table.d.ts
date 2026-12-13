/** A narrow PUBLIC projection for tabletop games. No World, roll
 * requests, GM notes, private layers, asset URLs or authentication tokens. */
import { type Model } from './protocol.js';
declare const fields: readonly ["hp", "stress", "hope"];
type Track = (typeof fields)[number];
type Gauge = {
    value: number;
    max: number;
    revision: number;
};
type Actor = {
    id: string;
    controller: string | null;
} & Record<Track, Gauge>;
type Piece = {
    id: string;
    actorId: string;
    x: number;
    y: number;
    locked: boolean;
    revision: number;
};
type Receipt = {
    id: string;
    seat: string;
    seq: number;
    result: 'ok' | 'stale' | 'forbidden' | 'missing' | 'invalid';
};
export interface Table {
    sceneId: string;
    actors: Actor[];
    tokens: Piece[];
    rolls: {
        id: string;
        actorId: string;
        hope: number;
        fear: number;
    }[];
    recent: Receipt[];
}
export type Action = {
    type: 'move';
    sceneId: string;
    tokenId: string;
    actorId: string;
    revision: number;
    x: number;
    y: number;
} | {
    type: 'set';
    actorId: string;
    track: Track;
    revision: number;
    value: number;
} | {
    type: 'roll';
    actorId: string;
    hope: number;
    fear: number;
} | {
    type: 'control';
    actorId: string;
    seat: string | null;
};
export declare function parseAction(v: unknown): Action | null;
export declare const TABLE_GAME = "table.v1";
export declare function tableGate(game: string, owner: string, seat: string, body: unknown): boolean;
export declare function validTable(v: unknown): v is Table;
export declare const publicFrame: (game: string, state: unknown) => boolean;
export declare const tableModel: Model<Table, Action>;
export {};
