/*
 * Requests from the CertiFried Twitch extension (its panel and its config view): who asks, for which channel, and the CORS headers.
 * One place for the leaderboard (dashboard/routes/studio-web-ext-board.js), text to speech (studio-web-tts.js) and the config view
 * (studio-web-ext-setup.js).
 *
 *   extCors(req, res, methods) → boolean      CORS for https://<client id>.ext-twitch.tv and nobody else. No cookie is used.
 *   extToken(req, res, { verify, methods }) → { opaqueId, userId, channelId, role } | null (already answered 401 or 503)
 *                                             the channel and the role only ever come from this checked token, never from the request
 *   linkedProfile(sb, channelId) → profile | null      the switched-on CertiFried profile the Twitch channel is linked to. A database
 *                                             that does not answer throws: "not linked" would be a wrong answer.
 *
 * Tested in tests/ext-setup.test.js, tests/wave-h-ext-board.test.js and tests/wave-f-routes.test.js.
 */
import { extOrigin } from '../tts/ext.js';

export function extCors(req, res, methods = 'GET, OPTIONS') {
    const origin = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    if (!extOrigin(origin)) return false;
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', methods);
    res.setHeader('Access-Control-Max-Age', '600');
    return true;
}

/** The answer to a browser's CORS question before the real request. */
export const extPreflight = (methods) => (req, res) => res.status(extCors(req, res, methods) ? 204 : 403).end();

export function extToken(req, res, { verify, methods } = {}) {
    extCors(req, res, methods);
    res.setHeader('Cache-Control', 'no-store');
    const t = verify(req.headers.authorization);
    if (t.ok) return t;
    res.status(t.error === 'unavailable' ? 503 : 401).json({ ok: false, error: t.error });
    return null;
}

export async function linkedProfile(sb, channelId) {
    const [hit] = await sb.store.profilesForChannel('twitch', String(channelId));
    const profile = hit ? await sb.store.getProfile(hit.profileId) : null;
    return profile?.enabled ? profile : null;
}

export default { extCors, extPreflight, extToken, linkedProfile };
