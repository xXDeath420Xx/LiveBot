/*
 * Wave B moderation tables (migration 505). All SQL for the moderation module lives here; `prefix` lets tests use throwaway tables.
 *
 *   stream_bot_chat_log            the searchable chat history (gap #19), only for profiles that switched it on; kept 14 days
 *                                  (data_retention_policy). Text, who said it, and whether CertiFried or a moderator removed it.
 *   stream_bot_mod_log             what CertiFried's moderation did, by system: sweep, lockdown, automod (held messages), shared
 *                                  bans, unban requests, filter double purge, trusted-viewer commands, pings. Undo data for
 *                                  sweeps; expires_at for a sweep's temporary blocked term. Kept 90 days.
 *   stream_bot_shared_ban_members  per profile and platform: share (my bans go on the shared list), apply off | review | auto,
 *                                  auto_consent_at (the streamer ticked "ban them automatically in my channel"). Nothing is
 *                                  shared or applied until a channel opts in.
 *   stream_bot_shared_bans         the shared list: one row per (source profile, platform, viewer); kept 365 days
 *   stream_bot_shared_ban_matches  a listed viewer chatted in a "review" channel: waits for Ban or Ignore; kept 90 days
 *
 * Every row is the streamer's (FK cascade on the profile). Tested with a fake db in tests/wave-b-*.test.js.
 */
const parse = (v, d = null) => { if (v == null) return d; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return d; } };
const str = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));
const iso = (v) => (v ? new Date(v).toISOString() : null);

