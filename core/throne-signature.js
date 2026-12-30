/*
 * Is a webhook really from Throne? One place for both receivers: a server's "Instant gift alerts" (dashboard/routes/webhooks/throne.js)
 * and a streamer's own address (dashboard/routes/stream-bot-hooks.js).
 *
 * From Throne's help centre, "How do I set up webhook integration?" (help.throne.com, read 2026-12-29):
 *   X-Signature-Timestamp   Unix time in seconds
 *   X-Signature-Ed25519     hex, 128 characters: an Ed25519 signature over `${timestamp}.${raw body}`, with one key for all of Throne
 *   answer with 2xx within 10 seconds
 * Their example uses createVerify("Ed25519"), which current Node refuses ("Invalid digest"): crypto.verify(null, …) is the way.
 *
 * The signature only says that Throne sent it, not for whom: data.creator_username names the account the gift was for, and whoever
 * takes the event has to compare it. Both receivers do.
 *
 *   throneProblem(rawBody, headers, { now }) → null when it is Throne's, else the reason (for the log)
 *
 * Tested in tests/throne-own-address.test.js.
 */
import crypto from 'node:crypto';

// Throne's public key, the same for everybody. THRONE_WEBHOOK_PUBLIC_KEY_PEM replaces it should Throne ever change it.
const PEM = process.env.THRONE_WEBHOOK_PUBLIC_KEY_PEM || `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAPXbUfxh7XL4SYUVcfhmYMIbxvtR9E9LDd8gPJ1PwSD8=
-----END PUBLIC KEY-----`;
const KEY = (() => { try { return crypto.createPublicKey(PEM); } catch { return null; } })();
/** False: the key from the environment cannot be read, and every delivery is refused. */
export const throneKeyLoaded = !!KEY;

export const SIGNATURE_HEADER = 'x-signature-ed25519';
export const TIMESTAMP_HEADER = 'x-signature-timestamp';
/** Enough for a slow network, too little to play an old delivery back. */
const MAX_AGE_SEC = 300;

/** headers: with small names, as Node gives them. */
export function throneProblem(rawBody, headers, { now = Date.now() } = {}) {
    const signature = String(headers?.[SIGNATURE_HEADER] || '');
    const timestamp = String(headers?.[TIMESTAMP_HEADER] || '');
    if (!signature) return 'missing_signature_header';
    if (!/^\d+$/.test(timestamp)) return 'missing_or_invalid_timestamp';
    const age = Math.abs(now / 1000 - Number(timestamp));
    if (age > MAX_AGE_SEC) return `timestamp_skew_${Math.round(age)}s`;
    if (!KEY || !Buffer.isBuffer(rawBody) || !/^[0-9a-f]{128}$/i.test(signature)) return 'signature_mismatch';
    const message = Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), rawBody]);
    try { return crypto.verify(null, message, KEY, Buffer.from(signature, 'hex')) ? null : 'signature_mismatch'; } catch { return 'signature_mismatch'; }
}

export default { throneProblem, throneKeyLoaded, SIGNATURE_HEADER, TIMESTAMP_HEADER };
