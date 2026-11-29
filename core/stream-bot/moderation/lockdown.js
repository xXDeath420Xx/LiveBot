/*
 * Lockdown (gap #5): raid and bot protection. A detector watches the live events; when a wave arrives (or a moderator types
 * !lockdown, or presses Lockdown in Studio Web) CertiFried switches the chosen protections on, says so in chat, and switches
 * them back off once chat has been quiet for N minutes (or after the longest time allowed).
 *
 *   createDetector({ now })            sliding windows per profile
 *     .note(profileId, kind)           kind: firstChatters | actions | follows | suspicious | rate
 *     .check(profileId, triggers)      → { fire: kind|null, counts, noisy }   noisy: some window is at half its threshold or more
 *     .reset(profileId)
 *   kindOf(ev)                         which window a published event feeds (null for none)
 *   twitchChanges(current, cfg)        → { patch, restore }  the chat-settings PATCH that turns protection on, and the PATCH that
 *                                      puts back only what CertiFried changed (a mode that was already on stays on)
 *   createLockdown({ store, control, platform, settingsOf, raise, sendChat, log, now })
 *     .start(profile, { reason, by })  → { ok, applied[], failed[] }
 *     .end(profile, { by, reason })    → { ok, restored[], failed[] }
 *     .onEvent(profile, pub)           feed every published event here (auto start when `auto`, quiet bookkeeping)
 *     .tick(profile)                   every 15 s while one is on: ends it once quiet, or at maxMinutes
 *     .state(profileId)                → { on, since, reason, by, applied[], lastNoisyAt } | { on: false }
 *     .holdNew(profileId, platform)    true while a lockdown asks to remove first-time chatters' lines on Kick / YouTube
 *
 * What each platform can do (Wave B check of the public APIs):
 *   Twitch   followers-only, slow mode, emote-only (PATCH /chat/settings, moderator:manage:chat_settings), Shield Mode
 *            (PUT /moderation/shield_mode, moderator:manage:shield_mode), AutoMod level (PUT /moderation/automod/settings,
 *            moderator:manage:automod_settings), the chat notice.
 *   Kick     the chat notice, and removing first-time chatters' lines while it lasts. Kick's public API has no chat-mode,
 *            shield or AutoMod endpoint.
 *   YouTube  removing first-time chatters' lines while it lasts (quota-capped by the YouTube service). The Data API has no
 *            slow or members-only switch. No chat notice on YouTube (it costs quota), unless chat send is set up anyway.
 * The state survives a restart (profile settings `lockdownState`), so a lockdown started before a restart still ends.
 * Tested in tests/wave-b-lockdown.test.js.
 */

export const KINDS = Object.freeze(['firstChatters', 'actions', 'follows', 'suspicious', 'rate']);
const RATE_WINDOW_S = 60;

export function kindOf(ev) {
    switch (ev?.type) {
        case 'chat.first_words': return 'firstChatters';
        case 'mod.timeout': case 'mod.ban': case 'mod.filter': return 'actions';
        case 'follow': return ev.platform === 'youtube' ? null : 'follows';
        case 'mod.suspicious': return 'suspicious';
        case 'chat': return 'rate';
        default: return null;
    }
}

export function createDetector({ now = () => Date.now(), maxKeep = 6000 } = {}) {
    const windows = new Map();   // 'pid:kind' -> [ms]
    const key = (pid, kind) => `${pid}:${kind}`;
    return {
        note(profileId, kind) {
            if (!KINDS.includes(kind)) return;
            const k = key(profileId, kind);
            const list = windows.get(k) || [];
            list.push(now());
            if (list.length > maxKeep) list.splice(0, list.length - maxKeep);
            windows.set(k, list);
        },
        check(profileId, triggers = {}) {
            const t = now();
            const counts = {};
            let fire = null;
            let noisy = false;
            for (const kind of KINDS) {
                const cfg = triggers[kind];
                if (!cfg?.on) continue;
                const secs = kind === 'rate' ? RATE_WINDOW_S : cfg.seconds;
                const limit = kind === 'rate' ? cfg.perMinute : cfg.count;
                const list = (windows.get(key(profileId, kind)) || []).filter((x) => t - x < secs * 1000);
                windows.set(key(profileId, kind), list);
                counts[kind] = list.length;
                if (list.length >= limit && !fire) fire = kind;
                if (list.length >= Math.ceil(limit / 2)) noisy = true;
            }
            return { fire, counts, noisy };
        },
        reset(profileId) { for (const kind of KINDS) windows.delete(key(profileId, kind)); },
    };
}

