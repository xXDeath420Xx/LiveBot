/*
 * Secrets at rest in ordinary columns (privacy 2026-11-22): Discord webhook URLs, third-party and CertiFried ingest
 * stream keys, the Ko-fi webhook token, link tokens, and the Discord access token in a dashboard session.
 *
 *   sealSecret(plain)  → 'enc1:<iv>:<authTag>:<data>' (hex; AES-256-GCM with BOT_ENCRYPTION_KEY via utils/encryption.js)
 *   openSecret(value)  → the plain text. A value without the prefix is returned as it is, so rows written before the
 *                        migration (and staging's scrubbed copies) keep working; a sealed value that no key opens
 *                        throws (a wrong key must not look like an empty secret).
 *   isSealed(value)    → true for an 'enc1:' value
 *   lookupHash(plain)  → SHA-256 hex, for columns that are looked up by the secret (WHERE x_hash = ?): a sealed value
 *                        has a random IV, so equality on the sealed column can never match.
 *
 * The cipher is loaded lazily: importing this file never needs the key (tests and the relay's code paths that only
 * compare hashes).
 */
import crypto from 'node:crypto';

export const SEAL_PREFIX = 'enc1:';
let cipher = null;

async function service() {
    if (!cipher) cipher = (await import('./encryption.js')).default;
    return cipher;
}

/** Tests only: use this { encrypt, decrypt } object (an EncryptionService built with a test key); null restores. */
export function _setCipherForTests(next) { cipher = next; }

export function isSealed(value) {
    return typeof value === 'string' && value.startsWith(SEAL_PREFIX);
}

export async function sealSecret(plain) {
    if (plain === null || plain === undefined || plain === '') return plain;
    if (isSealed(plain)) return plain;   // never seal twice
    const e = (await service()).encrypt(String(plain));
    return `${SEAL_PREFIX}${e.iv}:${e.authTag}:${e.encryptedData}`;
}

export async function openSecret(value) {
    if (!isSealed(value)) return value;
    const [iv, authTag, encryptedData] = value.slice(SEAL_PREFIX.length).split(':');
    if (!iv || !authTag || encryptedData === undefined) throw new Error('malformed sealed value');
    return (await service()).decrypt({ iv, authTag, encryptedData });
}

export function lookupHash(plain) {
    return crypto.createHash('sha256').update(String(plain ?? ''), 'utf8').digest('hex');
}

export default { sealSecret, openSecret, isSealed, lookupHash, SEAL_PREFIX };
