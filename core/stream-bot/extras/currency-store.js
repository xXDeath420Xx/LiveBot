/*
 * Stream bot wave 3 (W3.8, V4): balances of the extra currencies (migration 483, stream_bot_currency_balances).
 * One row per viewer record (stream_bot_viewers.id) and currency key; it goes with the viewer and with the profile (FK cascade).
 *
 *   createCurrencyStore({ db, prefix })
 *     available()                               the table exists (migration 483 ran)
 *     balance(pid, viewerId, key)               → number (0 when none)
 *     change(pid, viewerId, key, delta, { strict })  → { ok, balance, before }   strict: never below 0 (refused instead)
 *     top(pid, key, n)                          → [{ viewerId, name, platform, balance }]
 *     forViewer(pid, viewerId)                  → [{ currency, balance }]
 *     exportAccounts(accounts) / deleteAccounts(accounts)  /privacy: a viewer's balances in any channel, by platform account
 * Balances are whole numbers, at most 1e12, never below 0.
 */
const MAX = 1_000_000_000_000;

export function createCurrencyStore({ db, prefix = 'stream_bot_' } = {}) {
    if (!/^[a-z0-9_]{1,30}$/.test(prefix)) throw new Error('bad table prefix');
    const T = (n) => `\`${prefix}${n}\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    let ready = null;
    return {
        async available() {
            if (ready === true) return true;
            try { await q(`SELECT 1 FROM ${T('currency_balances')} LIMIT 0`); ready = true; } catch { ready = false; }
            return ready;
        },
        async balance(pid, viewerId, key) {
            const r = await q(`SELECT balance FROM ${T('currency_balances')} WHERE profile_id = ? AND viewer_id = ? AND currency = ?`, [pid, viewerId, key]);
            return r.length ? Number(r[0].balance) : 0;
        },
        async change(pid, viewerId, key, delta, { strict = false } = {}) {
            const d = Math.trunc(Number(delta) || 0);
            const conn = await db.getConnection();
            try {
                await conn.beginTransaction();
                const [[cur]] = await conn.query(`SELECT balance FROM ${T('currency_balances')} WHERE profile_id = ? AND viewer_id = ? AND currency = ? FOR UPDATE`, [pid, viewerId, key]);
                const before = cur ? Number(cur.balance) : 0;
                if (strict && before + d < 0) { await conn.rollback(); return { ok: false, balance: before, before }; }
                const after = Math.min(MAX, Math.max(0, before + d));
                await conn.query(`INSERT INTO ${T('currency_balances')} (profile_id, viewer_id, currency, balance) VALUES (?, ?, ?, ?)
                    ON DUPLICATE KEY UPDATE balance = VALUES(balance)`, [pid, viewerId, key, after]);
                await conn.commit();
                return { ok: true, balance: after, before };
            } catch (err) {
                try { await conn.rollback(); } catch { /* gone */ }
                throw err;
            } finally {
                conn.release();
            }
        },
        async top(pid, key, n = 5, exclude = []) {
            return (await q(`SELECT b.viewer_id, b.balance, v.display_name AS name, v.login, v.platform FROM ${T('currency_balances')} b JOIN ${T('viewers')} v ON v.id = b.viewer_id
                WHERE b.profile_id = ? AND b.currency = ? AND b.balance > 0${exclude.length ? ` AND (v.login IS NULL OR v.login NOT IN (${exclude.map(() => '?').join(', ')}))` : ''}
                ORDER BY b.balance DESC, b.viewer_id LIMIT ?`, [pid, key, ...exclude, Math.min(25, Math.max(1, n))]))
                .map((r) => ({ viewerId: Number(r.viewer_id), name: r.name || r.login, platform: r.platform, balance: Number(r.balance) }));
        },
        async forViewer(pid, viewerId) {
            return (await q(`SELECT currency, balance FROM ${T('currency_balances')} WHERE profile_id = ? AND viewer_id = ? ORDER BY currency`, [pid, viewerId]))
                .map((r) => ({ currency: r.currency, balance: Number(r.balance) }));
        },
        async exportAccounts(accounts = []) {
            const out = [];
            for (const a of accounts) {
                out.push(...await q(`SELECT b.profile_id, v.platform, v.login, b.currency, b.balance, b.updated_at FROM ${T('currency_balances')} b JOIN ${T('viewers')} v ON v.id = b.viewer_id
                    WHERE v.platform = ? AND v.platform_user_id = ?`, [a.platform, String(a.id)]));
            }
            return out;
        },
        async deleteAccounts(accounts = []) {
            let n = 0;
            for (const a of accounts) {
                const r = await q(`DELETE b FROM ${T('currency_balances')} b JOIN ${T('viewers')} v ON v.id = b.viewer_id WHERE v.platform = ? AND v.platform_user_id = ?`, [a.platform, String(a.id)]);
                n += r.affectedRows || 0;
            }
            return n;
        },
    };
}

export default { createCurrencyStore };
