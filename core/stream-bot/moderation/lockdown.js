/*
 * Lockdown (gap #5): raid and bot protection. A detector watches the live events; when a wave arrives (or a moderator types
 * !lockdown, or presses Lockdown in Studio Web) CertiFried switches the chosen protections on, says so in chat, and switches
 * them back off once chat has been quiet for N minutes (or after the longest time allowed).
 *
 * Two kinds (`mode` in the state):
 *   wave     a burst (the detector, a big raid) or started by hand. Ends once quiet / at maxMinutes, unless autoEnd is off.
 *   offline  started when the stream ends (`offline.lockOnEnd`, after `offline.delayMinutes`). Never ends on quiet: it stays
 *            until the stream goes live (`offline.liftOnLive`) or a person ends it. Uses its own protections (`offline.do`).
 * `offline.liftOnLive` ends any lockdown when the stream goes live, and the tick also checks the stream itself, so a missed
 * "went live" event (a restart, a lost EventSub message) cannot leave chat locked during a stream.
 *
 *   createDetector({ now })            sliding windows per profile
 *     .note(profileId, kind)           kind: firstChatters | actions | follows | suspicious | rate
 *     .check(profileId, triggers)      → { fire: kind|null, counts, noisy }   noisy: some window is at half its threshold or more
 *     .reset(profileId)
 *   kindOf(ev)                         which window a published event feeds (null for none)
 *   twitchChanges(current, cfg)        → { patch, restore }  the chat-settings PATCH that turns protection on, and the PATCH that
 *                                      puts back only what CertiFried changed (a mode that was already on stays on)
 *   createLockdown({ store, control, channelsOf, settingsOf, liveNow, raise, sendChat, log, now })
 *     .start(profile, { reason, by })  → { ok, applied[], failed[] }   reason 'offline' starts the offline kind
 *     .end(profile, { by, reason, silent })  → { ok, restored[], failed[] }
 *     .onEvent(profile, pub)           feed every published event here (auto start, raids, stream.online / offline, quiet bookkeeping)
 *     .tick(profile)                   every 15 s while one is on or waiting: ends it once quiet / at maxMinutes / once live,
 *                                      starts a waiting offline lockdown when its delay is over
 *     .state(profileId)                → { on, mode, since, reason, by, applied[], lastNoisyAt } | { on: false, pendingAt? }
 *     .holdNew(profileId, platform)    true while a lockdown asks to remove first-time chatters' lines on Kick / YouTube
 *     .tickProfiles()                  the profiles the 15-second tick visits
 *
 * What each platform can do (Wave B check of the public APIs):
 *   Twitch   followers-only, slow mode, emote-only, subscribers-only, unique chat, chat delay (PATCH /chat/settings,
 *            moderator:manage:chat_settings), Shield Mode (PUT /moderation/shield_mode, moderator:manage:shield_mode),
 *            AutoMod level (PUT /moderation/automod/settings, moderator:manage:automod_settings), the chat notice.
 *   Kick     the chat notice, and removing first-time chatters' lines while it lasts. Kick's public API has no chat-mode,
 *            shield or AutoMod endpoint.
 *   YouTube  removing first-time chatters' lines while it lasts (quota-capped by the YouTube service). The Data API has no
 *            slow or members-only switch. No chat notice on YouTube (it costs quota), unless chat send is set up anyway.
 * The state survives a restart (profile settings `lockdownState`, and `lockdownPending` for a waiting offline lockdown).
 * Tested in tests/wave-b-lockdown.test.js and tests/lockdown-live-offline.test.js.
 */

export const KINDS = Object.freeze(['firstChatters', 'actions', 'follows', 'suspicious', 'rate']);
const RATE_WINDOW_S = 60;
// stream-info.js caches a channel's live state for 60 s: right after "stream ended" it can still say live. Wait this long
// before trusting it, so a fresh offline lockdown is not lifted (or a waiting one skipped) on a stale "live".
export const LIVE_CACHE_GRACE_MS = 90_000;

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
    suspicious: 'several suspicious accounts', rate: 'a very fast chat', raid: 'a big raid', manual: 'started by hand',
    offline: 'the stream ended',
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
    if (cfg.subOnly) {
        patch.subscriber_mode = true;
        if (!current.subscriber_mode) restore.subscriber_mode = false;
    }
    if (cfg.uniqueChat) {
        patch.unique_chat_mode = true;
        if (!current.unique_chat_mode) restore.unique_chat_mode = false;
    }
    if (cfg.chatDelay) {
        patch.non_moderator_chat_delay = true;
        patch.non_moderator_chat_delay_duration = cfg.chatDelaySeconds ?? 2;
        if (current.non_moderator_chat_delay) { restore.non_moderator_chat_delay = true; restore.non_moderator_chat_delay_duration = current.non_moderator_chat_delay_duration ?? 2; } else restore.non_moderator_chat_delay = false;
    }
    return { patch, restore };
}

const MODE_LABELS = [['followers', 'followers-only'], ['slow', 'slow mode'], ['emoteOnly', 'emote-only'], ['subOnly', 'subscribers-only'],
    ['uniqueChat', 'unique chat'], ['chatDelay', 'chat delay']];

