/*
 * Stream bot wave 4b: countdowns that survive restarts (stream_bot_countdowns, migration 486).
 *
 * The "Countdown on stream" step (wave4/overlay-fx.js) keeps its countdowns in memory and hands every change to this store:
 * one row per profile and countdown name, holding the end time (or the seconds left while paused), the look, the overlay it is
 * meant for, and its subathon rules and the time they added. On start the bot loads every row (restore()), so a running
 * countdown carries on where it was, and an overlay page that opens or reloads is sent it again.
 *
 *   createCountdownStore({ db, prefix }) → { available(), save(pid, record), remove(pid, name), load(), listFor(pid) }
 *     save/remove/load are the `persist` adapter createFx() takes. Nothing throws before migration 486 has run: save and
 *     remove do nothing and load returns [] (available() is checked once and remembered).
 * Rows are the streamer's own settings and timings (no viewer data); they go with the profile (FK cascade).
 * Tested in tests/stream-bot-wave4b.test.js.
 */
const RECORD_MAX = 4000;

export function createCountdownStore({ db, prefix = 'stream_bot_', logger = null } = {}) {
    if (!/^[a-z0-9_]{1,30}$/.test(prefix)) throw new Error('bad table prefix');
    const T = `\`${prefix}countdowns\``;
    const P = `\`${prefix}profiles\``;
    let ok = null;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    async function available() {
        if (ok !== null) return ok;
        try { await q(`SELECT 1 FROM ${T} LIMIT 1`); ok = true; } catch { ok = false; logger?.info?.('[StreamBotWave4b] countdowns are kept in memory until migration 486 runs'); }
        return ok;
    }
    const clean = (name) => String(name ?? '').slice(0, 30);
    return {
        available,
        async save(profileId, record) {
            if (!(await available())) return false;
            const data = JSON.stringify(record || {});
            if (data.length > RECORD_MAX) return false;
            const endsAt = record?.paused ? null : new Date(Number(record?.endsAt) || Date.now());
            await q(`INSERT INTO ${T} (profile_id, name, data, ends_at) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE data = VALUES(data), ends_at = VALUES(ends_at)`,
                [Number(profileId), clean(record?.name), data, endsAt]);
            return true;
        },
        async remove(profileId, name) {
            if (!(await available())) return false;
            return (await q(`DELETE FROM ${T} WHERE profile_id = ? AND name = ?`, [Number(profileId), clean(name)])).affectedRows > 0;
        },
        /** Every stored countdown of an enabled profile, oldest first. */
        async load() {
            if (!(await available())) return [];
            const rows = await q(`SELECT c.profile_id, c.data FROM ${T} c JOIN ${P} p ON p.id = c.profile_id WHERE p.enabled = 1 ORDER BY c.updated_at LIMIT 5000`);
            const out = [];
            for (const r of rows) {
                let record = null;
                try { record = typeof r.data === 'string' ? JSON.parse(r.data) : r.data; } catch { record = null; }
                if (record && typeof record === 'object') out.push({ profileId: Number(r.profile_id), record });
            }
            return out;
        },
        async listFor(profileId) {
            if (!(await available())) return [];
            return (await q(`SELECT name, data, ends_at, updated_at FROM ${T} WHERE profile_id = ? ORDER BY name`, [Number(profileId)]));
        },
    };
}

export default { createCountdownStore };
