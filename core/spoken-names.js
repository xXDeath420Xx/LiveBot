/*
 * What a person chose for hearing themselves read aloud: the name the bot says for them ("Otto says") and the voice their messages
 * are read in. One choice for every server. The name: /setnick, /voice reader my-name (typed) and the Your tools page
 * (/settings/tools). The voice: /voice reader my-voice. Kept in voice_reader_user_voices (migrations 252 and 253).
 *
 *   getUserVoice(userId) · setUserVoice(userId, voice | null)
 *   getUserSpokenName(userId) · setUserSpokenName(userId, name | null)
 *   cleanName(text) → the name as it is kept and said, or null when nothing in it can be said
 *
 * Whether a server uses the name is up to that server: chosenNameIn in core/voice-reader-manager.js.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { registerInvalidator, publishInvalidate } from './cache-bus.js';

export const NAME_MAX = 32;   // as long as a nickname in Discord
const TTL_MS = 5 * 60_000;
const prefsOf = new Map();    // userId -> { voice | null, spokenName | null, expires }

function forgetReaderUserInProcess(userId) { prefsOf.delete(String(userId)); }
// The website, the main bot and the custom bots are processes of their own (cache bus, core/cache-bus.js): all of them say the new name at once.
export function forgetReaderUser(...args) { const r = forgetReaderUserInProcess(...args); publishInvalidate('core/spoken-names.js#forgetReaderUser', args); return r; }
registerInvalidator('core/spoken-names.js#forgetReaderUser', forgetReaderUserInProcess);

async function getUserPrefs(userId) {
    const id = String(userId);
    const hit = prefsOf.get(id);
    if (hit && hit.expires > Date.now()) return hit;
    let prefs = { voice: null, spokenName: null };
    try {
        const [rows] = await pool.execute('SELECT voice, spoken_name FROM voice_reader_user_voices WHERE user_id = ?', [id]);
        if (rows[0]) prefs = { voice: rows[0].voice ?? null, spokenName: rows[0].spoken_name ?? null };
    } catch (err) {
        logger.debug(`[VoiceReader] Could not read user prefs for ${id}: ${err.message}`);
    }
    const entry = { ...prefs, expires: Date.now() + TTL_MS };
    if (prefsOf.size > 5000) prefsOf.clear();
    prefsOf.set(id, entry);
    return entry;
}

/** A member's own reader voice (set with /voice reader my-voice), used in every server. */
export async function getUserVoice(userId) {
    return (await getUserPrefs(userId)).voice;
}

/** The name somebody chose for themselves, used in every server that allows it. */
export async function getUserSpokenName(userId) {
    return (await getUserPrefs(userId)).spokenName;
}

async function saveUserPref(userId, column, value) {
    const id = String(userId);
    await pool.execute(
        `INSERT INTO voice_reader_user_voices (user_id, ${column}) VALUES (?, ?) ON DUPLICATE KEY UPDATE ${column} = VALUES(${column})`,
        [id, value]
    );
    // A row holding neither setting is just noise.
    await pool.execute('DELETE FROM voice_reader_user_voices WHERE user_id = ? AND voice IS NULL AND spoken_name IS NULL', [id]);
    forgetReaderUser(id);
}

export async function setUserVoice(userId, voice) {
    await saveUserPref(userId, 'voice', voice || null);
}

export async function setUserSpokenName(userId, name) {
    await saveUserPref(userId, 'spoken_name', name ? String(name).slice(0, 64) : null);
}

/** The name as it is kept: without mentions, links and markdown, in one line. Null when no letter is left to say. */
export function cleanName(text) {
    const name = String(text ?? '').replace(/https?:\/\/\S+/gi, ' ').replace(/<[^>]{0,120}>/g, ' ').replace(/[\p{Cc}\p{Cf}<>@#*_`~|\\]/gu, ' ').replace(/\s+/g, ' ').trim();
    const short = [...name].slice(0, NAME_MAX).join('').trim();
    return /\p{L}/u.test(short) ? short : null;
}
