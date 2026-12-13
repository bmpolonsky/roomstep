import { RoomError } from "./protocol.js";
export function http(options) {
    const url = new URL(options.url);
    if (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))
        throw new RoomError('https-required');
    return async (msg, signal) => {
        const token = await options.accessToken();
        if (!token)
            throw new RoomError('not-signed-in', 401);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        if (signal?.aborted)
            cancel();
        signal?.addEventListener('abort', cancel, { once: true });
        const timer = setTimeout(cancel, options.timeoutMs ?? 8000);
        try {
            const headers = {
                'content-type': 'application/json',
                authorization: 'Bearer ' + token,
            };
            if (options.apiKey)
                headers.apikey = options.apiKey;
            const result = await (options.fetch ?? fetch)(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(msg),
                signal: controller.signal,
                credentials: 'omit',
                redirect: 'error',
                cache: 'no-store',
            });
            if (!result.ok) {
                const body = await result.json().catch(() => null);
                throw new RoomError(typeof body?.error === 'string' ? body.error : 'http-' + result.status, result.status);
            }
            return (await result.json());
        }
        finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', cancel);
        }
    };
}
