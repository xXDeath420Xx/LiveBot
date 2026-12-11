/*
 * Stream bot Wave D: clips and media overlays (2026-11-23, competitor-gap-analysis.md wave D, wave-d-report.md). Module map:
 *
 *   clips.js       shoutout clip choice, rotation order, the clip source (core/twitch-clips.js, the one clip fetcher)
 *   detectors.js   emote flood (auto-clip), emote combos (emote rain), the word vote, goal tiers (pure)
 *   sources.js     Open-Meteo weather, Steam achievements and store info, GIPHY search (free; keys stay on the server)
 *   settings.js    the `media` profile settings (shoutout clips, auto-clip, pasted clips, !gif, word vote, !gameinfo)
 *   plugin.js      the overlay service plugin for clips, vods, emoterain, gif, weather, steam, topwords, socials
 *   steps.js       media.clip, media.emote_burst, media.gif, media.words, overlay.widget_call; triggers clip.auto, words.end, goal.tier
 *
 *   attachMedia(box, o) → service (box.media), called once from core/stream-bot/index.js build(), after Wave C.
 *     Wraps feed.publish: chat (!gif, the word vote and its command, !gameinfo, emote floods that make a clip, clips of this
 *     channel pasted in chat), stream offline (ends the word vote). Hooks the overlay service's goal changes (goal tiers run
 *     their automations). shoutout() is called by the channel bot's !so (services/certifried-bot/commands/shoutout.js).
 * Nothing here charges anyone, stores viewer data or earns points. Clips are created only when the streamer switched
 * automatic clips on, only while live, at most once per cooldown (3 minutes at least).
 */
import { createClipSource, pickShoutoutClip } from './clips.js';
import { createFloodDetector, createWordVote, crossedTiers } from './detectors.js';
import { createWeather, createSteam, createGifSearch } from './sources.js';
import { mediaOf, cleanMedia, allowedFor } from './settings.js';
import { createMediaOverlays } from './plugin.js';
import { mediaSteps, MEDIA_EVENT_TYPES } from './steps.js';
import { fetchClips, fetchVideos, videoView, clipSlug } from '../../twitch-clips.js';

const current = { service: null };
const PASTE_GAP_MS = 30_000;
const CLIP_READY_TRIES = 8;

