/*
 * Text to speech from the CertiFried Twitch extension panel (Wave F, gap #70): the extension backend. Viewers pick a voice,
 * type a message and spend LOYALTY POINTS only. Never Bits: the panel has no Bits products and this file reads no Bits
 * receipt. The same filters, review delay and caps as chat TTS apply (tts/index.js accept()).
 *
 *   extSecret(env) → Buffer | null     the extension secret (the Twitch console shows it base64-encoded; CFX2_TWITCH_EXT_SECRET or
 *                                      TWITCH_EXT_SECRET, the names Greenhouse Tycoon already reads)
 *   extClientId(env) → string          the extension's client id (CORS origin <id>.ext-twitch.tv)
 *   createExtVerifier({ secret, now }) → verify(token) → { opaqueId, userId, channelId, role }   (services/cfx/integrations/
 *                                      twitch-ext.js: HS256, expiry, logged-out viewers refused; userId only after the viewer
 *                                      shared their identity, or the broadcaster on their own channel)
 *   extOrigin(origin, clientId) → boolean    only https://<clientId>.ext-twitch.tv may call (CORS)
 *
 * The panel side is frontend/greenhouse/src/tts-panel.js, in the extension from version 1.1.0 on. The streamer switches it on in the
 * extension's config view on Twitch (dashboard/routes/studio-web-ext-setup.js) or on Studio Web, Text to speech.
 */
import { createTwitchExtVerifier } from '../../../services/cfx/integrations/twitch-ext.js';

export const DEFAULT_EXT_CLIENT_ID = '7k7fn5nym3jx13sdl4d56yxlu0cytp';

export function extSecret(env = process.env) {
    const raw = env.CFX2_TWITCH_EXT_SECRET || env.TWITCH_EXT_SECRET || '';
    if (!raw) return null;
    const buf = Buffer.from(String(raw), 'base64');
    return buf.length >= 16 ? buf : null;
}
export const extClientId = (env = process.env) => String(env.CFX2_TWITCH_EXT_CLIENT_ID || DEFAULT_EXT_CLIENT_ID).replace(/[^a-z0-9]/gi, '').slice(0, 40);

export function createExtVerifier({ secret = extSecret(), now } = {}) {
    const verify = createTwitchExtVerifier({ secret, ...(now ? { now } : {}) });
    return (token) => {
        try { return { ok: true, ...verify(String(token || '').replace(/^Bearer\s+/i, '')) }; } catch (err) {
            const code = String(err?.code || 'UNAUTHORIZED');
            return { ok: false, error: code === 'TWITCH_SIGNED_OUT' ? 'signed_out' : code === 'SIGNIN_UNAVAILABLE' ? 'unavailable' : 'unauthorized' };
        }
    };
}

export function extOrigin(origin, clientId = extClientId()) {
    return typeof origin === 'string' && origin === `https://${clientId}.ext-twitch.tv`;
}

export default { extSecret, extClientId, createExtVerifier, extOrigin, DEFAULT_EXT_CLIENT_ID };
