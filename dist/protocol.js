export class RoomError extends Error {
    code;
    status;
    constructor(code, status = 400) {
        super(code);
        this.code = code;
        this.status = status;
        this.name = 'RoomError';
    }
}
export const MAX_BATCH = 16;
export const PAGE = 64;
export const MAX_SKIP = 20;
export const MAX_FRAME = 512 * 1024;
export const MAX_OP = 4096;
export const LEASE = 6500;
export const ttl = 24 * 60 * 60 * 1000;
export const token = () => crypto.randomUUID();
export function key(value) {
    return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(value);
}
export function isObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}
export function check(ok, code, status = 400) {
    if (!ok)
        throw new RoomError(code, status);
}
export function nat(v) {
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 2147483647;
}
const encoder = new TextEncoder();
/** Stable JSON for hashing. Reject lossy values rather than changing the command. */
export function json(value, limit = MAX_FRAME) {
    function normalize(v, depth) {
        check(depth <= 48, 'too-deep');
        if (v === null || typeof v === 'string' || typeof v === 'boolean')
            return v;
        if (typeof v === 'number' && Number.isFinite(v))
            return v;
        if (Array.isArray(v))
            return v.map((a) => normalize(a, depth + 1));
        check(isObject(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v)), 'invalid-json');
        return Object.fromEntries(Object.keys(v)
            .sort()
            .map((k) => [k, normalize(v[k], depth + 1)]));
    }
    const s = JSON.stringify(normalize(value, 0));
    check(encoder.encode(s).length <= limit, 'too-large', 413);
    return s;
}
export async function hash(text) {
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
