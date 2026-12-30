/*
 * /privacy export and delete for data keyed by a Twitch or Kick account rather than a Discord id (2026-11-22):
 * Twitch analytics viewer data (sampled chat text, chat notifications, chatter sightings, follows, subs, Bits...),
 * the Tokes chat bot (its users, sign-ins, profiles and per-channel stats) and the KumaBot Defender lists.
 *
 * Called with the accounts linked to a member's Discord account (core/privacy-manager.js, through
 * core/stream-bot/privacy.js viewerAccounts) or the accounts a viewer signed in with on /privacy/viewer.
 *
 *   platformExport(db, accounts, { rowLimit }) → { tables: { name: { total, rows, note? } }, withheld: { table: n } }
 *   platformDelete(db, accounts)               → { deleted: { table: n } }
 *
 * Kinds (PLATFORM_TABLES): delete = exported and deleted; keep = exported, not deleted (reason in `note`);
 * safety = counted in the export (moderation records: the channel's staff can be asked), never deleted.
 * Every table here is listed as module 'platform' in core/privacy-map.js.
 */
const ID = /^[A-Za-z0-9_-]{1,64}$/;

const TOKES_CHANNEL_ON_PLATFORM = "channel_id IN (SELECT id FROM tokes_channels WHERE platform = ?)";

/** { table, column, platform: 'twitch' | 'kick' | 'any', platformColumn?, scope? (SQL with one ? for the platform), kind, note? } */
export const PLATFORM_TABLES = Object.freeze([
    // Twitch analytics: viewer-level data a streamer's server collected about this account.
    { table: 'twitch_chat_message_samples', column: 'chatter_user_id', platform: 'twitch', kind: 'delete' },
    { table: 'twitch_chat_notifications', column: 'chatter_user_id', platform: 'twitch', kind: 'delete' },
    { table: 'twitch_chatter_sightings', column: 'chatter_user_id', platform: 'twitch', kind: 'delete' },
    { table: 'twitch_follower_changes', column: 'user_id', platform: 'twitch', kind: 'delete' },
    { table: 'twitch_sub_endings', column: 'user_id', platform: 'twitch', kind: 'delete' },
    { table: 'twitch_bits_usage', column: 'user_id', platform: 'twitch', kind: 'delete' },
    { table: 'twitch_resub_messages', column: 'user_id', platform: 'twitch', kind: 'delete' },
    { table: 'twitch_redemption_events', column: 'redeemer_user_id', platform: 'twitch', kind: 'delete' },
    { table: 'twitch_shoutout_events', column: 'counterpart_user_id', platform: 'twitch', kind: 'delete' },
    { table: 'twitch_vip_mod_changes', column: 'target_user_id', platform: 'twitch', kind: 'delete' },
    { table: 'twitch_account_cache', column: 'user_id', platform: 'twitch', kind: 'delete' },
    { table: 'twitch_channel_editors', column: 'user_id', platform: 'twitch', kind: 'delete' },
    { table: 'twitch_role_sync_members', column: 'twitch_user_id', platform: 'twitch', kind: 'delete' },
    { table: 'twitch_link_refusals', column: 'twitch_user_id', platform: 'twitch', kind: 'delete' },
    { table: 'schedule_users', column: 'twitch_id', platform: 'twitch', kind: 'delete' },
    { table: 'twitch_clips_catalog', column: 'creator_id', platform: 'twitch', kind: 'keep', note: 'Public clips you made on a streamer\'s channel, catalogued for that channel (they stay while the clip exists on Twitch).' },
    // Moderation records about the account in a streamer's channel: counts only.
    { table: 'twitch_ai_mod_queue', column: 'chatter_user_id', platform: 'twitch', kind: 'safety' },
    { table: 'twitch_mod_actions', column: 'target_user_id', platform: 'twitch', kind: 'safety' },
    { table: 'twitch_unban_events', column: 'target_user_id', platform: 'twitch', kind: 'safety' },
    { table: 'twitch_unban_requests', column: 'user_id', platform: 'twitch', kind: 'safety' },
    { table: 'twitch_automod_held', column: 'user_id', platform: 'twitch', kind: 'safety' },
    { table: 'twitch_suspicious_users', column: 'user_id', platform: 'twitch', kind: 'safety' },
    { table: 'twitch_known_bot_checks', column: 'user_id', platform: 'twitch', kind: 'safety' },
    // KumaBot Defender shared lists (Twitch and Kick): counts only, kept (appeals: support).
    { table: 'kbd_banlist', column: 'platform_user_id', platform: 'any', platformColumn: 'platform', kind: 'safety' },
    { table: 'kbd_unbanlist', column: 'platform_user_id', platform: 'any', platformColumn: 'platform', kind: 'safety' },
    { table: 'kbd_link_offenses', column: 'platform_user_id', platform: 'any', platformColumn: 'platform', kind: 'safety' },
    // /privacy/viewer "Stop collection from now on" (core/viewer-optouts.js, migration 548): kept so the choice keeps working.
    { table: 'viewer_privacy_optouts', column: 'platform_user_id', platform: 'any', platformColumn: 'platform', kind: 'keep', note: 'Your choice to stop future collection. It is kept after a delete so the stream bot keeps leaving you out; change it on /privacy/viewer.' },
    // Tokes chat bot: per-viewer records.
    { table: 'tokes_profiles', column: 'platform_user_id', platform: 'any', platformColumn: 'platform', kind: 'delete' },
    { table: 'tokes_spark_claims', column: 'platform_user_id', platform: 'any', platformColumn: 'platform', kind: 'delete' },
    { table: 'tokes_channel_stats', column: 'platform_user_id', platform: 'any', scope: TOKES_CHANNEL_ON_PLATFORM, kind: 'delete' },
    { table: 'tokes_giveaway_entries', column: 'platform_user_id', platform: 'any', scope: `giveaway_id IN (SELECT id FROM tokes_giveaways WHERE ${TOKES_CHANNEL_ON_PLATFORM})`, kind: 'delete' },
    // Wave H (migration 511): a prize key set aside for a giveaway winner. Exported without the key (key_enc and reveal_hash are redacted).
    { table: 'tokes_giveaway_prize_keys', column: 'winner_user_id', platform: 'any', platformColumn: 'winner_platform', kind: 'delete' },
    { table: 'tokes_session_participants', column: 'platform_user_id', platform: 'any', scope: `session_id IN (SELECT id FROM tokes_sessions WHERE ${TOKES_CHANNEL_ON_PLATFORM})`, kind: 'delete' },
]);