/**
 * control: { chatSettingsNow(pid), chatSettings(pid, body), shield(pid, on), shieldNow(pid), automodLevelNow(pid), setAutomodLevel(pid, n) }
 *          (twitch-mod.js; every call may throw a missing-scope error, recorded as "failed" with the reconnect words).
 * channelsOf(profileId) → [{ platform, platform_user_id, login }].
 * liveNow(profile, { except }) → true when any linked channel (other than platform `except`) is live; false when unknown.
 */
export function createLockdown({ store, control, channelsOf, settingsOf, liveNow = async () => false, raise = () => {}, sendChat = async () => ({ ok: false }),
    log = { add: async () => null }, now = () => Date.now(), detector = createDetector({ now }), words = (err) => err?.message || 'failed' } = {}) {
    const live = new Map();      // profileId -> state
    const pending = new Map();   // profileId -> { at, endedAt, platform }   an offline lockdown waiting for its delay
    const loaded = new Set();

    const stateOf = (pid) => live.get(Number(pid)) || null;
    async function persist(profile, st) {
        try { await store.setSettingsKey(profile.id, 'lockdownState', st ? { ...st, at: now() } : null); } catch { /* best effort */ }
    }
    async function persistPending(profile, p) {
        try { await store.setSettingsKey(profile.id, 'lockdownPending', p || null); } catch { /* best effort */ }
    }
    /** Load a lockdown (or a waiting offline one) that was there when the process restarted (once per profile). */
    function restore(profile) {
        if (loaded.has(profile.id)) return;
        loaded.add(profile.id);
        const s = profile.settings?.lockdownState;
        if (!live.has(profile.id)) live.set(profile.id, s && s.on ? { mode: 'wave', ...s } : { on: false });
        const p = profile.settings?.lockdownPending;
        if (p && Number.isFinite(Number(p.at)) && !pending.has(profile.id)) pending.set(profile.id, { at: Number(p.at), endedAt: Number(p.endedAt) || Number(p.at), platform: p.platform || null });
    }

    async function notice(profile, chans, text) {
        for (const c of chans) {
            if (c.platform === 'youtube') continue;
            try { await sendChat({ profileId: profile.id, platform: c.platform, channelId: c.platform_user_id, login: c.login, text }); } catch { /* best effort */ }
        }
    }

    async function start(profile, { reason = 'manual', by = null } = {}) {
        restore(profile);
        const mode = reason === 'offline' ? 'offline' : 'wave';
        const cur = stateOf(profile.id);
        if (cur?.on) {
            // The stream ended during a wave lockdown: swap it for the offline one (its own protections, no quiet end).
            if (mode === 'offline' && cur.mode !== 'offline') await end(profile, { by, reason: 'stream ended', silent: true });
            else return { ok: true, already: true, state: cur };
        }
        if (pending.has(profile.id)) { pending.delete(profile.id); await persistPending(profile, null); }
        const cfg = settingsOf(profile).lockdown;
        const want = mode === 'offline' ? cfg.offline.do : cfg.do;
        const chans = await channelsOf(profile.id).catch(() => []);
        const applied = [];
        const failed = [];
        const prior = {};
        const tw = chans.find((c) => c.platform === 'twitch');
        if (tw && control) {
            const modes = MODE_LABELS.filter(([k]) => want[k]);
            if (modes.length) {
                try {
                    const current = await control.chatSettingsNow(profile.id);
                    const { patch, restore: back } = twitchChanges(current || {}, want);
                    await control.chatSettings(profile.id, patch);
                    prior.chat = back;
                    for (const [, label] of modes) applied.push(label);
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
        if (want.holdNew && chans.some((c) => c.platform === 'kick' || c.platform === 'youtube')) applied.push('first-time chatters held on Kick and YouTube');
        const st = { on: true, mode, since: now(), reason, by, applied, prior, lastNoisyAt: now(), holdNew: !!want.holdNew };
        live.set(profile.id, st);
        await persist(profile, st);
        if (want.notice) await notice(profile, chans, want.noticeText);
        const logId = await log.add(profile.id, { kind: 'lockdown', action: 'start', actor: by, detail: { reason, reasonText: REASON_WORDS[reason] || reason, mode, applied, failed } }).catch(() => null);
        raise(profile.id, { type: 'mod.lockdown', active: true, reason, mode, applied });
        return { ok: true, applied, failed, logId, state: st };
    }

    async function end(profile, { by = null, reason = 'manual', silent = false } = {}) {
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
        if (!silent) {
            const doSet = st.mode === 'offline' ? cfg.offline.do : cfg.do;
            if (reason === 'went live') { if (cfg.offline.liveNotice) await notice(profile, chans, cfg.offline.liveNoticeText); }
            else if (cfg.announceEnd && doSet.notice) await notice(profile, chans, 'The lockdown is over. Chat is back to normal.');
        }
        await log.add(profile.id, { kind: 'lockdown', action: 'end', actor: by, detail: { reason, mode: st.mode || 'wave', minutes: Math.round((now() - st.since) / 60000), restored, failed } }).catch(() => null);
        raise(profile.id, { type: 'mod.lockdown', active: false, reason, mode: st.mode || 'wave' });
        return { ok: true, restored, failed };
    }

    /** "Start by itself" is limited to live / offline time when the streamer chose that. */
    async function autoAllowed(profile, cfg) {
        if (cfg.autoWhen === 'always') return true;
        const isLive = await liveNow(profile).catch(() => false);
        return cfg.autoWhen === 'live' ? isLive : !isLive;
    }

    async function onStreamOnline(profile, cfg) {
        if (pending.has(profile.id)) { pending.delete(profile.id); await persistPending(profile, null); }
        const st = stateOf(profile.id);
        if (cfg.offline.liftOnLive && st?.on) return end(profile, { by: 'CertiFried', reason: 'went live' });
        return null;
    }

    async function onStreamOffline(profile, cfg, platform) {
        if (!cfg.offline.lockOnEnd) return null;
        if (stateOf(profile.id)?.mode === 'offline') return null;
        // Streaming to several platforms: lock only once the last one has ended.
        if (await liveNow(profile, { except: platform }).catch(() => false)) return null;
        if (!cfg.offline.delayMinutes) return start(profile, { reason: 'offline', by: 'CertiFried' });
        const p = { at: now() + cfg.offline.delayMinutes * 60_000, endedAt: now(), platform: platform || null };
        pending.set(profile.id, p);
        await persistPending(profile, p);
        return { ok: true, pending: true, at: p.at };
    }

    async function onEvent(profile, pub) {
        if (!pub?.type) return null;
        restore(profile);
        const cfg = settingsOf(profile).lockdown;
        if (pub.type === 'stream.online') return onStreamOnline(profile, cfg);
        if (pub.type === 'stream.offline') return onStreamOffline(profile, cfg, pub.platform);
        if (pub.type === 'raid') {
            const t = cfg.triggers.raid;
            if (!cfg.auto || !t.on || Number(pub.amount || 0) < t.minViewers || stateOf(profile.id)?.on) return null;
            if (!(await autoAllowed(profile, cfg))) return null;
            return start(profile, { reason: 'raid', by: 'CertiFried' });
        }
        const kind = kindOf(pub);
        if (!kind) return null;
        detector.note(profile.id, kind);
        const c = detector.check(profile.id, cfg.triggers);
        const st = stateOf(profile.id);
        if (st?.on) { if (c.noisy || c.fire) st.lastNoisyAt = now(); return null; }
        if (cfg.auto && c.fire && await autoAllowed(profile, cfg)) return start(profile, { reason: c.fire, by: 'CertiFried' });
        return null;
    }

    async function tick(profile) {
        restore(profile);
        const cfg = settingsOf(profile).lockdown;
        const p = pending.get(profile.id);
        if (p && now() >= p.at) {
            if (now() - p.endedAt < LIVE_CACHE_GRACE_MS) return null;   // the "live" cache could still be from before the end
            pending.delete(profile.id);
            await persistPending(profile, null);
            if (!cfg.offline.lockOnEnd) return null;                     // switched off while it waited
            if (await liveNow(profile).catch(() => false)) return null;  // back live (the online event may have been missed)
            return start(profile, { reason: 'offline', by: 'CertiFried' });
        }
        const st = stateOf(profile.id);
        if (!st?.on) return null;
        // A missed "went live" event must not leave chat locked during a stream.
        if (cfg.offline.liftOnLive && st.mode === 'offline' && now() - st.since >= LIVE_CACHE_GRACE_MS && await liveNow(profile).catch(() => false)) {
            return end(profile, { by: 'CertiFried', reason: 'went live' });
        }
        if (st.mode === 'offline' || !cfg.autoEnd) return null;
        const c = detector.check(profile.id, cfg.triggers);
        if (c.noisy) st.lastNoisyAt = now();
        if (now() - st.since >= cfg.maxMinutes * 60_000) return end(profile, { by: 'CertiFried', reason: 'longest time reached' });
        if (now() - (st.lastNoisyAt || st.since) >= cfg.quietMinutes * 60_000) return end(profile, { by: 'CertiFried', reason: 'quiet again' });
        return null;
    }

    const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
    return {
        start, end, onEvent, tick, detector,
        state(profileId) {
            const s = stateOf(profileId);
            if (s?.on) return { ...s, mode: s.mode || 'wave', since: iso(s.since), lastNoisyAt: iso(s.lastNoisyAt) };
            const p = pending.get(Number(profileId));
            return p ? { on: false, pendingAt: iso(p.at) } : { on: false };
        },
        holdNew(profileId, platform) { const s = stateOf(profileId); return !!(s?.on && s.holdNew && (platform === 'kick' || platform === 'youtube')); },
        restore,
        activeProfiles: () => [...live.entries()].filter(([, s]) => s.on).map(([pid]) => pid),
        tickProfiles: () => [...new Set([...live.entries()].filter(([, s]) => s.on).map(([pid]) => pid).concat([...pending.keys()]))],
    };
}

export default { createDetector, createLockdown, kindOf, twitchChanges, KINDS, REASON_WORDS, LIVE_CACHE_GRACE_MS };
