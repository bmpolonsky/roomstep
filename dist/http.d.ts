import { type Transport } from './protocol.js';
export interface HttpOptions {
    url: string;
    accessToken(): Promise<string | undefined>;
    /** Public Supabase project key only. Never pass server credentials. */
    apiKey?: string;
    timeoutMs?: number;
    fetch?: typeof fetch;
}
export declare function http(options: HttpOptions): Transport;