export const REASON_WORDS = Object.freeze({
    firstChatters: 'a wave of first-time chatters', actions: 'a burst of timeouts and bans', follows: 'a flood of follows',
    suspicious: 'several suspicious accounts', rate: 'a very fast chat', manual: 'started by hand',
});

/** current: Helix GET /chat/settings data[0]. Only modes CertiFried turns on are restored afterwards. */
export function twitchChanges(current = {}, cfg = {}) {
    const patch = {};
    const restore = {};
    if (cfg.followers) {
        patch.follower_mode = true;
        patch.follower_mode_duration = cfg.followersMinutes ?? 10;
        if (current.follower_mode) { restore.follower_mode = true; restore.follower_mode_duration = current.follower_mode_duration ?? 0; } else restore.follower_mode = false;
    }
    if (cfg.slow) {
        patch.slow_mode = true;
        patch.slow_mode_wait_time = cfg.slowSeconds ?? 10;
        if (current.slow_mode) { restore.slow_mode = true; restore.slow_mode_wait_time = current.slow_mode_wait_time ?? 30; } else restore.slow_mode = false;
    }
    if (cfg.emoteOnly) {
        patch.emote_mode = true;
        if (!current.emote_mode) restore.emote_mode = false;
    }
    return { patch, restore };
}

/**
 * control: { chatSettingsNow(pid), chatSettings(pid, body), shield(pid, on), shieldNow(pid), automodLevelNow(pid), setAutomodLevel(pid, n) }
 *          (twitch-mod.js; every call may throw a missing-scope error, recorded as "failed" with the reconnect words).
 * platform: { channels(profileId) → [{ platform, platform_user_id, login }] }.
 */
