// CertiFried's own answers for the extension: which parts a channel shows, its leaderboard, text to speech and the switches in the
// config view. The game has its own API (api.js).
//
// Fetched URLs (Twitch guideline 2.12): https://certifriedmultitool.com/stream/bot/api/ext/..., with the token Twitch gives the page
// (Authorization: Bearer). Nothing is kept on the viewer's device, there is no Bits product and nothing can be bought.
import { apiOrigin, REQUEST_TIMEOUT_MS } from '../config.js';
import { onToken, reviewState } from './twitch.js';

const API = `${apiOrigin()}/stream/bot/api/ext`;
let token = null;
onToken((auth) => { token = (auth && auth.token) || null; });

/** Ask CertiFried: what the server says, with ok and the HTTP code. A failed connection is an answer too: { ok: false, code: 0, message }. */
export async function ask(method, path, body = null) {
    if (!token) return { ok: false, code: 0, message: 'Twitch has not signed this page in yet.' };
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), REQUEST_TIMEOUT_MS);
    try {
        const res = await fetch(`${API}/${path}`, {
            method,
            signal: stop.signal,
            headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined
        });
        const data = await res.json().catch(() => ({}));
        return { ...data, ok: res.ok && data.ok !== false, code: res.status };
    } catch {
        return { ok: false, code: 0, message: 'The connection failed. Try again.' };
    } finally {
        clearTimeout(timer);
    }
}

/** Example data is only for Twitch's reviewers: a released panel treats a channel that has some as a channel with nothing on. */
export const usable = (answer) => answer.ok && (!answer.example || reviewState());
export const EXAMPLE_NOTE = 'Example data for the review of this version. The names are made up.';
