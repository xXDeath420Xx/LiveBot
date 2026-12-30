/*
 * Restream (Multicast) in /privacy (H-824): what hangs off the member's own stream key instead of a Twitch or Kick sign-in
 * (those are in platform-accounts-privacy.js). Called from core/stream-bot/privacy.js.
 *
 * stream_keys (owner_type 'discord', owner_id) is the key they stream to; under it are the destinations they typed in by
 * hand, each with its address and stream key, and the log of their streams. No column there is a member id the /privacy
 * discovery knows, so they used to survive a delete. Exported without any key or address.
 */

const missing = (err) => err?.code === 'ER_NO_SUCH_TABLE';

const OWN_KEYS = (keys) => `SELECT id FROM \`${keys}\` WHERE owner_type = 'discord' AND owner_id = ?`;

/** The member's own stream key (when it was made and used), their typed-in destinations and the log of their streams: no key, no address. */
export async function restreamExport(db, ownerId, { keys = 'stream_keys', destinations = 'stream_destinations', sessions = 'stream_sessions', rowLimit = 1000 } = {}) {
    const out = {};
    if (!db || !ownerId) return out;
    const read = async (name, sql) => {
        try { const [rows] = await db.query(sql, [String(ownerId)]); if (rows.length) out[name] = rows; } catch (err) { if (!missing(err)) throw err; }
    };
    await read('stream_key', `SELECT label, enabled, created_at, last_used_at FROM \`${keys}\` WHERE owner_type = 'discord' AND owner_id = ?`);
    await read('destinations', `SELECT platform, name, enabled, priority, created_at FROM \`${destinations}\` WHERE account_id IS NULL AND stream_key_id IN (${OWN_KEYS(keys)}) ORDER BY id`);
    await read('streams', `SELECT status, started_at, ended_at, duration_seconds, destinations_count FROM \`${sessions}\` WHERE stream_key_id IN (${OWN_KEYS(keys)}) ORDER BY id DESC LIMIT ${Number(rowLimit) || 1000}`);
    return out;
}

/** Remove them. The foreign keys cascade from the key too; each table is deleted by itself so that the counts are right. → { table: n } */
export async function restreamDelete(db, ownerId, { keys = 'stream_keys', destinations = 'stream_destinations', sessions = 'stream_sessions' } = {}) {
    const out = {};
    if (!db || !ownerId) return out;
    const drop = async (table, where) => {
        try { const [r] = await db.query(`DELETE FROM \`${table}\` WHERE ${where}`, [String(ownerId)]); if (r?.affectedRows) out[table] = r.affectedRows; } catch (err) { if (!missing(err)) throw err; }
    };
    await drop(destinations, `stream_key_id IN (${OWN_KEYS(keys)})`);
    await drop(sessions, `stream_key_id IN (${OWN_KEYS(keys)})`);
    await drop(keys, "owner_type = 'discord' AND owner_id = ?");
    return out;
}

export default { restreamExport, restreamDelete };
