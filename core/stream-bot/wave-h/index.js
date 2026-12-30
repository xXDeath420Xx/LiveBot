/*
 * Stream bot Wave H glue (wave-h-report.md): the parts of gaps #44-#46, #52 and #54 that live in the bot process.
 *
 *   attachWaveH(box, o?) → { start(), stop(), tick(), prizes, schedules, editors, activity }   (core/stream-bot/index.js, after Wave G)
 *     - activity log (#54): wraps the stream bot store's automation writes and setSettingsKey, so any change made while an actor is
 *       known (a signed-in request, a chat edit, a key, Studio's AI tools) is logged with a short before/after. Bot state keys
 *       (…State, studio, sounds) and writes with no actor are not logged.
 *     - variable pack 2 (#46) for automations: {stream.downtime}, {stream.games}, {youtube.latest}, {lastfm.track},
 *       {charity.progress}, {user.followed_on}, {user.created_on} (services/certifried-bot/vars2.js).
 *     - start(): every minute the scheduled giveaways (#52); every ten minutes commands past their end date (#45); every hour
 *       unopened prizes go back to their list and shown keys older than 30 days are wiped.
 */
import { recordActivity, currentActor, createActivityLog } from '../activity/log.js';
import { createEditorStore } from '../activity/editors.js';

const SKIP_KEYS = /(State$|^studio$|^sounds$|^heart$|^bluesky$|^studioJobs$)/;
const KEY_AREA = Object.freeze({ moderation: 'moderation', relay: 'relay', devapi: 'api', chatFilters: 'filters', rewards: 'rewards', giveaways: 'giveaways' });

/** Wrap a store's writes so they are logged when an actor is known. Exported for tests. */
export function wrapStoreForActivity(store, record = recordActivity) {
    if (!store || store.__waveHWrapped) return store;
    const orig = {
        createAutomation: store.createAutomation?.bind(store), updateAutomation: store.updateAutomation?.bind(store),
        setAutomationEnabled: store.setAutomationEnabled?.bind(store), deleteAutomation: store.deleteAutomation?.bind(store),
        setSettingsKey: store.setSettingsKey?.bind(store), getAutomation: store.getAutomation?.bind(store), getSettingsKey: store.getSettingsKey?.bind(store),
    };
    const brief = (a) => (a ? { name: a.name, enabled: a.enabled, trigger: a.trigger_type || a.triggerType || null, steps: Array.isArray(a.actions) ? a.actions.length : undefined } : undefined);
    const safeGet = async (pid, id) => { try { return await orig.getAutomation(pid, id); } catch { return null; } };
    if (orig.createAutomation) store.createAutomation = async (pid, a) => {
        const r = await orig.createAutomation(pid, a);
        if (currentActor()) await record({ profileId: pid, area: 'automations', action: 'add', target: a?.name, after: brief(a) });
        return r;
    };
    if (orig.updateAutomation) store.updateAutomation = async (pid, id, a) => {
        const before = currentActor() ? await safeGet(pid, id) : null;
        const r = await orig.updateAutomation(pid, id, a);
        if (currentActor()) await record({ profileId: pid, area: 'automations', action: 'edit', target: a?.name || before?.name, before: brief(before), after: brief({ ...before, ...a }) });
        return r;
    };
    if (orig.setAutomationEnabled) store.setAutomationEnabled = async (pid, id, enabled) => {
        const r = await orig.setAutomationEnabled(pid, id, enabled);
        if (currentActor()) { const a = await safeGet(pid, id); await record({ profileId: pid, area: 'automations', action: enabled ? 'on' : 'off', target: a?.name || `#${id}` }); }
        return r;
    };
    if (orig.deleteAutomation) store.deleteAutomation = async (pid, id) => {
        const before = currentActor() ? await safeGet(pid, id) : null;
        const r = await orig.deleteAutomation(pid, id);
        if (currentActor()) await record({ profileId: pid, area: 'automations', action: 'delete', target: before?.name || `#${id}`, before: brief(before) });
        return r;
    };
    if (orig.setSettingsKey) store.setSettingsKey = async (pid, key, value) => {
        const log = currentActor() && !SKIP_KEYS.test(String(key));
        const before = log && orig.getSettingsKey ? await orig.getSettingsKey(pid, key).catch(() => null) : null;
        const r = await orig.setSettingsKey(pid, key, value);
        if (log && JSON.stringify(before ?? null) !== JSON.stringify(value ?? null)) {
            await record({ profileId: pid, area: KEY_AREA[key] || 'settings', action: value == null ? 'delete' : 'set', target: String(key), before, after: value });
        }
        return r;
    };
    store.__waveHWrapped = true;
    return store;
}

