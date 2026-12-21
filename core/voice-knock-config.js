/*
 * Knock to join: the per-server setting (voice_knock_config, migration 547). Kept apart from core/voice-knock.js so
 * the dashboard can save it without loading the voice and audio code. Saved on the Utilities page
 * (POST /manage/:guildId/update-knock); read by the knock listener and the chat-to-voice reader.
 */
import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';

const TTL_MS = 60_000;
const OFF = Object.freeze({ enabled: false, speak: true });
const cache = new Map();   // guildId -> { value, expires }

const on = (v) => v === 1 || v === true || v === '1';

/** { enabled, speak } for a server. No row (or a read failure) = off. */
export async function getKnockConfig(guildId, { db = pool } = {}) {
    const id = String(guildId);
    const hit = cache.get(id);
    if (hit && hit.expires > Date.now()) return hit.value;
    let value = OFF;
    try {
        const [rows] = await db.execute('SELECT enabled, speak FROM voice_knock_config WHERE guild_id = ?', [id]);
        if (rows[0]) value = { enabled: on(rows[0].enabled), speak: on(rows[0].speak) };
    } catch (err) {
        logger.warn(`[VoiceKnock] Could not read config for ${id}: ${err.message}`);
    }
    cache.set(id, { value, expires: Date.now() + TTL_MS });
    return value;
}

/** Save the dashboard form. Returns the saved { enabled, speak }. */
export async function saveKnockConfig(guildId, { enabled, speak }, { db = pool } = {}) {
    const value = { enabled: !!enabled, speak: !!speak };
    await db.execute(
        `INSERT INTO voice_knock_config (guild_id, enabled, speak) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), speak = VALUES(speak)`,
        [String(guildId), value.enabled ? 1 : 0, value.speak ? 1 : 0]);
    invalidateKnockConfig(String(guildId));
    return value;
}

const CHECKED = new Set(['on', '1', 'true', 'yes']);
const ticked = (v) => {
    const last = Array.isArray(v) ? v[v.length - 1] : v;
    return last === true || CHECKED.has(String(last ?? '').toLowerCase());
};

/** The Utilities form: an unticked switch sends nothing, so `knock_sent` marks that the form was the one posted. */
export function knockFormValues(body) {
    return { enabled: ticked(body?.knock_enabled), speak: ticked(body?.knock_speak) };
}

function invalidateLocal(guildId) { cache.delete(String(guildId)); }
export function invalidateKnockConfig(...args) {
    const r = invalidateLocal(...args);
    publishInvalidate('core/voice-knock-config.js#invalidateKnockConfig', args);
    return r;
}
registerInvalidator('core/voice-knock-config.js#invalidateKnockConfig', invalidateLocal);

export function _resetKnockConfigForTests() { cache.clear(); }