export function createModStore({ db, prefix = 'stream_bot_', now = () => Date.now() } = {}) {
    const T = (n) => `\`${prefix}${n}\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];

    const logRow = (r) => r && ({
        id: Number(r.id), profileId: Number(r.profile_id), platform: r.platform || null, kind: r.kind, action: r.action,
        target: r.target_login || r.target_id ? { id: r.target_id, login: r.target_login } : null, detail: parse(r.detail, {}), undo: parse(r.undo_data, null),
        actor: r.actor || null, undoneAt: iso(r.undone_at), expiresAt: iso(r.expires_at), expiredAt: iso(r.expired_at), createdAt: iso(r.created_at),
    });
    const chatRow = (r) => r && ({
        id: Number(r.id), platform: r.platform, channelId: r.channel_id, messageId: r.message_id, user: { id: r.user_id, login: r.login, name: r.name || r.login, roles: String(r.roles || '').split(',').filter(Boolean) },
        text: r.text, removed: r.removed || null, at: iso(r.occurred_at),
    });

    const getLog = async (profileId, id) => logRow((await q(`SELECT * FROM ${T('mod_log')} WHERE profile_id = ? AND id = ?`, [profileId, Number(id)]))[0]);

    return {
        prefix,
        async available() { try { await q(`SELECT 1 FROM ${T('mod_log')} LIMIT 0`); return true; } catch { return false; } },

        // ── chat history ──
        async addChat(profileId, l) {
            await q(`INSERT INTO ${T('chat_log')} (profile_id, platform, channel_id, message_id, user_id, login, name, roles, text, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [profileId, str(l.platform, 8), str(l.channelId, 64), str(l.messageId, 64), str(l.user?.id, 64), str(String(l.user?.login || '').toLowerCase(), 64), str(l.user?.name, 80),
                    str((l.user?.roles || []).filter((x) => /^[a-z]{1,20}$/.test(x)).join(','), 80), String(l.text || '').slice(0, 600), new Date(l.at || now())]);
        },
        async markChatRemoved(profileId, messageIds, by) {
            const ids = [...new Set((messageIds || []).filter(Boolean).map(String))].slice(0, 500);
            if (!ids.length) return 0;
            const r = await q(`UPDATE ${T('chat_log')} SET removed = ? WHERE profile_id = ? AND message_id IN (?) AND removed IS NULL`, [str(by, 16), profileId, ids]);
            return r?.affectedRows || 0;
        },
        async searchChat(profileId, { text = '', user = '', platform = '', from = null, to = null, before = null, limit = 100 } = {}) {
            const where = ['profile_id = ?'];
            const params = [profileId];
            if (platform) { where.push('platform = ?'); params.push(String(platform)); }
            const u = String(user || '').replace(/^@/, '').trim().toLowerCase().slice(0, 64);
            if (u) { where.push('(login = ? OR user_id = ?)'); params.push(u, u); }
            const t = String(text || '').trim().slice(0, 100);
            if (t) { where.push('text LIKE ?'); params.push(`%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`); }
            if (from) { where.push('occurred_at >= ?'); params.push(new Date(from)); }
            if (to) { where.push('occurred_at <= ?'); params.push(new Date(to)); }
            if (before) { where.push('id < ?'); params.push(Number(before)); }
            const n = Math.min(200, Math.max(1, Number(limit) || 100));
            return (await q(`SELECT * FROM ${T('chat_log')} WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${n}`, params)).map(chatRow);
        },
        /** Lines around one line (jump to the moment): n before and n after, oldest first. */
        async chatAround(profileId, id, n = 25) {
            const k = Math.min(100, Math.max(1, Number(n) || 25));
            const before = await q(`SELECT * FROM ${T('chat_log')} WHERE profile_id = ? AND id <= ? ORDER BY id DESC LIMIT ${k + 1}`, [profileId, Number(id)]);
            const after = await q(`SELECT * FROM ${T('chat_log')} WHERE profile_id = ? AND id > ? ORDER BY id ASC LIMIT ${k}`, [profileId, Number(id)]);
            return [...before.reverse(), ...after].map(chatRow);
        },
        async chatCount(profileId) { return Number((await q(`SELECT COUNT(*) AS n FROM ${T('chat_log')} WHERE profile_id = ?`, [profileId]))[0]?.n) || 0; },
        async clearChat(profileId) { const r = await q(`DELETE FROM ${T('chat_log')} WHERE profile_id = ?`, [profileId]); return r?.affectedRows || 0; },

        // ── moderation log ──
        async addLog(profileId, row) {
            const r = await q(`INSERT INTO ${T('mod_log')} (profile_id, platform, kind, action, target_id, target_login, detail, undo_data, actor, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [profileId, str(row.platform, 8), str(row.kind, 20), str(row.action, 20), str(row.target?.id, 64), str(row.target?.login, 64),
                    JSON.stringify(row.detail || {}).slice(0, 60_000), row.undo ? JSON.stringify(row.undo).slice(0, 60_000) : null, str(row.actor, 80), row.expiresAt || null]);
            return Number(r?.insertId) || null;
        },
        getLog,
        async listLog(profileId, { kind = '', before = null, limit = 50 } = {}) {
            const where = ['profile_id = ?'];
            const params = [profileId];
            if (kind) { where.push('kind = ?'); params.push(String(kind)); }
            if (before) { where.push('id < ?'); params.push(Number(before)); }
            const n = Math.min(200, Math.max(1, Number(limit) || 50));
            return (await q(`SELECT * FROM ${T('mod_log')} WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${n}`, params)).map(logRow);
        },
        async addUndo(profileId, id, more) {
            const row = await getLog(profileId, id);
            if (!row) return;
            const undo = { ...(row.undo || {}), timeouts: [...(row.undo?.timeouts || []), ...more].slice(0, 1000) };
            await q(`UPDATE ${T('mod_log')} SET undo_data = ? WHERE profile_id = ? AND id = ?`, [JSON.stringify(undo), profileId, Number(id)]);
        },
        async markUndone(profileId, id, result) {
            const row = await getLog(profileId, id);
            await q(`UPDATE ${T('mod_log')} SET undone_at = ?, detail = ? WHERE profile_id = ? AND id = ?`,
                [new Date(now()), JSON.stringify({ ...(row?.detail || {}), undoResult: result }), profileId, Number(id)]);
        },
        async dueExpiries(limit = 50) {
            return (await q(`SELECT * FROM ${T('mod_log')} WHERE expires_at IS NOT NULL AND expires_at <= ? AND expired_at IS NULL AND undone_at IS NULL ORDER BY expires_at LIMIT ${Math.min(200, limit)}`, [new Date(now())])).map(logRow);
        },
        async markExpired(id) { await q(`UPDATE ${T('mod_log')} SET expired_at = ? WHERE id = ?`, [new Date(now()), Number(id)]); },

        // ── shared ban list ──
        async members(profileId) {
            return (await q(`SELECT * FROM ${T('shared_ban_members')} WHERE profile_id = ?`, [profileId])).map((r) => ({
                platform: r.platform, channelId: r.channel_id, login: r.login, share: !!r.share, apply: r.apply, autoConsentAt: iso(r.auto_consent_at), updatedAt: iso(r.updated_at),
            }));
        },
        async setMember(profileId, { platform, channelId, login, share, apply, autoConsentAt }) {
            await q(`INSERT INTO ${T('shared_ban_members')} (profile_id, platform, channel_id, login, share, apply, auto_consent_at) VALUES (?, ?, ?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE channel_id = VALUES(channel_id), login = VALUES(login), share = VALUES(share), apply = VALUES(apply), auto_consent_at = VALUES(auto_consent_at)`,
                [profileId, platform, String(channelId), str(login, 64), share ? 1 : 0, apply, autoConsentAt ? new Date(autoConsentAt) : null]);
        },
        async addShared(profileId, { platform, userId, login, reason }) {
            await q(`INSERT INTO ${T('shared_bans')} (source_profile_id, platform, user_id, login, reason) VALUES (?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE login = VALUES(login), reason = VALUES(reason), created_at = created_at`,
                [profileId, platform, String(userId), str(String(login || '').toLowerCase(), 64), str(reason, 300)]);
        },
        async removeShared(profileId, platform, userId) {
            const r = await q(`DELETE FROM ${T('shared_bans')} WHERE source_profile_id = ? AND platform = ? AND user_id = ?`, [profileId, platform, String(userId)]);
            return r?.affectedRows || 0;
        },
        /** Entries for one viewer from channels that still share, other than `exceptProfileId`. */
        async findShared(platform, userId, exceptProfileId) {
            return (await q(`SELECT b.*, m.login AS source_login FROM ${T('shared_bans')} b
                JOIN ${T('shared_ban_members')} m ON m.profile_id = b.source_profile_id AND m.platform = b.platform AND m.share = 1
                WHERE b.platform = ? AND b.user_id = ? AND b.source_profile_id <> ? ORDER BY b.id LIMIT 10`, [platform, String(userId), exceptProfileId]))
                .map((r) => ({ id: Number(r.id), platform: r.platform, userId: r.user_id, login: r.login, reason: r.reason, source: r.source_login, sourceProfileId: Number(r.source_profile_id), at: iso(r.created_at) }));
        },
        async listShared({ platform = '', mineOf = null, limit = 100 } = {}) {
            const where = ['m.share = 1'];
            const params = [];
            if (platform) { where.push('b.platform = ?'); params.push(platform); }
            if (mineOf) { where.push('b.source_profile_id = ?'); params.push(mineOf); }
            return (await q(`SELECT b.*, m.login AS source_login FROM ${T('shared_bans')} b JOIN ${T('shared_ban_members')} m ON m.profile_id = b.source_profile_id AND m.platform = b.platform
                WHERE ${where.join(' AND ')} ORDER BY b.id DESC LIMIT ${Math.min(500, Math.max(1, Number(limit) || 100))}`, params))
                .map((r) => ({ id: Number(r.id), platform: r.platform, userId: r.user_id, login: r.login, reason: r.reason, source: r.source_login, mine: mineOf ? true : undefined, at: iso(r.created_at) }));
        },
        async addMatch(profileId, ban) {
            const r = await q(`INSERT IGNORE INTO ${T('shared_ban_matches')} (profile_id, ban_id, platform, user_id, login) VALUES (?, ?, ?, ?, ?)`,
                [profileId, ban.id, ban.platform, String(ban.userId), str(ban.login, 64)]);
            return (r?.affectedRows || 0) > 0;
        },
        async listMatches(profileId, { status = 'pending' } = {}) {
            return (await q(`SELECT x.*, b.reason, m.login AS source_login FROM ${T('shared_ban_matches')} x JOIN ${T('shared_bans')} b ON b.id = x.ban_id
                LEFT JOIN ${T('shared_ban_members')} m ON m.profile_id = b.source_profile_id AND m.platform = b.platform
                WHERE x.profile_id = ? AND x.status = ? ORDER BY x.id DESC LIMIT 100`, [profileId, status]))
                .map((r) => ({ id: Number(r.id), platform: r.platform, userId: r.user_id, login: r.login, reason: r.reason, source: r.source_login, at: iso(r.created_at) }));
        },
        async getMatch(profileId, id) {
            const r = (await q(`SELECT * FROM ${T('shared_ban_matches')} WHERE profile_id = ? AND id = ?`, [profileId, Number(id)]))[0];
            return r ? { id: Number(r.id), platform: r.platform, userId: r.user_id, login: r.login, status: r.status } : null;
        },
        async resolveMatch(profileId, id, status) {
            await q(`UPDATE ${T('shared_ban_matches')} SET status = ?, resolved_at = ? WHERE profile_id = ? AND id = ?`, [status, new Date(now()), profileId, Number(id)]);
        },
        async decidedMatch(profileId, banId) {
            return (await q(`SELECT status FROM ${T('shared_ban_matches')} WHERE profile_id = ? AND ban_id = ?`, [profileId, banId]))[0]?.status || null;
        },

        // ── privacy (viewer side: rows about a Twitch / Kick / YouTube account) ──
        async exportAccounts(accounts) {
            const out = { chat: [], sharedBans: [] };
            for (const a of accounts || []) {
                out.chat.push(...(await q(`SELECT platform, channel_id, text, occurred_at, removed FROM ${T('chat_log')} WHERE platform = ? AND user_id = ? ORDER BY id DESC LIMIT 1000`, [a.platform, String(a.id)])));
                out.sharedBans.push(...(await q(`SELECT platform, login, reason, created_at FROM ${T('shared_bans')} WHERE platform = ? AND user_id = ?`, [a.platform, String(a.id)])));
            }
            return out;
        },
        async deleteAccounts(accounts) {
            const n = { chat_log: 0, shared_bans: 0, shared_ban_matches: 0 };
            for (const a of accounts || []) {
                n.chat_log += (await q(`DELETE FROM ${T('chat_log')} WHERE platform = ? AND user_id = ?`, [a.platform, String(a.id)]))?.affectedRows || 0;
                n.shared_ban_matches += (await q(`DELETE FROM ${T('shared_ban_matches')} WHERE platform = ? AND user_id = ?`, [a.platform, String(a.id)]))?.affectedRows || 0;
                n.shared_bans += (await q(`DELETE FROM ${T('shared_bans')} WHERE platform = ? AND user_id = ?`, [a.platform, String(a.id)]))?.affectedRows || 0;
            }
            return n;
        },
        async exportProfile(profileId) {
            return {
                mod_log: await q(`SELECT platform, kind, action, target_login, detail, actor, undone_at, created_at FROM ${T('mod_log')} WHERE profile_id = ? ORDER BY id DESC LIMIT 1000`, [profileId]),
                chat_log: await q(`SELECT platform, login, text, removed, occurred_at FROM ${T('chat_log')} WHERE profile_id = ? ORDER BY id DESC LIMIT 1000`, [profileId]),
                shared_ban_members: await q(`SELECT platform, login, share, apply, auto_consent_at FROM ${T('shared_ban_members')} WHERE profile_id = ?`, [profileId]),
                shared_bans: await q(`SELECT platform, login, reason, created_at FROM ${T('shared_bans')} WHERE source_profile_id = ?`, [profileId]),
            };
        },
    };
}

export default { createModStore };