export async function attachWaveH(box, o = {}) {
    const { store, pool, logger } = box;
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotWaveH] ${msg}`, meta); } catch { /* ignore */ } };
    wrapStoreForActivity(store, o.record || recordActivity);
    const activity = o.activity || createActivityLog({ db: pool, logger });
    const editors = o.editors || createEditorStore({ db: pool });

    // Variable pack 2 for automations.
    try {
        const [renderMod, { registerVars2 }, { liveVars2 }] = await Promise.all([import('../render.js'), import('../../../services/certifried-bot/vars2.js'),
            o.vars ? Promise.resolve({ liveVars2: o.vars }) : import('../../../services/certifried-bot/vars2-live.js')]);
        registerVars2(renderMod, liveVars2);
    } catch (err) { log('warn', 'variable pack 2 did not register', { error: err?.message }); }

    // Prize keys and scheduled giveaways.
    let prizes = o.prizes || null; let schedules = o.schedules || null; let G = o.giveaways || null;
    if (!prizes || !schedules || !G) {
        const [{ default: encryption }, gp, gw] = await Promise.all([import('../../../utils/encryption.js'), import('../../../services/certifried-bot/giveaway-prizes.js'), import('../../../services/certifried-bot/giveaway.js')]);
        prizes ||= gp.createPrizeStore({ db: pool, encryption });
        schedules ||= gp.createScheduleStore({ db: pool });
        G ||= gw.giveaways;
    }
    const BASE = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
    async function channelOf(channelRowId) {
        const [rows] = await pool.query(`SELECT t.platform, t.channel_id, c.profile_id, c.login FROM tokes_channels t
            JOIN stream_bot_channels c ON c.platform = t.platform AND c.platform_user_id = t.channel_id WHERE t.id = ? LIMIT 1`, [Number(channelRowId)]);
        return rows[0] || null;
    }
    const deps = {
        schedules, prizes, giveaways: G, logger,
        linkFor: (token) => `${BASE}/prize/${token}`,
        platformOf: async (id) => (await channelOf(id))?.platform || 'twitch',
        isLive: async (id) => { const c = await channelOf(id); if (!c) return null; const i = await box.streamInfo?.get({ profileId: Number(c.profile_id), platform: c.platform, channelId: String(c.channel_id) }).catch(() => null); return i ? !!i.live : null; },
        say: async (id, text) => {
            const c = await channelOf(id);
            if (!c) return;
            await box.io.sendChat({ profileId: Number(c.profile_id), platform: c.platform, channelId: String(c.channel_id), login: c.login, text: String(text).slice(0, 480) }).catch(() => null);
        },
    };
    async function tick() {
        const { runSchedules } = await import('../../../services/certifried-bot/giveaway-prizes.js');
        return runSchedules(deps);
    }

    const timers = [];
    let busy = false;
    return {
        activity, editors, prizes, schedules, tick,
        start() {
            const every = (ms, fn) => { const h = setInterval(() => { fn().catch((err) => log('warn', 'tick failed', { error: err?.message })); }, ms); h.unref?.(); timers.push(h); };
            every(60_000, async () => { if (busy) return; busy = true; try { await tick(); } finally { busy = false; } });
            every(10 * 60_000, async () => {
                const { sweepExpired } = await import('../../../services/certifried-bot/command-edit.js');
                const r = await sweepExpired(pool);
                if (r.off || r.deleted) log('info', 'commands past their end date', r);
            });
            every(3600_000, async () => { const r = await prizes.sweep(); if (r.returned || r.wiped) log('info', 'prize keys swept', r); });
        },
        stop() { for (const h of timers.splice(0)) clearInterval(h); },
    };
}

export default { attachWaveH, wrapStoreForActivity };
