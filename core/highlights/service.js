/*
 * Stream highlights: the service. After a Twitch or Kick stream ends, it ranks the stream's moments from chat counts,
 * support events and (for the owner only) audio peaks the owner's PC found in a local recording.
 *
 *   createHighlightService({ store, sbStore, twitch, notify, ownerId, logger, now, rankDelayMs })
 *     .settingsFor(profile) → { enabled, audio, default }      per profile; off by default, on by default for the owner
 *     .setEnabled(profile, enabled, byUserId)
 *     .onEvent(profileId, ev)                                  every published stream bot event (attach wraps feed.publish)
 *     .flush(force?)                                           write finished minutes (the timer calls it every 20 s)
 *     .tick()                                                  close streams the bot missed the end of, rank what is due,
 *                                                              expire PC leases (the timer calls it every 2 minutes)
 *     .rankStream(id, { notifyReady })                         rank (again) and store the moments; keeps clips already made
 *     .page(profile, { streamId })                             what the Highlights page shows
 *     .createClip(profile, momentId)                           Twitch: Create Clip From VOD (channel:manage:clips)
 *     .applyAudio(streamId, { source, peaks, error })          the PC's result (worker-api.js)
 *
 * Chat lines are counted in memory per minute (lines, distinct chatters, emotes, laughing, hype, capitals, "clip it",
 * the most repeated word) and only those numbers are written. Message text and chatter ids never reach the database.
 * Tested in tests/stream-highlights.test.js with fake stores.
 */
import crypto from 'node:crypto';
import { lineSignals, minuteOf } from './signals.js';
import { rankMoments, twitchTime, clockTime } from './rank.js';
import { STREAM_STATE, AUDIO_STATE } from './store.js';

export const PLATFORMS = Object.freeze(['twitch', 'kick']);
export const RANK_DELAY_MS = 10 * 60_000;           // Twitch finishes the VOD a few minutes after the stream ends
export const STALE_LIVE_MS = 3 * 60 * 60_000;        // no chat and no offline for 3 hours: the bot missed the end
export const AUDIO_LEASE_MS = 45 * 60_000;
export const AUDIO_MAX_ATTEMPTS = 3;
export const AUDIO_MAX_AGE_MS = 7 * 24 * 3600_000;
const SETTINGS_CACHE_MS = 60_000;
const CLIP_SECONDS = 30;

