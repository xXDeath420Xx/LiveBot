/*
 * Who "Your voice" (/stream/bot/voice) is for: people with an invitation that was not withdrawn, and people who have a voice. The
 * menus, the list under "More" on the stream bot's start page and the search in the menu show the page only to them; the page
 * itself keeps its own check (service.js state()).
 *
 *   hasOwnVoice(userId, { db, now })  → true | false, never throws
 *
 * Every page asks, so the few names are read at most once a minute per process. When they cannot be read, the last list stays; without
 * one (or before migration 476 ran) nobody sees the page in a menu. Tested in tests/voice-menu.test.js.
 */
import pool from '../../utils/db.js';

const KEEP_MS = 60_000;
let people = new Set(), readAt = -Infinity, reading = null;

async function read(db, at) {
    try {
        const [rows] = await db.query(`SELECT user_id AS id FROM voice_clone_invites WHERE revoked_at IS NULL
                                       UNION SELECT live_owner FROM voice_clone_voices WHERE live_owner IS NOT NULL`);
        people = new Set(rows.map((r) => String(r.id)));
    } catch { /* the last list */ }
    readAt = at;
}

export async function hasOwnVoice(userId, { db = pool, now = Date.now() } = {}) {
    if (now - readAt >= KEEP_MS) await (reading ||= read(db, now).finally(() => { reading = null; }));
    return people.has(String(userId));
}

export default { hasOwnVoice };
