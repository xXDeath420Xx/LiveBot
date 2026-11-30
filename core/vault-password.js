/*
 * Link passwords for the vault (share links and inbound upload links): scrypt with a random 16-byte salt, stored as
 * `scrypt$<salt hex>$<hash hex>`. Kept in its own module, with no database import, so core/vault-manager.js and
 * core/vault-inbound.js share one implementation.
 */

import crypto from 'crypto';
import { promisify } from 'util';

const scrypt = promisify(crypto.scrypt);

export async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const derived = await scrypt(password, salt, 32);
    return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export async function verifyPassword(password, stored) {
    try {
        const [, saltHex, hashHex] = String(stored).split('$');
        const derived = await scrypt(password, Buffer.from(saltHex, 'hex'), 32);
        return crypto.timingSafeEqual(derived, Buffer.from(hashHex, 'hex'));
    } catch {
        return false;
    }
}