export function createHighlightService({ store, sbStore, twitch = null, notify = null, ownerId = process.env.BOT_OWNER_ID || null, audioEnabled = process.env.HIGHLIGHTS_AUDIO !== 'off',
    logger = null, now = () => Date.now(), rankDelayMs = RANK_DELAY_MS } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[Highlights] ${msg}`, meta); } catch { /* ignore */ } };
    const buckets = new Map();      // 'profile|platform|channel' -> { minute, lines, chatters:Set, emotes, laugh, hype, caps, clip, tokens:Map }
    const settingsCache = new Map(); // profileId -> { at, value }
    const isOwner = (profile) => !!(ownerId && String(profile?.ownerDiscordId ?? profile?.owner_discord_id ?? '') === String(ownerId));

    function settingsFor(profile) {
        const s = profile?.settings?.highlights;
        const def = isOwner(profile);
        const enabled = typeof s?.enabled === 'boolean' ? s.enabled : def;
        return { enabled, default: def, audio: enabled && def && audioEnabled, setAt: s?.setAt || null };
    }
    async function enabledFor(profileId) {
        const hit = settingsCache.get(profileId);
        if (hit && now() - hit.at < SETTINGS_CACHE_MS) return hit.value;
        let value = false;
        try { value = settingsFor(await sbStore.getProfile(profileId)).enabled; } catch { value = false; }
        settingsCache.set(profileId, { at: now(), value });
        return value;
    }
    async function setEnabled(profile, enabled, byUserId) {
        await sbStore.setSettingsKey(profile.id, 'highlights', { enabled: !!enabled, setAt: new Date(now()).toISOString(), setBy: String(byUserId || '') });
        settingsCache.delete(Number(profile.id));
        return { enabled: !!enabled };
    }

    // ── counting chat ──
    function count(profileId, ev) {
        const key = `${profileId}|${ev.platform}|${ev.channelId}`;
        const minute = minuteOf(new Date(ev.occurredAt || now()).getTime() || now());
        let b = buckets.get(key);
        if (b && b.minute !== minute) { write(key, b); b = null; }
        if (!b) { b = { minute, lines: 0, chatters: new Set(), emotes: 0, laugh: 0, hype: 0, caps: 0, clip: 0, tokens: new Map() }; buckets.set(key, b); }
        const s = lineSignals(ev.message, ev.platform);
        b.lines++;
        // The chatter is counted as a short hash for this minute only; nothing about them is kept after the flush.
        if (ev.user?.id && b.chatters.size < 5000) b.chatters.add(crypto.createHash('sha1').update(`${ev.platform}:${ev.user.id}`).digest('hex').slice(0, 12));
        b.emotes += s.emotes; b.laugh += s.laugh; b.hype += s.hype; b.caps += s.caps; b.clip += s.clip;
        if (b.tokens.size < 2000) for (const t of s.tokens) b.tokens.set(t, (b.tokens.get(t) || 0) + 1);
    }
    function write(key, b) {
        buckets.delete(key);
        const [profileId, platform, channelId] = key.split('|');
        let top = 0;
        for (const n of b.tokens.values()) if (n > top) top = n;
        store.addMinute({ profileId: Number(profileId), platform, channelId, minute: b.minute, lines: b.lines, chatters: b.chatters.size,
            emotes: b.emotes, laugh: b.laugh, hype: b.hype, caps: b.caps, clip: b.clip, topRepeat: top })
            .catch((err) => log('warn', 'minute not written', { error: err?.message }));
    }
    function flush(force = false) {
        const cur = minuteOf(now());
        for (const [key, b] of [...buckets]) if (force || b.minute < cur) write(key, b);
    }

    async function onEvent(profileId, ev) {
        if (!ev || ev.test || !PLATFORMS.includes(ev.platform) || ev.channelId == null) return;
        const pid = Number(profileId);
        if (!(await enabledFor(pid))) return;
        if (ev.type === 'chat') return count(pid, ev);
        if (ev.type === 'stream.online') {
            const login = await loginFor(pid, ev.platform, ev.channelId);
            await store.openStream({ profileId: pid, platform: ev.platform, channelId: String(ev.channelId), channelLogin: login,
                streamId: ev.metadata?.streamId || null, startedAt: new Date(ev.occurredAt || now()) });
            return;
        }
        if (ev.type === 'stream.offline') {
            flush(true);
            let open = await store.openStreamFor(pid, ev.platform, String(ev.channelId));
            if (!open) open = await recoverStart(pid, ev.platform, String(ev.channelId));
            if (open) await store.closeStream(open.id, { endedAt: new Date(now()), rankAfter: new Date(now() + rankDelayMs) });
        }
    }
    async function loginFor(profileId, platform, channelId) {
        try {
            const c = (await sbStore.listChannels(profileId)).find((x) => x.platform === platform && String(x.platform_user_id ?? x.platformUserId) === String(channelId));
            return c?.login || null;
        } catch { return null; }
    }
    /** The bot missed the online (restart mid-stream): start the broadcast at the first chat minute of the last 12 hours. */
    async function recoverStart(profileId, platform, channelId) {
        const to = new Date(now());
        const minutes = await store.minutesFor(profileId, platform, channelId, new Date(now() - 12 * 3600_000), to);
        if (minutes.length < 5) return null;
        let i = minutes.length - 1;   // walk back while the gaps are under 30 minutes
        while (i > 0 && minutes[i].minute - minutes[i - 1].minute < 30 * 60_000) i--;
        return store.openStream({ profileId, platform, channelId, channelLogin: await loginFor(profileId, platform, channelId), startedAt: minutes[i].minute });
    }

    // ── ranking ──
    async function rankStream(id, { notifyReady = true } = {}) {
        const s = await store.streamById(id);
        if (!s || !s.endedAt) return null;
        const profile = await sbStore.getProfile(s.profileId);
        if (!profile) return null;
        const patch = {};
        if (s.platform === 'twitch' && !s.vodId && twitch) {
            try {
                const vod = await twitch.findVod(s.profileId, { userId: s.channelId, streamId: s.streamId, startedAt: s.startedAt });
                if (vod) Object.assign(patch, { vodId: vod.id, vodUrl: vod.url, vodCreatedAt: vod.createdAt, vodDurationS: vod.durationS });
            } catch (err) { log('info', 'VOD lookup failed', { streamId: id, error: err?.message }); }
        }
        const minutes = await store.minutesFor(s.profileId, s.platform, s.channelId, new Date(s.startedAt.getTime() - 60_000), s.endedAt);
        const events = await store.eventsBetween(s.profileId, s.startedAt, new Date(s.endedAt.getTime() + 60_000));
        const audio = s.audioState === AUDIO_STATE.DONE ? s.audioPeaks : [];
        const ranked = rankMoments({ startedAt: s.startedAt, endedAt: s.endedAt, minutes, events, audio });
        // Keep any clip already made: it moves to the new moment nearest to it (within a minute).
        const old = await store.momentsFor(s.id);
        for (const o of old.filter((m) => m.clipId)) {
            const near = ranked.filter((m) => !m.clipId).sort((a, b) => Math.abs(a.at - o.at) - Math.abs(b.at - o.at))[0];
            if (near && Math.abs(near.at - o.at) <= 60_000) Object.assign(near, { clipId: o.clipId, clipUrl: o.clipUrl, clipEditUrl: o.clipEditUrl, clipCreatedAt: o.clipCreatedAt });
            else ranked.push({ at: o.at, offsetS: o.offsetS, score: 0, reasons: [{ kind: 'clip_made', label: 'You clipped this' }], clipId: o.clipId, clipUrl: o.clipUrl, clipEditUrl: o.clipEditUrl, clipCreatedAt: o.clipCreatedAt });
        }
        await store.replaceMoments(s.id, s.profileId, ranked);
        Object.assign(patch, { state: STREAM_STATE.RANKED, rankedAt: new Date(now()) });
        if (s.audioState === AUDIO_STATE.NONE && settingsFor(profile).audio) patch.audioState = AUDIO_STATE.QUEUED;
        const tellNow = notifyReady && !s.notifiedAt && ranked.length > 0;
        if (tellNow) patch.notifiedAt = new Date(now());
        await store.updateStream(s.id, patch);
        if (tellNow && notify) {
            notify(String(profile.ownerDiscordId ?? profile.owner_discord_id), { title: 'Highlights ready', body: `${ranked.length} moment${ranked.length === 1 ? '' : 's'} from your last stream`,
                url: `/stream/bot/highlights?stream=${s.id}`, tag: `highlights-${s.id}` }).catch?.(() => {});
        }
        return { id: s.id, moments: ranked.length };
    }

    async function tick() {
        flush();
        const t = now();
        for (const s of await store.openStreams()) {
            const last = await store.lastMinute(s.profileId, s.platform, s.channelId);
            const lastMs = Math.max(s.startedAt?.getTime() || 0, last?.getTime() || 0);
            if (t - lastMs > STALE_LIVE_MS) await store.closeStream(s.id, { endedAt: new Date(lastMs + 60_000), rankAfter: new Date(t) });
        }
        for (const s of await store.dueForRanking(new Date(t))) {
            try { await rankStream(s.id); } catch (err) {
                log('warn', 'ranking failed', { streamId: s.id, error: err?.message });
                await store.updateStream(s.id, { rankAfter: new Date(t + 30 * 60_000) }).catch(() => {});
            }
        }
        for (const s of await store.expiredAudioLeases(new Date(t))) {
            await store.updateStream(s.id, s.audioAttempts >= AUDIO_MAX_ATTEMPTS
                ? { audioState: AUDIO_STATE.FAILED, audioError: 'The PC stopped answering three times', audioLeaseHash: null, audioLeasedUntil: null }
                : { audioState: AUDIO_STATE.QUEUED, audioLeaseHash: null, audioLeasedUntil: null });
        }
    }

    async function applyAudio(streamId, { source = null, peaks = [], error = null } = {}) {
        if (error || source === 'none') {
            await store.updateStream(streamId, { audioState: error ? AUDIO_STATE.FAILED : AUDIO_STATE.NO_RECORDING, audioError: error ? String(error).slice(0, 250) : null, audioLeaseHash: null, audioLeasedUntil: null });
            return { ok: true, reranked: false };
        }
        await store.updateStream(streamId, { audioState: AUDIO_STATE.DONE, audioSource: source, audioPeaks: peaks, audioError: null, audioLeaseHash: null, audioLeasedUntil: null });
        await rankStream(streamId, { notifyReady: true });
        return { ok: true, reranked: true };
    }

    // ── the page ──
    function links(s, m) {
        if (s.platform === 'twitch') {
            if (s.vodId && s.vodCreatedAt) {
                const vodOffset = Math.max(0, Math.round((m.at - s.vodCreatedAt) / 1000));
                return { watchUrl: `https://www.twitch.tv/videos/${s.vodId}?t=${twitchTime(Math.max(0, vodOffset - 10))}`, vodOffset, canClip: !m.clipId };
            }
            return { watchUrl: s.channelLogin ? `https://www.twitch.tv/${encodeURIComponent(s.channelLogin)}/videos?filter=archives` : null, vodOffset: null, canClip: false };
        }
        // Kick has no public VOD or clip API: the channel's videos page and the time into the stream.
        return { watchUrl: s.channelLogin ? `https://kick.com/${encodeURIComponent(s.channelLogin)}/videos` : null, vodOffset: null, canClip: false };
    }
    async function page(profile, { streamId = null } = {}) {
        const settings = settingsFor(profile);
        if (!(await store.available())) return { ready: false, settings, streams: [], current: null };
        const streams = await store.listStreams(profile.id, { limit: 30 });
        const current = streams.find((s) => s.id === Number(streamId)) || streams.find((s) => s.state === STREAM_STATE.RANKED) || streams[0] || null;
        let moments = [];
        if (current) {
            moments = (await store.momentsFor(current.id)).map((m) => ({ ...m, clock: clockTime(m.offsetS), ...links(current, m) }));
        }
        return { ready: true, settings, streams, current, moments };
    }

    async function createClip(profile, momentId) {
        const m = await store.momentById(profile.id, momentId);
        if (!m) throw Object.assign(new Error('That moment is gone. Reload the page.'), { status: 404 });
        if (m.clipId) return { clipId: m.clipId, clipUrl: m.clipUrl, clipEditUrl: m.clipEditUrl, existing: true };
        const s = await store.streamById(m.streamRef);
        if (!s || s.profileId !== Number(profile.id)) throw Object.assign(new Error('That moment is gone. Reload the page.'), { status: 404 });
        if (s.platform !== 'twitch') throw Object.assign(new Error('Kick has no clip API. Use the timestamp link instead.'), { status: 400 });
        if (!s.vodId || !s.vodCreatedAt || !twitch) throw Object.assign(new Error('Twitch has no VOD for this stream (VODs may be off), so it cannot be clipped afterwards.'), { status: 400 });
        const vodOffset = Math.max(0, Math.round((m.at - s.vodCreatedAt) / 1000));
        const end = Math.min(s.vodDurationS || Infinity, vodOffset + CLIP_SECONDS / 2);
        try {
            const c = await twitch.clipFromVod(profile.id, { vodId: s.vodId, vodOffsetS: Math.max(CLIP_SECONDS, end), durationS: CLIP_SECONDS, title: `Highlight at ${clockTime(m.offsetS)}` });
            await store.setClip(profile.id, m.id, { clipId: c.id, clipUrl: c.url, clipEditUrl: c.editUrl });
            return { clipId: c.id, clipUrl: c.url, clipEditUrl: c.editUrl, existing: false };
        } catch (err) {
            const status = err?.status === 401 || err?.status === 403 ? 403 : err?.status === 404 ? 404 : err?.status && err.status < 500 ? 400 : 502;
            const msg = err?.code === 'missing_scope' || /scope/i.test(String(err?.message))
                ? 'Re-approve Twitch on Connections to let CertiFried make clips from past streams (channel:manage:clips).'
                : String(err?.message || 'Twitch did not make the clip.').slice(0, 200);
            throw Object.assign(new Error(msg), { status });
        }
    }

    return { settingsFor, setEnabled, onEvent, flush, tick, rankStream, applyAudio, page, createClip, _buckets: buckets };
}

export default { createHighlightService, PLATFORMS, RANK_DELAY_MS };
