/*
 * Wave A: automatic ad breaks every N minutes while live, aware of Twitch's own ad schedule and snoozes (Twitch only).
 *
 * Scopes (all already in STREAM_BOT_SCOPES): channel:read:ads (GET /helix/channels/ads, the schedule), channel:edit:commercial
 * (POST /helix/channels/commercial, run one), channel:manage:ads (POST /helix/channels/ads/schedule/snooze, only with
 * "snooze for hype trains and raids"). A grant without one of them: the page says which (grantFor) and nothing runs.
 *
 *   decideAd(input) → { action: 'none' | 'warn' | 'run' | 'snooze', reason }      pure; the whole policy
 *     input = { now, cfg (settings.js cleanAutoAds value), live, startedAt, schedule: { nextAdAt, lastAdAt, length, snoozes,
 *               prerollFree } | null, state: { lastRunAt, warnedAt, snoozeSeenAt, lastSnoozes }, busyUntil }
 *     The rules, in order:
 *       off, not live, no schedule read                                         → none
 *       a hype train or raid in the last few minutes (busyUntil) and pauseForHype → none; with snoozeForHype and Twitch's own
 *         break due within 2 minutes and a snooze left                          → snooze
 *       the streamer (or anyone) snoozed: Twitch's snooze count went down       → none for 10 minutes ("respect the snooze")
 *       still in the first startAfterMin minutes of the stream                  → none
 *       last break (Twitch's last_ad_at or ours) less than everyMin ago          → none
 *       Twitch's own scheduled break is due within the next 5 minutes            → none (it would double up)
 *       otherwise due: warn first (once, when warn is on), run 60 s after the warning
 *   createAutoAds({ store, helix, twitch, io, streamInfo, grantFor, logger, now }) → { tick(), onPublish(pid, ev), start(), stop(), status(pid) }
 *     tick() every 30 s for profiles with autoAds.enabled. Never starts an ad in tests (fakes only).
 * Tested in tests/wave-a-basics.test.js.
 */
export const WARN_LEAD_MS = 60_000;
export const SNOOZE_HOLD_MS = 10 * 60_000;
export const TWITCH_SOON_MS = 5 * 60_000;
export const HYPE_HOLD_MS = 5 * 60_000;
export const AD_TICK_MS = 30_000;

const ms = (v) => { if (v == null || v === '') return null; const t = v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(t) ? t : null; };

export function decideAd({ now, cfg, live, startedAt = null, schedule = null, state = {}, busyUntil = 0 }) {
    if (!cfg?.enabled) return { action: 'none', reason: 'auto ads are off' };
    if (!live) return { action: 'none', reason: 'not live' };
    if (!schedule) return { action: 'none', reason: 'Twitch\'s ad schedule could not be read' };
    const nextAt = ms(schedule.nextAdAt);
    if (busyUntil && now < busyUntil) {
        if (cfg.snoozeForHype && nextAt && nextAt - now <= 2 * 60_000 && nextAt > now && Number(schedule.snoozes) > 0) return { action: 'snooze', reason: 'a hype train or raid is on; Twitch\'s break is close' };
        if (cfg.pauseForHype) return { action: 'none', reason: 'paused for a hype train or raid' };
    }
    if (state.snoozeSeenAt && now - state.snoozeSeenAt < SNOOZE_HOLD_MS) return { action: 'none', reason: 'the ad break was snoozed' };
    const start = ms(startedAt);
    if (start && now - start < (cfg.startAfterMin || 0) * 60_000) return { action: 'none', reason: 'the stream started a moment ago' };
    const last = Math.max(ms(schedule.lastAdAt) || 0, ms(state.lastRunAt) || 0);
    const every = (cfg.everyMin || 60) * 60_000;
    if (last && now - last < every) return { action: 'none', reason: 'the last break was recent' };
    if (nextAt && nextAt > now && nextAt - now <= TWITCH_SOON_MS) return { action: 'none', reason: 'Twitch\'s own break is coming up' };
    if (cfg.warn) {
        const warned = ms(state.warnedAt);
        if (!warned || (last && warned < last) || now - warned > 10 * 60_000) return { action: 'warn', reason: 'due: warning chat first' };
        if (now - warned < WARN_LEAD_MS) return { action: 'none', reason: 'warned chat; waiting a minute' };
    }
    return { action: 'run', reason: 'due' };
}

/** A lower snooze count than last time (and no refresh in between) means a snooze was used. */
export function snoozeUsed(prev, cur) {
    return prev != null && cur != null && Number(cur) < Number(prev);
}

export const AD_SCOPES = Object.freeze({ read: 'channel:read:ads', run: 'channel:edit:commercial', snooze: 'channel:manage:ads' });