function clean(accounts) {
    const out = [];
    for (const a of accounts || []) {
        const platform = String(a?.platform || '').toLowerCase();
        const id = String(a?.id ?? '').trim();
        if (!['twitch', 'kick'].includes(platform) || !ID.test(id)) continue;
        if (!out.some((x) => x.platform === platform && x.id === id)) out.push({ platform, id });
    }
    return out;
}

/** WHERE clause and params for one table and one platform's ids (null when the table does not apply). */
function whereFor(spec, platform, ids) {
    if (!ids.length) return null;
    if (spec.platform !== 'any' && spec.platform !== platform) return null;
    const parts = [`\`${spec.column}\` IN (?)`];
    const params = [ids];
    if (spec.platformColumn) { parts.push(`\`${spec.platformColumn}\` = ?`); params.push(platform); }
    if (spec.scope) { parts.push(spec.scope); params.push(platform); }
    return { sql: parts.join(' AND '), params };
}

const missing = (err) => /ER_NO_SUCH_TABLE|ER_BAD_FIELD_ERROR|doesn't exist|Unknown column/i.test(`${err?.code} ${err?.message}`);

async function tokesUserIds(db, accounts) {
    const ids = new Set();
    for (const platform of ['twitch', 'kick']) {
        const list = accounts.filter((a) => a.platform === platform).map((a) => a.id);
        if (!list.length) continue;
        try {
            // Never the shared bot account (is_bot_account): that user is CertiFried's own chat bot.
            const [rows] = await db.query(
                `SELECT DISTINCT c.user_id FROM tokes_platform_connections c
                  WHERE c.platform = ? AND c.platform_id IN (?)
                    AND NOT EXISTS (SELECT 1 FROM tokes_platform_connections b WHERE b.user_id = c.user_id AND b.is_bot_account = 1)`,
                [platform, list]);
            for (const r of rows) ids.add(Number(r.user_id));
        } catch (err) { if (!missing(err)) throw err; }
    }
    return [...ids];
}

const SECRET_COLUMN = /(token|secret|password|cookie|session|ip_address|user_agent|refresh|hash|_enc$)/i;
const redact = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, SECRET_COLUMN.test(k) && v != null ? '[redacted]' : (typeof v === 'bigint' ? v.toString() : v)]));

