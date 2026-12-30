/*
 * Which version of the CertiFried Twitch extension is out (SBOT-12). Twitch checks every version before it can be released, so our
 * pages ask Twitch instead of guessing: GET /helix/extensions/released with the app token (no streamer sign-in, no permission), at
 * most every half hour.
 *
 *   PARTS_SINCE                      the first version with the leaderboard and text to speech
 *   extPageUrl()                     where a streamer installs it
 *   createExtRelease({ token, fetchImpl, now, extensionId }).current() → { version, parts } | null
 *       parts: the released version has them. null: Twitch has not answered yet; the pages then say what is true either way.
 *
 * Tested in tests/ext-setup.test.js.
 */
import { extClientId } from '../tts/ext.js';

export const PARTS_SINCE = '1.1.0';
/** The extension's page on Twitch, where a streamer installs it. */
export const extPageUrl = () => `https://dashboard.twitch.tv/extensions/${extClientId()}`;
const FRESH_MS = 30 * 60_000;
const RETRY_MS = 60_000;
const VERSION = /^\d{1,4}(\.\d{1,4}){1,3}$/;

export function versionAtLeast(version, since) {
    const a = String(version).split('.').map(Number);
    const b = String(since).split('.').map(Number);
    for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
    return true;
}

export function createExtRelease({ token = async () => (await import('../../../utils/platforms/twitch.js')).getAccessToken(), fetchImpl = (...a) => fetch(...a),
    now = () => Date.now(), extensionId = extClientId(), clientId = process.env.TWITCH_CLIENT_ID } = {}) {
    let known = null;
    let nextAt = 0;
    let asking = null;
    async function ask() {
        try {
            const res = await fetchImpl(`https://api.twitch.tv/helix/extensions/released?extension_id=${encodeURIComponent(extensionId)}`,
                { headers: { 'Client-Id': clientId || '', Authorization: `Bearer ${await token()}` }, signal: AbortSignal.timeout(4000) });
            const version = (await res.json())?.data?.[0]?.version;
            if (!res.ok || !VERSION.test(String(version))) throw new Error('no version in the answer');
            known = { version, parts: versionAtLeast(version, PARTS_SINCE) };
            nextAt = now() + FRESH_MS;
        } catch { nextAt = now() + RETRY_MS; }
    }
    return {
        /** What is known right away; only the very first call waits for Twitch. */
        async current() {
            if (now() >= nextAt) asking ||= ask().finally(() => { asking = null; });
            if (!known && asking) await asking;
            return known;
        },
    };
}

export const extRelease = createExtRelease();

export default { PARTS_SINCE, extPageUrl, versionAtLeast, createExtRelease, extRelease };