export function createLockdown({ store, control, channelsOf, settingsOf, raise = () => {}, sendChat = async () => ({ ok: false }), log = { add: async () => null },
    now = () => Date.now(), detector = createDetector({ now }), words = (err) => err?.message || 'failed' } = {}) {
    const live = new Map();   // profileId -> state

    const stateOf = (pid) => live.get(Number(pid)) || null;
    async function persist(profile, st) {
        try { await store.setSettingsKey(profile.id, 'lockdownState', st ? { ...st, at: now() } : null); } catch { /* best effort */ }
    }
    /** Load a lockdown that was on when the process restarted (once per profile). */
    function restore(profile) {
        if (live.has(profile.id)) return;
        const s = profile.settings?.lockdownState;
        if (s && s.on) live.set(profile.id, { ...s });
        else live.set(profile.id, { on: false });
    }

    async function notice(profile, chans, text) {
        for (const c of chans) {
            if (c.platform === 'youtube') continue;
            try { await sendChat({ profileId: profile.id, platform: c.platform, channelId: c.platform_user_id, login: c.login, text }); } catch { /* best effort */ }
        }
    }

    async function start(profile, { reason = 'manual', by = null } = {}) {
        restore(profile);
        const cur = stateOf(profile.id);
        if (cur?.on) return { ok: true, already: true, state: cur };
        const cfg = settingsOf(profile).lockdown;
        const chans = await channelsOf(profile.id).catch(() => []);
        const applied = [];
        const failed = [];
        const prior = {};
        const tw = chans.find((c) => c.platform === 'twitch');
        if (tw && control) {
            const want = cfg.do;
            if (want.followers || want.slow || want.emoteOnly) {
                try {
                    const current = await control.chatSettingsNow(profile.id);
                    const { patch, restore: back } = twitchChanges(current || {}, want);
                    await control.chatSettings(profile.id, patch);
                    prior.chat = back;
                    if (want.followers) applied.push('followers-only');
                    if (want.slow) applied.push('slow mode');
                    if (want.emoteOnly) applied.push('emote-only');
                } catch (err) { failed.push({ what: 'chat modes', error: words(err) }); }
            }
            if (want.shield) {
                try {
                    const was = await control.shieldNow(profile.id).catch(() => false);
                    if (!was) { await control.shield(profile.id, true); prior.shield = true; }
                    applied.push('Shield Mode');
                } catch (err) { failed.push({ what: 'Shield Mode', error: words(err) }); }
            }
            if (want.automodLevel > 0) {
                try {
                    const was = await control.automodLevelNow(profile.id);
                    if (was == null || was < want.automodLevel) { await control.setAutomodLevel(profile.id, want.automodLevel); prior.automodLevel = was ?? 0; }
                    applied.push(`AutoMod level ${want.automodLevel}`);
                } catch (err) { failed.push({ what: 'AutoMod level', error: words(err) }); }
            }
        }
        if (cfg.do.holdNew && chans.some((c) => c.platform === 'kick' || c.platform === 'youtube')) applied.push('first-time chatters held on Kick and YouTube');
        const st = { on: true, since: now(), reason, by, applied, prior, lastNoisyAt: now(), holdNew: !!cfg.do.holdNew };
        live.set(profile.id, st);
        await persist(profile, st);
        if (cfg.do.notice) await notice(profile, chans, cfg.do.noticeText);
        const logId = await log.add(profile.id, { kind: 'lockdown', action: 'start', actor: by, detail: { reason, reasonText: REASON_WORDS[reason] || reason, applied, failed } }).catch(() => null);
        raise(profile.id, { type: 'mod.lockdown', active: true, reason, applied });
        return { ok: true, applied, failed, logId, state: st };
    }

    async function end(profile, { by = null, reason = 'manual' } = {}) {
        restore(profile);
        const st = stateOf(profile.id);
        if (!st?.on) return { ok: true, already: true };
        const cfg = settingsOf(profile).lockdown;
        const chans = await channelsOf(profile.id).catch(() => []);
        const restored = [];
        const failed = [];
        if (chans.some((c) => c.platform === 'twitch') && control) {
            if (st.prior?.chat && Object.keys(st.prior.chat).length) {
                try { await control.chatSettings(profile.id, st.prior.chat); restored.push('chat modes'); } catch (err) { failed.push({ what: 'chat modes', error: words(err) }); }
            }
            if (st.prior?.shield) {
                try { await control.shield(profile.id, false); restored.push('Shield Mode off'); } catch (err) { failed.push({ what: 'Shield Mode', error: words(err) }); }
            }
            if (st.prior?.automodLevel != null) {
                try { await control.setAutomodLevel(profile.id, st.prior.automodLevel); restored.push('AutoMod level'); } catch (err) { failed.push({ what: 'AutoMod level', error: words(err) }); }
            }
        }
        live.set(profile.id, { on: false });
        detector.reset(profile.id);
        await persist(profile, null);
        if (cfg.announceEnd && cfg.do.notice) await notice(profile, chans, 'The lockdown is over. Chat is back to normal.');
        await log.add(profile.id, { kind: 'lockdown', action: 'end', actor: by, detail: { reason, minutes: Math.round((now() - st.since) / 60000), restored, failed } }).catch(() => null);
        raise(profile.id, { type: 'mod.lockdown', active: false, reason });
        return { ok: true, restored, failed };
    }

    async function onEvent(profile, pub) {
        const kind = kindOf(pub);
        if (!kind) return null;
        restore(profile);
        detector.note(profile.id, kind);
        const cfg = settingsOf(profile).lockdown;
        const c = detector.check(profile.id, cfg.triggers);
        const st = stateOf(profile.id);
        if (st?.on) { if (c.noisy || c.fire) st.lastNoisyAt = now(); return null; }
        if (cfg.auto && c.fire) return start(profile, { reason: c.fire, by: 'CertiFried' });
        return null;
    }

    async function tick(profile) {
        restore(profile);
        const st = stateOf(profile.id);
        if (!st?.on) return null;
        const cfg = settingsOf(profile).lockdown;
        const c = detector.check(profile.id, cfg.triggers);
        if (c.noisy) st.lastNoisyAt = now();
        if (now() - st.since >= cfg.maxMinutes * 60_000) return end(profile, { by: 'CertiFried', reason: 'longest time reached' });
        if (now() - (st.lastNoisyAt || st.since) >= cfg.quietMinutes * 60_000) return end(profile, { by: 'CertiFried', reason: 'quiet again' });
        return null;
    }

    return {
        start, end, onEvent, tick, detector,
        state(profileId) { const s = stateOf(profileId); return s?.on ? { ...s, since: new Date(s.since).toISOString(), lastNoisyAt: s.lastNoisyAt ? new Date(s.lastNoisyAt).toISOString() : null } : { on: false }; },
        holdNew(profileId, platform) { const s = stateOf(profileId); return !!(s?.on && s.holdNew && (platform === 'kick' || platform === 'youtube')); },
        restore,
        activeProfiles: () => [...live.entries()].filter(([, s]) => s.on).map(([pid]) => pid),
    };
}

export default { createDetector, createLockdown, kindOf, twitchChanges, KINDS, REASON_WORDS };
