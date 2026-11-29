/*
 * Wave C tables (migration 506). All SQL for the Effect board lives here; `prefix` lets tests use throwaway tables.
 *
 *   stream_bot_effect_requests   one row per accepted Effect board request: who asked (platform account), which effect, how it
 *                                was paid (loyalty points held, a channel point redemption, or free), its status (queued,
 *                                running, done, refunded, failed) and the automation run. The 72-hour replay and refund log;
 *                                kept 7 days (data_retention_policy). Rows go with the profile (FK cascade); /privacy exports and
 *                                deletes a viewer's rows by their platform account.
 */
const parse = (v, d = null) => { if (v == null) return d; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return d; } };
const str = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));

export function createEffectStore({ db, prefix = 'stream_bot_' } = {}) {
    const T = `\`${prefix}effect_requests\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    const row = (r) => r && ({
        id: Number(r.id), profileId: Number(r.profile_id), effectId: r.effect_id, effectName: r.effect_name, platform: r.platform, channelId: r.channel_id || null,
        user: r.user_id || r.login ? { id: r.user_id, login: r.login, name: r.name || r.login } : null, viewerId: r.viewer_id == null ? null : Number(r.viewer_id),
        payment: { kind: r.payment, ...(r.reward_id ? { rewardId: r.reward_id } : {}), ...(r.redemption_id ? { redemptionId: r.redemption_id } : {}) },
        price: Number(r.price) || 0, quantity: Number(r.quantity) || 1, option: r.option_text || '', source: r.source, status: r.status, detail: r.detail || null,
        runId: r.run_id == null ? null : Number(r.run_id), at: r.created_at ? new Date(r.created_at).toISOString() : null,
        finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null, refundedAt: r.refunded_at ? new Date(r.refunded_at).toISOString() : null,
    });
    return {
        prefix,
        async available() { try { await q(`SELECT 1 FROM ${T} LIMIT 0`); return true; } catch { return false; } },
        async add(profileId, req) {
            const r = await q(`INSERT INTO ${T} (profile_id, effect_id, effect_name, platform, channel_id, user_id, login, name, viewer_id, payment, reward_id, redemption_id, price, quantity, option_text, source, status, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
            [profileId, str(req.effectId, 16), str(req.effectName, 60), str(req.platform, 8), str(req.channelId, 64), str(req.user?.id, 64), str(String(req.user?.login || '').toLowerCase(), 64),
                str(req.user?.name, 80), req.viewerId ?? null, str(req.payment?.kind, 16), str(req.payment?.rewardId, 64), str(req.payment?.redemptionId, 64),
                Math.max(0, Math.round(Number(req.price) || 0)), Math.max(1, Math.round(Number(req.quantity) || 1)), str(req.option, 40), str(req.source, 10), new Date(req.at || Date.now())]);
            return Number(r.insertId);
        },
        async update(profileId, id, f = {}) {
            const sets = [];
            const params = [];
            if (f.status) { sets.push('status = ?'); params.push(str(f.status, 12)); }
            if (f.detail !== undefined) { sets.push('detail = ?'); params.push(str(f.detail, 300)); }
            if (f.runId !== undefined) { sets.push('run_id = ?'); params.push(f.runId == null ? null : Number(f.runId)); }
            if (f.finished) sets.push('finished_at = COALESCE(finished_at, NOW())');
            if (f.refunded) sets.push('refunded_at = NOW()');
            if (!sets.length) return 0;
            const r = await q(`UPDATE ${T} SET ${sets.join(', ')} WHERE profile_id = ? AND id = ?`, [...params, profileId, Number(id)]);
            return r?.affectedRows || 0;
        },
        async get(profileId, id) { return row((await q(`SELECT * FROM ${T} WHERE profile_id = ? AND id = ?`, [profileId, Number(id)]))[0]); },
        async list(profileId, { hours = 72, limit = 100, status = '' } = {}) {
            const where = ['profile_id = ?', 'created_at >= ?'];
            const params = [profileId, new Date(Date.now() - Math.min(168, Math.max(1, Number(hours) || 72)) * 3600_000)];
            if (status) { where.push('status = ?'); params.push(String(status).slice(0, 12)); }
            return (await q(`SELECT * FROM ${T} WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${Math.min(200, Math.max(1, Number(limit) || 100))}`, params)).map(row);
        },
        /** Rows a restart cut off (waiting or running), oldest first. */
        async interrupted() { return (await q(`SELECT * FROM ${T} WHERE status IN ('queued', 'running') AND created_at >= ? ORDER BY id LIMIT 500`, [new Date(Date.now() - 7 * 86400_000)])).map(row); },
        async exportProfile(profileId) { return (await q(`SELECT * FROM ${T} WHERE profile_id = ? ORDER BY id DESC LIMIT 2000`, [profileId])).map(row); },
        async exportAccounts(accounts = []) {
            const out = [];
            for (const { platform, id } of accounts) out.push(...(await q(`SELECT * FROM ${T} WHERE platform = ? AND user_id = ? ORDER BY id DESC LIMIT 1000`, [String(platform), String(id)])).map(row));
            return out;
        },
        async deleteAccounts(accounts = []) {
            let n = 0;
            for (const { platform, id } of accounts) n += (await q(`DELETE FROM ${T} WHERE platform = ? AND user_id = ?`, [String(platform), String(id)]))?.affectedRows || 0;
            return n;
        },
    };
}

export default { createEffectStore };