/** box: the stream bot. o: { fetchImpl, appToken, lookupUser, catalog, now, rand, wait } for tests. */
export async function attachMedia(box, o = {}) {
    const { store, feed, logger, pool } = box;
    const [actionsMod, eventsMod] = await Promise.all([import('../actions.js'), import('../events.js')]);
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotMedia] ${msg}`, meta); } catch { /* ignore */ } };
    const now = o.now || (() => Date.now());
    const rand = o.rand || Math.random;
    const wait = o.wait || ((ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }));
    const fetchImpl = o.fetchImpl || ((...a) => fetch(...a));

    const appToken = o.appToken || (async () => (await import('../../../utils/platforms/twitch.js')).getAccessToken());
    const lookupUser = o.lookupUser || (async (login) => (await import('../../../utils/platforms/twitch-api.js')).getTwitchUser(login));
    const catalog = o.catalog !== undefined ? o.catalog : (pool ? async (bid, since, limit) => {
        const [rows] = await pool.query(`SELECT clip_id, broadcaster_id, creator_name, title, game_id, view_count, duration_seconds, thumbnail_url, url, created_at_twitch
            FROM twitch_clips_catalog WHERE broadcaster_id = ?${since ? ' AND created_at_twitch >= ?' : ''} ORDER BY view_count DESC LIMIT ${Math.min(500, Math.max(1, Number(limit) || 100))}`,
        since ? [String(bid), since] : [String(bid)]);
        return rows;
    } : null);
    const clipSource = createClipSource({ fetchClips: (a) => fetchClips({ fetchImpl, ...a }), appToken, lookupUser, catalog, now, logger });
    const videos = async (userId, { type = 'highlight', count = 20 } = {}) => {
        const r = await fetchVideos({ fetchImpl, token: await appToken(), userId, type, first: Math.min(100, count) });
        return r.videos.map(videoView).filter(Boolean);
    };
    let giphyKey = () => process.env.GIPHY_API_KEY || '';
    try { const { makeKeyReader } = await import('../../../dashboard/routes/card-giphy.js'); giphyKey = makeKeyReader(); } catch { /* the environment's key */ }
    const weather = o.weather || createWeather({ fetchImpl, now });
    const steam = o.steam || createSteam({ fetchImpl, now });
    const gifs = o.gifs || createGifSearch({ fetchImpl, getKey: giphyKey, rand, now });
    const words = createWordVote({ now });
    const flood = createFloodDetector({ now });

    // ── profiles and channels, cached briefly ──
    const profiles = new Map();
    async function profileOf(pid) {
        const hit = profiles.get(Number(pid));
        if (hit && now() - hit.at < 20_000) return hit.p;
        const p = await store.getProfile(Number(pid)).catch(() => null);
        if (profiles.size > 5000) profiles.clear();
        profiles.set(Number(pid), { at: now(), p });
        return p;
    }
    const forget = (pid) => profiles.delete(Number(pid));
    const twitchIds = new Map();
    async function twitchIdOf(pid) {
        const hit = twitchIds.get(Number(pid));
        if (hit && now() - hit.at < 5 * 60_000) return hit.id;
        let id = null;
        try { id = (await store.listChannels(Number(pid))).find((c) => c.platform === 'twitch')?.platform_user_id ?? null; } catch { id = null; }
        twitchIds.set(Number(pid), { at: now(), id: id == null ? null : String(id) });
        return id == null ? null : String(id);
    }
    async function reply(profile, platform, channelId, text) {
        if (!['twitch', 'kick'].includes(platform)) return;   // YouTube chat lines cost quota: Wave D never answers there
        try {
            const chans = await box.io.channelsFor(profile.id);
            const c = chans.find((x) => x.platform === platform && String(x.platform_user_id) === String(channelId)) || chans.find((x) => x.platform === platform);
            if (c) await box.io.sendChat({ profileId: profile.id, platform: c.platform, channelId: c.platform_user_id, login: c.login, text: String(text).slice(0, 400) });
        } catch { /* a reply is best effort */ }
    }
    const raise = (pid, ev) => { try { box.ingest.internal(pid, { ...ev, internal: true, occurredAt: new Date(now()), dedupeKey: null, raw: null }); } catch { /* best effort */ } };
    const isMod = (user) => (user?.roles || []).some((r) => r === 'broadcaster' || r === 'moderator');

    // ── the overlays ──
    const overlays = createMediaOverlays({ clipSource, videos, weather, steam, words, emotes: box.overlays?.emotes || null, twitchIdOf, now, rand, logger });
    const ovc = box.overlays?.service || null;
    if (ovc?.use) ovc.use(overlays.plugin);
    else log('warn', 'the overlay service has no plugin hook: the Wave D overlays are off');

    // ── clips ──
    const lastPlayed = new Map();   // `${pid}:${login}` -> [clip ids] played lately (a second !so picks another)
    async function playChannel(profile, login, { pick = null, line = null, overlayId = null, reason = 'shoutout' } = {}) {
        const s = mediaOf(profile).shoutout;
        const { user, clips } = await clipSource.forLogin(login, { days: s.days });
        if (!user) return { ok: false, skipped: true, error: `there is no Twitch channel called ${String(login).slice(0, 25)}` };
        const k = `${profile.id}:${user.login}`;
        const clip = pickShoutoutClip(clips, { pick: pick || s.pick, maxSec: s.maxSec, featuredFirst: s.featuredFirst, avoid: lastPlayed.get(k) || [], rand });
        if (!clip) return { ok: false, skipped: true, error: `${user.name} has no clips yet` };
        lastPlayed.set(k, [...(lastPlayed.get(k) || []), clip.id].slice(-5));
        if (lastPlayed.size > 5000) lastPlayed.delete(lastPlayed.keys().next().value);
        const shown = line ?? null;
        const n = overlays.playClip(profile.id, clip, { reason, line: shown, overlayId });
        return n ? { ok: true, clip, detail: `playing "${clip.title.slice(0, 60)}" by ${user.name} on ${n} clip player(s)` }
            : { ok: false, skipped: true, clip, error: 'no Clip player overlay is open (with shoutouts on)' };
    }
    async function playLink(profile, link, { line = null, overlayId = null, reason = 'manual' } = {}) {
        const m = clipSlug(link) || (/^[A-Za-z0-9_-]{6,128}$/.test(String(link || '').trim()) ? { slug: String(link).trim() } : null);
        if (!m) return { ok: false, error: 'that is not a Twitch clip link' };
        const [clip] = await clipSource.byIds([m.slug]).catch(() => []);
        if (!clip) return { ok: false, error: 'Twitch does not know that clip' };
        const n = overlays.playClip(profile.id, clip, { reason, line, overlayId });
        return n ? { ok: true, clip, detail: `playing "${clip.title.slice(0, 60)}" on ${n} clip player(s)` } : { ok: false, clip, error: 'no Clip player overlay is open' };
    }
    /** The channel bot's !so (Twitch): a clip of the channel shouted out, on Clip players with shoutouts on. */
    async function shoutout({ platform, channelId, login }) {
        if (platform !== 'twitch') return { ok: false, skipped: true };
        const [p] = await store.profilesForChannel('twitch', String(channelId)).catch(() => []);
        const profile = p ? await profileOf(p.profileId) : null;
        if (!profile?.enabled || !mediaOf(profile).shoutout.enabled) return { ok: false, skipped: true };
        const open = ovc?.status ? Object.keys(ovc.status(profile.id)).length : 1;
        if (!open) return { ok: false, skipped: true };
        return playChannel(profile, login, { reason: 'shoutout' });
    }

    // ── automatic clips (#51) ──
    const autoState = new Map();   // pid -> { last: { at, clip }, recent: [clip], error }
    async function autoClip(profile, hit) {
        const s = mediaOf(profile).autoClip;
        const st = autoState.get(profile.id) || { recent: [], error: null };
        autoState.set(profile.id, st);
        const info = await box.io.streamInfo?.(profile.id, { platform: 'twitch' }).catch(() => null);
        if (info && !info.live) return { ok: false, error: 'offline' };
        let made;
        try { made = await box.helix.createClip(profile.id); } catch (err) {
            st.error = err?.code === 'missing_scope' ? 'Reconnect Twitch to enable automatic clips.' : String(err?.message || 'Twitch did not make the clip').slice(0, 200);
            log('info', 'automatic clip not made', { profileId: profile.id, error: st.error });
            return { ok: false, error: st.error };
        }
        st.error = null;
        const url = made.url;
        const entry = { id: made.id, url, at: new Date(now()).toISOString(), count: hit.count, people: hit.people, title: '' };
        st.recent = [entry, ...st.recent].slice(0, 20);
        raise(profile.id, { platform: 'twitch', type: 'clip.auto', channelId: await twitchIdOf(profile.id), user: null, amount: hit.count, currency: 'messages', message: url,
            metadata: { clipId: made.id, url, count: hit.count, people: hit.people } });
        if (s.announce) {
            const text = s.message.replace(/\{clip\.url\}/g, url).replace(/\{clip\.id\}/g, made.id).replace(/\{count\}/g, String(hit.count));
            await reply(profile, 'twitch', await twitchIdOf(profile.id), text);
        }
        if (s.replay) {
            // Twitch needs a few seconds to finish a new clip: ask until it is listed (about 40 s at most), then replay it.
            (async () => {
                for (let i = 0; i < CLIP_READY_TRIES; i++) {
                    await wait(5000);
                    const [c] = await clipSource.byIds([made.id]).catch(() => []);
                    if (c) { entry.title = c.title; overlays.playClip(profile.id, c, { reason: 'replay', line: 'Just now' }); return; }
                }
            })().catch(() => {});
        }
        return { ok: true, clip: entry };
    }

    // ── chat ──
    const gifTimes = new Map();     // `${pid}` -> last any, `${pid}:${login}` -> last by viewer
    const pasteAt = new Map();
    const parseCommand = (text, name) => {
        const m = String(text || '').trim().match(/^!([A-Za-z0-9_]{1,20})(?:\s+([\s\S]*))?$/);
        return m && m[1].toLowerCase() === name ? String(m[2] || '').trim() : null;
    };
    async function gif(profile, { words: q, name = '', platform = 'bot', login = null }) {
        const s = mediaOf(profile).gif;
        const clean = String(q || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
        if (!clean) return { ok: false, error: 'nothing to search for' };
        const lower = clean.toLowerCase();
        if (s.blocked.some((w) => lower.split(' ').includes(w) || lower.includes(w))) return { ok: false, error: 'that search is not allowed here' };
        try {
            const { maskProfanity } = await import('../community/speech.js');
            if (maskProfanity(clean) !== clean) return { ok: false, error: 'that search is not allowed here' };
        } catch { /* the word filter is optional */ }
        const g = await gifs.find(clean);
        if (!g || g.error) return { ok: false, error: g?.error === 'none' ? `no GIF found for "${clean}"` : (g?.error || 'no GIF found') };
        const n = overlays.showGif(profile.id, { id: g.id, src: `img/giphy/${g.id}/${g.file}`, title: g.title, name: String(name || '').slice(0, 40), words: clean, platform, login });
        return n ? { ok: true, detail: `GIF for "${clean}" on ${n} overlay page(s)` } : { ok: false, error: 'no GIFs overlay is open' };
    }
    async function onChat(profile, pub) {
        const text = String(pub.message || '');
        const s = mediaOf(profile);
        const login = String(pub.user?.login || '').toLowerCase();
        // !gif
        const gq = s.gif.enabled ? parseCommand(text, s.gif.command) : null;
        if (gq !== null) {
            if (!s.gif.platforms.includes(pub.platform) || !allowedFor(s.gif.who, pub.user?.roles)) return;
            const t = now();
            const mine = `${profile.id}:${login}`;
            if (!isMod(pub.user) && (t - (gifTimes.get(`${profile.id}`) || 0) < s.gif.cooldownSec * 1000 || t - (gifTimes.get(mine) || 0) < s.gif.userCooldownSec * 1000)) return;
            gifTimes.set(`${profile.id}`, t); gifTimes.set(mine, t);
            if (gifTimes.size > 20000) gifTimes.clear();
            const r = await gif(profile, { words: gq, name: pub.user?.name, platform: pub.platform, login });
            if (!r.ok && /not allowed/.test(r.error)) await reply(profile, pub.platform, pub.channelId, `@${pub.user?.name || 'viewer'} ${r.error}.`);
            return;
        }
        // !gameinfo
        const gi = s.gameInfo.enabled ? parseCommand(text, s.gameInfo.command) : null;
        if (gi !== null && ['twitch', 'kick'].includes(pub.platform)) {
            const t = now();
            if (t - (gifTimes.get(`gi:${profile.id}`) || 0) < 15_000) return;
            gifTimes.set(`gi:${profile.id}`, t);
            const info = await box.io.streamInfo?.(profile.id, pub).catch(() => null);
            const cat = gi || info?.category || '';
            if (!cat) { await reply(profile, pub.platform, pub.channelId, 'No category is set right now.'); return; }
            const st = await steam.storeInfo(cat).catch(() => null);
            await reply(profile, pub.platform, pub.channelId, st ? `${st.name}: ${st.short ? `${st.short.slice(0, 250)} ` : ''}${st.url}` : `${cat} is not on Steam (or Steam did not answer).`);
            return;
        }
        // the word vote: !words start|stop|clear from mods, and every other line while it is open
        const wc = parseCommand(text, s.topWords.command);
        if (wc !== null) {
            if (!isMod(pub.user)) return;
            const [what, secs] = wc.split(/\s+/);
            const act = ['start', 'stop', 'clear'].includes(String(what).toLowerCase()) ? String(what).toLowerCase() : null;
            if (!act) return;
            const r = await wordVote(profile, act, { seconds: Number(secs) || s.topWords.autoEndSec, by: pub.user?.name || 'a moderator', platform: pub.platform, channelId: pub.channelId });
            if (act !== 'stop' && r.ok) await reply(profile, pub.platform, pub.channelId, r.detail);
            return;
        }
        if (words.isOpen(profile.id) && !text.startsWith('!') && words.add(profile.id, { login: pub.user?.login ? `${pub.platform}:${login}` : null, text })) pushSoon(profile.id);
        // automatic clips (Twitch only)
        if (pub.platform === 'twitch' && s.autoClip.enabled) {
            const hit = flood.check(String(profile.id), s.autoClip, { text, login });
            if (hit.fire) autoClip(profile, hit).catch((err) => log('warn', 'automatic clip failed', { error: err?.message }));
        }
        // a clip of this channel pasted in chat → replay it
        if (s.pasted !== 'off' && pub.platform === 'twitch') {
            const m = clipSlug(text);
            if (!m) return;
            const roles = pub.user?.roles || [];
            if (s.pasted === 'mods' && !roles.some((r) => ['broadcaster', 'moderator', 'vip'].includes(r))) return;
            if (now() - (pasteAt.get(profile.id) || 0) < PASTE_GAP_MS) return;
            pasteAt.set(profile.id, now());
            const [clip] = await clipSource.byIds([m.slug]).catch(() => []);
            const own = await twitchIdOf(profile.id);
            if (clip && own && clip.broadcasterId === own) overlays.playClip(profile.id, clip, { reason: 'replay', line: pub.user?.name ? `Shared by ${pub.user.name}` : '' });
        }
    }
    // The ranking is pushed at most once a second, however fast chat votes.
    const pushTimers = new Map();
    function pushSoon(pid) {
        if (pushTimers.has(pid)) return;
        const t = setTimeout(() => { pushTimers.delete(pid); overlays.pushWords(pid); }, 1000);
        t.unref?.();
        pushTimers.set(pid, t);
    }
    async function wordVote(profile, what, { seconds = 0, by = 'you', platform = null, channelId = null } = {}) {
        const s = mediaOf(profile).topWords;
        if (what === 'start') {
            words.start(profile.id, { seconds: Math.min(3600, Math.max(0, Number(seconds) || 0)), cfg: s });
            overlays.pushWords(profile.id);
            return { ok: true, detail: `Word vote open${seconds > 0 ? ` for ${Math.round(seconds)} seconds` : ''}: type ${s.mode === 'numbers' ? 'a number' : 'a word'} in chat.` };
        }
        if (what === 'clear') { words.clear(profile.id); overlays.pushWords(profile.id); return { ok: true, detail: 'Word vote cleared.' }; }
        const r = words.stop(profile.id);
        if (!r) return { ok: false, error: 'No word vote is open.' };
        overlays.pushWords(profile.id);
        const topWord = r.top[0];
        raise(profile.id, { platform: 'bot', type: 'words.end', channelId: null, user: null, amount: words.view(profile.id).voters, currency: 'voters', message: topWord ? topWord.word : '',
            metadata: { words: r.top, voters: words.view(profile.id).voters, by: String(by).slice(0, 40) } });
        const line = r.top.length ? `Top words: ${r.top.slice(0, 3).map((x) => `${x.word} (${x.count})`).join(', ')}` : 'The word vote ended with no votes.';
        if (platform) await reply(profile, platform, channelId, line);
        return { ok: true, detail: line, top: r.top };
    }

    // ── the live feed ──
    async function onPublish(profileId, pub) {
        if (!pub || pub.test) return;
        if (pub.type === 'chat' && pub.metadata?.echo === true) return;   // sent by CertiFried (ingest.js): never a !gif or a vote
        if (pub.type === 'chat' && pub.message && ['twitch', 'kick', 'youtube'].includes(pub.platform)) {
            const profile = await profileOf(profileId);
            if (profile?.enabled) await onChat(profile, pub);
        } else if (pub.type === 'stream.offline' && words.isOpen(Number(profileId))) {
            const profile = await profileOf(profileId);
            if (profile) await wordVote(profile, 'stop', { by: 'the stream ending' });
        }
    }
    const publish = feed.publish.bind(feed);
    feed.publish = (profileId, ev) => {
        publish(profileId, ev);
        onPublish(profileId, ev).catch((err) => log('debug', 'publish hook failed', { error: err?.message }));
    };

    // ── goal tiers (#59): the overlay service tells every plugin when a goal moved ──
    overlays.plugin.onGoal = (pid, g, before) => {
        const crossed = crossedTiers(g?.config?.tiers, before, g?.current);
        if (!crossed.length) return;
        (async () => {
            const profile = await profileOf(pid);
            if (!profile?.enabled) return;
            for (const t of crossed) {
                const ev = { platform: 'bot', type: 'goal.tier', channelId: null, user: null, amount: t.at, currency: null, message: t.label || `${t.at}`,
                    metadata: { goalId: g.id, goal: String(g.config?.title || '').slice(0, 80), at: t.at, current: g.current, target: g.config?.target } };
                raise(pid, ev);
                if (!t.automationId) continue;
                const automation = await store.getAutomation(pid, t.automationId).catch(() => null);
                if (!automation) { log('info', 'goal tier automation is gone', { profileId: pid, automationId: t.automationId }); continue; }
                await box.engine.runAutomation(profile, automation, { ...ev, occurredAt: new Date(now()), dedupeKey: null, raw: null }, { source: 'goal', manual: true, vars: { 'args.tier': t.label || String(t.at) } })
                    .catch((err) => log('warn', 'goal tier automation failed', { error: err?.message }));
            }
        })().catch(() => {});
    };

    // ── the widget API (#59): run a function in a custom widget ──
    function widgetCall(pid, overlayId, name, value) {
        if (box.wave4?.wave4b?.moderation?.blockedNow?.(Number(overlayId))) return { ok: false, error: 'that widget is switched off' };
        const n = overlays.sendTo(pid, overlayId, 'widget', { cf: 1, kind: 'call', call: { name: String(name).slice(0, 40), value: String(value ?? '').slice(0, 500) } });
        return n ? { ok: true, detail: `${name}() called on ${n} page(s)` } : { ok: false, error: 'that custom widget is not open in OBS' };
    }

    // ── registration ──
    for (const def of mediaSteps({ media: () => current.service })) actionsMod.registerActionType(def);
    for (const def of MEDIA_EVENT_TYPES) eventsMod.registerEventType(def);
    for (const t of ['clip.auto', 'words.end', 'goal.tier']) box.ingest.allowInternal?.(t, { store: t !== 'words.end' });
    eventsMod.registerDescriber?.((ev) => {
        if (ev.type === 'clip.auto') return `Automatic clip: ${ev.message || ''}`;
        if (ev.type === 'words.end') return `Word vote ended${ev.message ? `: ${ev.message}` : ''}`;
        if (ev.type === 'goal.tier') return `${ev.metadata?.goal || 'Goal'} reached ${ev.message || ev.amount}`;
        return null;
    });

    let ticker = null;
    const service = {
        overlays, clipSource, weather, steam, gifs, wordVotes: words, profileOf, forget,
        settings: (profile) => mediaOf(profile),
        async saveSettings(profile, input) {
            const v = cleanMedia(input, profile.settings?.media || {});
            if (!v.ok) return v;
            await store.setSettingsKey(profile.id, 'media', v.value);
            forget(profile.id);
            return v;
        },
        playChannel, playLink, shoutout, gif, widgetCall, twitchIdOf,
        words: (profile, what, opts) => wordVote(profile, what, opts),
        wordView: (pid) => words.view(Number(pid)),
        autoClips: (pid) => { const st = autoState.get(Number(pid)); return { recent: st?.recent || [], error: st?.error || null }; },
        /** The clip browser: this channel's clips from Twitch (dates, featured, paging). */
        async browse(profile, q = {}) {
            const tid = await twitchIdOf(profile.id);
            if (!tid) return { ok: false, error: 'no_twitch', message: 'Link your Twitch channel on Connections first.' };
            const r = await clipSource.forChannel(tid, { first: Math.min(50, Math.max(5, Number(q.first) || 20)), after: q.after || null, featured: q.featured === true ? true : null, from: q.from || null, to: q.to || null });
            let clips = r.clips;
            if (q.sort === 'newest') clips = [...clips].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
            return { ok: true, clips, cursor: r.cursor };
        },
        start() {
            if (ticker) return;
            ticker = setInterval(() => {
                for (const pid of words.due()) profileOf(pid).then((p) => p && wordVote(p, 'stop', { by: 'its timer' })).catch(() => {});
            }, 5000);
            ticker.unref?.();
        },
        stop() { if (ticker) clearInterval(ticker); ticker = null; },
    };
    current.service = service;
    return service;
}

export default { attachMedia };
