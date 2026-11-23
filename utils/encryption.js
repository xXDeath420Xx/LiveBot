import crypto from 'crypto';
import logger from './logger.js';

/**
 * Encryption utility for sensitive data like bot tokens
 * Uses AES-256-GCM encryption for maximum security
 */
// Key rotation: encrypt always uses BOT_ENCRYPTION_KEY. Decrypt tries BOT_ENCRYPTION_KEY, then
// BOT_ENCRYPTION_KEY_PREVIOUS (when set), so values written under the old key keep working until
// scripts/reencrypt-bot-secrets.mjs has rewritten them.
export class EncryptionService {
    constructor(env = process.env) {
        this.algorithm = 'aes-256-gcm';
        this.key = this.getEncryptionKey(env);
        this.previousKey = this.getPreviousKey(env);
    }

    /**
     * Get or validate encryption key from environment
     */
    getEncryptionKey(env = process.env) {
        if (!env.BOT_ENCRYPTION_KEY) {
            logger.error('[Encryption] BOT_ENCRYPTION_KEY not set in .env file');
            throw new Error('Encryption key not configured');
        }

        // Key should be 32 bytes (64 hex characters)
        const key = Buffer.from(env.BOT_ENCRYPTION_KEY, 'hex');
        if (key.length !== 32) {
            throw new Error('Encryption key must be 32 bytes (64 hex characters)');
        }

        return key;
    }

    /** BOT_ENCRYPTION_KEY_PREVIOUS as a 32-byte key, or null when unset. A malformed value is ignored with a warning. */
    getPreviousKey(env = process.env) {
        const raw = env.BOT_ENCRYPTION_KEY_PREVIOUS;
        if (!raw) return null;
        if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
            logger.warn('[Encryption] BOT_ENCRYPTION_KEY_PREVIOUS is not 64 hex characters; ignoring it');
            return null;
        }
        const key = Buffer.from(raw, 'hex');
        return key.equals(this.key) ? null : key;
    }

    decryptWithKey(encryptedObj, key) {
        const iv = Buffer.from(encryptedObj.iv, 'hex');
        const authTag = Buffer.from(encryptedObj.authTag, 'hex');
        const decipher = crypto.createDecipheriv(this.algorithm, key, iv);
        decipher.setAuthTag(authTag);
        let decrypted = decipher.update(encryptedObj.encryptedData, 'hex', 'utf8');
        decrypted += decipher.final('utf8');
        return decrypted;
    }

    /**
     * Encrypt data (bot tokens, etc.)
     * @param {string} data - Plain text data to encrypt
     * @returns {object} Object containing iv, encryptedData, and authTag
     */
    encrypt(data) {
        try {
            const iv = crypto.randomBytes(16);
            const cipher = crypto.createCipheriv(this.algorithm, this.key, iv);

            let encrypted = cipher.update(data, 'utf8', 'hex');
            encrypted += cipher.final('hex');

            const authTag = cipher.getAuthTag();

            return {
                iv: iv.toString('hex'),
                encryptedData: encrypted,
                authTag: authTag.toString('hex')
            };
        } catch (error) {
            logger.error('[Encryption] Failed to encrypt data:', error);
            throw error;
        }
    }

    /**
     * Decrypt data
     * @param {object} encryptedObj - Object containing iv, encryptedData, and authTag
     * @returns {string} Decrypted plain text
     */
    decrypt(encryptedObj) {
        try {
            return this.decryptWithKey(encryptedObj, this.key);
        } catch (error) {
            if (this.previousKey) {
                try {
                    return this.decryptWithKey(encryptedObj, this.previousKey);
                } catch { /* neither key: report the current-key error below */ }
            }
            logger.error('[Encryption] Failed to decrypt data:', error);
            throw error;
        }
    }

    /**
     * Generate a new encryption key (for setup)
     * @returns {string} 64-character hex string (32 bytes)
     */
    static generateKey() {
        return crypto.randomBytes(32).toString('hex');
    }
}

export default new EncryptionService();
