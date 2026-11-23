/*
 * Stream bot wave 4b data in /privacy (migration 486), called from core/stream-bot/privacy.js for a streamer's own profile.
 *
 *   wave4bExport(db, profileId, prefix) → { decks, deck_keys, countdowns }   the streamer's decks and buttons, their phone keys
 *                                         (name, which buttons, when made and last used; never the key or its hash) and running
 *                                         countdowns
 *   wave4bDelete(db, profileId, prefix) → { widget_moderation }   kill-switch rows of the profile's custom widgets (no FK, so
 *                                         they are removed here, before the overlays go). Decks, keys and countdowns go with the
 *                                         profile (FK cascade).
 * Nothing here holds viewer data. Nothing throws before migration 486 has run.
 */
const parse = (v, d) => { if (v == null) return d; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return d; } };

export async function wave4bExport(db, profileId, prefix = 'stream_bot_') {
    const out = {};
    if (!profileId) return out;
    const T = (n) => `\`${prefix}${n}\``;
    try {
        const [decks] = await db.query(`SELECT id, name, layout, created_at, updated_at FROM ${T('decks')} WHERE profile_id = ? ORDER BY id`, [profileId]);
        if (decks.length) out.decks = decks.map((d) => ({ id: Number(d.id), name: d.name, layout: parse(d.layout, {}), created_at: d.created_at, updated_at: d.updated_at }));
        const [keys] = await db.query(`SELECT k.deck_id, k.label, k.allowed, k.created_at, d.last_seen_at, d.revoked_at FROM ${T('deck_keys')} k JOIN ${T('devices')} d ON d.id = k.device_id
            WHERE k.profile_id = ? ORDER BY k.device_id`, [profileId]);
        if (keys.length) out.deck_keys = keys.map((k) => ({ deck_id: Number(k.deck_id), label: k.label, buttons: parse(k.allowed, null) || 'all', created_at: k.created_at, last_used_at: k.last_seen_at, revoked_at: k.revoked_at }));
        const [cds] = await db.query(`SELECT name, data, ends_at, updated_at FROM ${T('countdowns')} WHERE profile_id = ? ORDER BY name`, [profileId]);
        if (cds.length) out.countdowns = cds.map((c) => ({ name: c.name, ...parse(c.data, {}), ends_at: c.ends_at, updated_at: c.updated_at }));
    } catch { /* migration 486 not run yet */ }
    return out;
}

export async function wave4bDelete(db, profileId, prefix = 'stream_bot_') {
    const out = {};
    if (!profileId) return out;
    try {
        const [r] = await db.query(`DELETE m FROM \`${prefix}widget_moderation\` m JOIN \`${prefix}overlays\` o ON o.id = m.overlay_id WHERE o.profile_id = ? AND o.type = 'widget'`, [profileId]);
        if (r.affectedRows) out[`${prefix}widget_moderation`] = r.affectedRows;
    } catch { /* migration 486 not run yet */ }
    return out;
}

export default { wave4bExport, wave4bDelete };
