/*
 * Wave F tables (migration 509). All SQL for text to speech 2 lives here; `prefix` lets tests use throwaway tables.
 *
 *   stream_bot_tts_voices     a viewer's saved voice in one streamer's channel (!voice): platform account, the voice id, when set.
 *                             Kept until changed or cleared; unused ones go after 365 days (data_retention_policy).
 *   stream_bot_tts_requests   bookkeeping for a message that holds loyalty points or a channel point redemption: who, the
 *                             source, the cost, the redemption, its status (waiting, played, refunded, failed). No message
 *                             text is stored. Lets a restart give back what it cut off. Kept 7 days.
 * Rows go with the stream bot profile (FK cascade). /privacy exports and deletes a viewer's rows by platform account.
 */
const str = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));

export function createTtsStore({ db, prefix = 'stream_bot_' } = {}) {
    const V = `\`${prefix}tts_voices\``;
    const R = `\`${prefix}tts_requests\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    const voiceRow = (r) => r && ({ id: Number(r.id), profileId: Number(r.profile_id), platform: r.platform, userId: r.user_id, login: r.login || null, voice: r.voice,
        updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null });
    const reqRow = (r) => r && ({
        id: Number(r.id), profileId: Number(r.profile_id), platform: r.platform, channelId: r.channel_id || null, user: { id: r.user_id, login: r.login, name: r.name || r.login },
        viewerId: r.viewer_id == null ? null : Number(r.viewer_id), source: r.source, payment: { kind: r.payment, ...(r.reward_id ? { rewardId: r.reward_id } : {}), ...(r.redemption_id ? { redemptionId: r.redemption_id } : {}) },
        cost: Number(r.cost) || 0, status: r.status, at: r.created_at ? new Date(r.created_at).toISOString() : null,
    });
    return {
        prefix,
        async available() { try { await q(`SELECT 1 FROM ${V} LIMIT 0`); await q(`SELECT 1 FROM ${R} LIMIT 0`); return true; } catch { return false; } },
        // ── saved voices ──
        async getVoice(profileId, platform, userId) {
            return voiceRow((await q(`SELECT * FROM ${V} WHERE profile_id = ? AND platform = ? AND user_id = ?`, [profileId, String(platform), String(userId)]))[0]);
        },
        async setVoice(profileId, { platform, userId, login = null, voice }) {
            await q(`INSERT INTO ${V} (profile_id, platform, user_id, login, voice, updated_at) VALUES (?, ?, ?, ?, ?, NOW())
                ON DUPLICATE KEY UPDATE login = VALUES(login), voice = VALUES(voice), updated_at = NOW()`,
            [profileId, str(platform, 8), str(userId, 64), str(String(login || '').toLowerCase(), 64), str(voice, 50)]);
        },
        async clearVoice(profileId, platform, userId) {
            return (await q(`DELETE FROM ${V} WHERE profile_id = ? AND platform = ? AND user_id = ?`, [profileId, String(platform), String(userId)]))?.affectedRows || 0;
        },
        async removeVoiceRow(profileId, id) { return (await q(`DELETE FROM ${V} WHERE profile_id = ? AND id = ?`, [profileId, Number(id)]))?.affectedRows || 0; },
        async listVoices(profileId, { search = '', limit = 100 } = {}) {
            const s = String(search || '').trim().toLowerCase().replace(/[%_\\]/g, '').slice(0, 40);
            const rows = await q(`SELECT * FROM ${V} WHERE profile_id = ?${s ? ' AND login LIKE ?' : ''} ORDER BY updated_at DESC LIMIT ${Math.min(500, Math.max(1, Number(limit) || 100))}`, s ? [profileId, `%${s}%`] : [profileId]);
            return rows.map(voiceRow);
        },
        // ── request bookkeeping ──
        async addRequest(profileId, r) {
            const res = await q(`INSERT INTO ${R} (profile_id, platform, channel_id, user_id, login, name, viewer_id, source, payment, reward_id, redemption_id, cost, status, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', NOW())`,
            [profileId, str(r.platform, 8), str(r.channelId, 64), str(r.user?.id, 64), str(String(r.user?.login || '').toLowerCase(), 64), str(r.user?.name, 80), r.viewerId ?? null,
                str(r.source, 10), str(r.payment?.kind, 16), str(r.payment?.rewardId, 64), str(r.payment?.redemptionId, 64), Math.max(0, Math.round(Number(r.cost) || 0))]);
            return Number(res.insertId);
        },
        async setRequest(profileId, id, status) {
            return (await q(`UPDATE ${R} SET status = ?, finished_at = NOW() WHERE profile_id = ? AND id = ?`, [str(status, 12), profileId, Number(id)]))?.affectedRows || 0;
        },
        async interrupted() {
            return (await q(`SELECT * FROM ${R} WHERE status = 'waiting' AND created_at >= ? ORDER BY id LIMIT 500`, [new Date(Date.now() - 7 * 86400_000)])).map(reqRow);
        },
        // ── privacy ──
        async exportProfile(profileId) {
            return { voices: (await q(`SELECT * FROM ${V} WHERE profile_id = ? ORDER BY id DESC LIMIT 2000`, [profileId])).map(voiceRow),
                requests: (await q(`SELECT * FROM ${R} WHERE profile_id = ? ORDER BY id DESC LIMIT 2000`, [profileId])).map(reqRow) };
        },
        async exportAccounts(accounts = []) {
            const voices = [];
            const requests = [];
            for (const { platform, id } of accounts) {
                voices.push(...(await q(`SELECT * FROM ${V} WHERE platform = ? AND user_id = ? ORDER BY id DESC LIMIT 1000`, [String(platform), String(id)])).map(voiceRow));
                requests.push(...(await q(`SELECT * FROM ${R} WHERE platform = ? AND user_id = ? ORDER BY id DESC LIMIT 1000`, [String(platform), String(id)])).map(reqRow));
            }
            return { voices, requests };
        },
        async deleteAccounts(accounts = []) {
            const out = { voices: 0, requests: 0 };
            for (const { platform, id } of accounts) {
                out.voices += (await q(`DELETE FROM ${V} WHERE platform = ? AND user_id = ?`, [String(platform), String(id)]))?.affectedRows || 0;
                out.requests += (await q(`DELETE FROM ${R} WHERE platform = ? AND user_id = ?`, [String(platform), String(id)]))?.affectedRows || 0;
            }
            return out;
        },
    };
}

export default { createTtsStore };
