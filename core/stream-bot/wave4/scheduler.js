/*
 * Stream bot wave 4: the once-a-minute jobs.
 *
 *   createScheduler({ db, store, raise, isLive, logger?, now?, prefix? })
 *     tick()        due "On a schedule" automations (one event per distinct schedule and profile per minute; a minute is
 *                   never run twice, and a minute missed while the server restarted is not caught up), then expired values
 *     start() / stop()   a timer lined up to just after each minute starts
 *
 * Expiring values (Firebot custom variables with a time limit) are rows of stream_bot_variables with expires_at set
 * (migration 484). The sweep deletes those whose time has passed through store.variableStore.del, so "Value changed"
 * automations see it go, and raises variable.expired with the old value. At most 200 a minute.
 * Tested in tests/stream-bot-wave4.test.js.
 */
import { parseCron, cronMatches } from './cron.js';
import { scheduleKey } from './events.js';
import { botEvent } from './events.js';

export const SCHEDULER_LIMITS = Object.freeze({ perProfile: 50, expiredPerTick: 200 });

export function createScheduler({ db, store, raise, isLive = async () => false, logger = null, now = () => Date.now(), prefix = 'stream_bot_' } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotWave4] ${msg}`, meta); } catch { /* ignore */ } };
    const T = (n) => `\`${prefix}${n}\``;
    let lastMinute = null;
    let timer = null;
    let busy = false;
    let hasExpiry = null;   // whether migration 484 ran (checked once)

    async function dueSchedules(at) {
        const [rows] = await db.query(`SELECT a.profile_id, a.trigger_config FROM ${T('automations')} a JOIN ${T('profiles')} p ON p.id = a.profile_id
            WHERE a.trigger_type = 'schedule.cron' AND a.enabled = 1 AND p.enabled = 1`);
        const byProfile = new Map();
        for (const r of rows) {
            let cfg = r.trigger_config;
            if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg); } catch { cfg = {}; } }
            const key = scheduleKey(cfg || {});
            if (!key) continue;
            const pid = Number(r.profile_id);
            if (!byProfile.has(pid)) byProfile.set(pid, new Map());
            const m = byProfile.get(pid);
            if (m.size < SCHEDULER_LIMITS.perProfile) m.set(key, cfg);
        }
        const due = [];
        for (const [pid, m] of byProfile) {
            for (const [key, cfg] of m) {
                const p = parseCron(cfg.cron);
                if (p.ok && cronMatches(p.value, at, cfg.zone || '')) due.push({ profileId: pid, key, cfg, text: p.value.text });
            }
        }
        return due;
    }

    async function runSchedules(at) {
        const due = await dueSchedules(at);
        const liveCache = new Map();
        let n = 0;
        for (const d of due) {
            if (d.cfg.onlyLive === 'yes') {
                if (!liveCache.has(d.profileId)) liveCache.set(d.profileId, await isLive(d.profileId).catch(() => false));
                if (!liveCache.get(d.profileId)) continue;
            }
            await raise(d.profileId, botEvent('schedule.cron', { message: `Schedule ${d.text}`, metadata: { key: d.key, schedule: d.text, zone: d.cfg.zone || '' }, now: now() }));
            n++;
        }
        return n;
    }

    async function sweepExpired() {
        if (hasExpiry === false) return 0;
        let rows;
        try {
            [rows] = await db.query(`SELECT profile_id, owner, key_name, value_text FROM ${T('variables')} WHERE expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at LIMIT ${SCHEDULER_LIMITS.expiredPerTick}`, [new Date(now())]);
            hasExpiry = true;
        } catch (err) {
            if (/expires_at/.test(String(err?.message))) { hasExpiry = false; log('warn', 'expiring values need migration 484'); return 0; }
            throw err;
        }
        let n = 0;
        for (const r of rows) {
            const pid = Number(r.profile_id);
            try {
                // set again with a new time in the meantime: keep it
                const [still] = await db.query(`SELECT 1 FROM ${T('variables')} WHERE profile_id = ? AND owner = ? AND key_name = ? AND expires_at IS NOT NULL AND expires_at <= ?`, [pid, r.owner, r.key_name, new Date(now())]);
                if (!still.length) continue;
                await store.variableStore.del(pid, r.owner, r.key_name);
                n++;
                const scope = r.owner === 'server' ? 'channel' : 'user';
                const [platform, id] = scope === 'user' ? String(r.owner).split(':') : [null, null];
                await raise(pid, botEvent('variable.expired', { message: r.key_name, metadata: { key: r.key_name, scope, value: String(r.value_text ?? '').slice(0, 200), ...(scope === 'user' ? { viewer: `${platform}:${id}` } : {}) }, now: now() }));
            } catch (err) { log('warn', 'expired value sweep failed', { error: err?.message }); }
        }
        return n;
    }

    async function tick() {
        if (busy) return { skipped: true };
        busy = true;
        try {
            const at = new Date(Math.floor(now() / 60_000) * 60_000);
            const minute = at.getTime();
            let schedules = 0;
            if (minute !== lastMinute) {
                lastMinute = minute;
                schedules = await runSchedules(at).catch((err) => { log('warn', 'schedule tick failed', { error: err?.message }); return 0; });
            }
            const expired = await sweepExpired().catch((err) => { log('warn', 'expiry sweep failed', { error: err?.message }); return 0; });
            return { schedules, expired };
        } finally { busy = false; }
    }

    function arm() {
        const wait = 60_000 - (now() % 60_000) + 2_000;
        timer = setTimeout(() => { tick().finally(arm); }, wait);
        timer.unref?.();
    }

    return {
        tick, sweepExpired, dueSchedules,
        start() { if (!timer) arm(); },
        stop() { if (timer) clearTimeout(timer); timer = null; },
    };
}

export default { createScheduler, SCHEDULER_LIMITS };