export function createAutoAds({ db = null, store, helix, twitch, io, streamInfo, prefix = 'stream_bot_', logger = null, now = () => Date.now() }) {
    const state = new Map();        // pid -> { lastRunAt, warnedAt, snoozeSeenAt, lastSnoozes, last: { action, reason, at } }
    const busy = new Map();         // pid -> until (ms)
    let timer = null;
    let running = false;
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotAutoAds] ${msg}`, meta); } catch { /* ignore */ } };
    const st = (pid) => { let s = state.get(pid); if (!s) { s = {}; state.set(pid, s); } return s; };

    async function profiles() {
        if (!db) return [];
        try {
            const [rows] = await db.query(`SELECT id FROM \`${prefix}profiles\` WHERE enabled = 1 AND JSON_UNQUOTE(JSON_EXTRACT(settings, '$.autoAds.enabled')) = 'true' LIMIT 500`);
            return rows.map((r) => Number(r.id));
        } catch (err) { log('debug', 'profile list failed', { error: err?.message }); return []; }
    }

    async function one(pid) {
        const profile = await store.getProfile(pid);
        const cfg = profile?.settings?.autoAds;
        if (!cfg?.enabled) return { action: 'none', reason: 'off' };
        const tw = (await io.channelsFor(pid).catch(() => [])).find((c) => c.platform === 'twitch');
        if (!tw) return { action: 'none', reason: 'no Twitch channel linked' };
        const info = await streamInfo.get({ profileId: pid, platform: 'twitch', channelId: String(tw.platform_user_id) }).catch(() => null);
        const s = st(pid);
        let schedule = null;
        if (info?.live) {
            try { schedule = await twitch.adSchedule(pid); } catch (err) { s.last = { action: 'none', reason: err?.code === 'missing_scope' ? 'Reconnect Twitch: the grant cannot read the ad schedule' : 'Twitch\'s ad schedule could not be read', at: now() }; return s.last; }
            if (snoozeUsed(s.lastSnoozes, schedule.snoozes) && !s.weSnoozed) s.snoozeSeenAt = now();
            s.weSnoozed = false;
            s.lastSnoozes = schedule.snoozes;
        }
        const d = decideAd({ now: now(), cfg, live: !!info?.live, startedAt: info?.startedAt, schedule, state: s, busyUntil: busy.get(pid) || 0 });
        if (d.action === 'warn') {
            const r = await io.sendChat({ profileId: pid, platform: 'twitch', channelId: String(tw.platform_user_id), login: tw.login, text: cfg.warnText }).catch(() => ({ ok: false }));
            s.warnedAt = now();
            if (!r?.ok) log('info', 'ad warning not sent', { pid });
        } else if (d.action === 'run') {
            try {
                const r = await helix.startAd(pid, cfg.length);
                s.lastRunAt = now(); s.warnedAt = null;
                log('info', 'auto ad started', { pid, length: r.length });
            } catch (err) {
                d.action = 'none'; d.reason = err?.code === 'missing_scope' ? 'Reconnect Twitch: the grant cannot start ads' : `Twitch refused the ad: ${String(err?.message || '').slice(0, 120)}`;
                s.lastRunAt = now();   // do not retry every 30 s
            }
        } else if (d.action === 'snooze') {
            try { await twitch.snoozeAd(pid); s.weSnoozed = true; } catch (err) { d.reason = `could not snooze: ${String(err?.message || '').slice(0, 120)}`; }
        }
        s.last = { ...d, at: now() };
        return s.last;
    }

    async function tick() {
        if (running) return;
        running = true;
        try { for (const pid of await profiles()) await one(pid).catch((err) => log('warn', 'tick failed', { pid, error: err?.message })); } finally { running = false; }
    }

    return {
        tick, one, decideAd,
        /** Raids and hype trains hold the ads for a few minutes (feed.publish wrapper). */
        onPublish(pid, ev) {
            if (!ev || ev.platform !== 'twitch') return;
            if (ev.type === 'raid' || ev.type === 'hype_train.begin' || ev.type === 'hype_train.progress') busy.set(Number(pid), now() + HYPE_HOLD_MS);
            if (ev.type === 'stream.offline') state.delete(Number(pid));
        },
        status(pid) { const s = state.get(Number(pid)); return s?.last ? { ...s.last, at: new Date(s.last.at).toISOString(), lastRunAt: s.lastRunAt ? new Date(s.lastRunAt).toISOString() : null } : null; },
        start() { if (timer) return; timer = setInterval(() => { tick().catch(() => {}); }, AD_TICK_MS); timer.unref?.(); },
        stop() { if (timer) clearInterval(timer); timer = null; },
        _state: state, _busy: busy,
    };
}

export default { decideAd, snoozeUsed, createAutoAds, AD_SCOPES };