export async function platformExport(db, accounts, { rowLimit = 1000 } = {}) {
    const list = clean(accounts);
    const tables = {};
    const withheld = {};
    if (!list.length) return { tables, withheld };
    for (const spec of PLATFORM_TABLES) {
        for (const platform of ['twitch', 'kick']) {
            const w = whereFor(spec, platform, list.filter((a) => a.platform === platform).map((a) => a.id));
            if (!w) continue;
            try {
                if (spec.kind === 'safety') {
                    const [[row]] = await db.query(`SELECT COUNT(*) AS n FROM \`${spec.table}\` WHERE ${w.sql}`, w.params);
                    const n = row?.n;
                    if (Number(n)) withheld[spec.table] = (withheld[spec.table] || 0) + Number(n);
                    continue;
                }
                const [rows] = await db.query(`SELECT * FROM \`${spec.table}\` WHERE ${w.sql} LIMIT ?`, [...w.params, rowLimit]);
                if (!rows.length) continue;
                const sec = tables[spec.table] || (tables[spec.table] = { total: 0, rows: [], ...(spec.note ? { note: spec.note } : {}) });
                sec.rows.push(...rows.map(redact));
                sec.total = sec.rows.length;
            } catch (err) { if (!missing(err)) throw err; }
        }
    }
    // Tokes chat bot sign-ins: the Tokes user, its connections (no tokens) and the channels it set up.
    const tokesIds = await tokesUserIds(db, list);
    if (tokesIds.length) {
        const add = async (name, sql) => {
            try {
                const [rows] = await db.query(sql, [tokesIds]);
                if (rows.length) tables[name] = { total: rows.length, rows: rows.map(redact) };
            } catch (err) { if (!missing(err)) throw err; }
        };
        await add('tokes_users', 'SELECT id, primary_name, role, is_banned, created_at, last_seen FROM tokes_users WHERE id IN (?)');
        await add('tokes_platform_connections', 'SELECT id, user_id, platform, platform_id, platform_name, scopes, is_bot_account, connected_at FROM tokes_platform_connections WHERE user_id IN (?)');
        await add('tokes_channels', 'SELECT id, owner_id, platform, channel_id, channel_name, is_enabled, added_at FROM tokes_channels WHERE owner_id IN (?)');
        await add('tokes_session_logs', 'SELECT id, user_id, event_type, created_at FROM tokes_session_logs WHERE user_id IN (?)');
    }
    return { tables, withheld };
}

export async function platformDelete(db, accounts) {
    const list = clean(accounts);
    const deleted = {};
    if (!list.length) return { deleted };
    const count = (table, n) => { if (n) deleted[table] = (deleted[table] || 0) + n; };
    for (const spec of PLATFORM_TABLES) {
        if (spec.kind !== 'delete') continue;
        for (const platform of ['twitch', 'kick']) {
            const w = whereFor(spec, platform, list.filter((a) => a.platform === platform).map((a) => a.id));
            if (!w) continue;
            try {
                const [r] = await db.query(`DELETE FROM \`${spec.table}\` WHERE ${w.sql}`, w.params);
                count(spec.table, r.affectedRows || 0);
            } catch (err) { if (!missing(err)) throw err; }
        }
    }
    // Tokes users found by these sign-ins: their sessions and logs, then the user (connections, channels and
    // moderation rows go with it by FK cascade). The e-mail column is no longer written (2026-11-22).
    const tokesIds = await tokesUserIds(db, list);
    if (tokesIds.length) {
        for (const [table, sql] of [
            ['tokes_web_sessions', 'DELETE FROM tokes_web_sessions WHERE user_id IN (?)'],
            ['tokes_session_logs', 'DELETE FROM tokes_session_logs WHERE user_id IN (?)'],
            ['kbd_managers', 'DELETE FROM kbd_managers WHERE tokes_user_id IN (?)'],
            ['tokes_users', 'DELETE FROM tokes_users WHERE id IN (?)'],
        ]) {
            try { const [r] = await db.query(sql, [tokesIds]); count(table, r.affectedRows || 0); } catch (err) { if (!missing(err)) throw err; }
        }
    }
    return { deleted };
}

export default { PLATFORM_TABLES, platformExport, platformDelete };
