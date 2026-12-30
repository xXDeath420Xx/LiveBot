/*
 * Stream bot music: the player. The engine owns the queue and decides what plays; the OBS browser source
 * (/stream/bot/overlay/music/<key>) only plays what it is told and reports back.
 *
 * VOD rule (owner, not optional): music must never reach the Twitch VOD. A song starts only when
 *   1. a music overlay is connected (the "CertiFried Music" browser source, audio controlled by OBS), and
 *   2. the profile's CertiFried Studio reports VOD protection on in its state (`music.vodSafe`, read with
 *      studioMusicStatus() from core/stream-bot/studio.js: the source is on every audio track except the Twitch VOD
 *      track), and
 *   3. right before each song, Studio answers the `music.prepare` action with { vodSafe: true } (it checks OBS again).
 * Otherwise nothing starts and the queue is held with the reason; losing 1 or 2 while a song plays pauses it at once.
 * There is no other output: the music is never played on the streamer's speakers or Desktop Audio by CertiFried.
 *
 *   createPlayer({ mstore, resolver, signer, emit, now, logger, settingsOf, profileOf, gateOf, prepare, limits })
 *     prepare(profileId) -> { ok, vodTrack?, reason? }   the music.prepare round trip to Studio
 *     direct, directFor(profileId) -> { discordUserId } | null   Spotify-direct (spotify-direct.js): a Spotify song plays
 *                                  from the streamer's own go-librespot session when they turned it on; otherwise, or when
 *                                  the session is busy, from the YouTube Music match. A live song's pause, resume and seek
 *                                  go to go-librespot too.
 *     .attachOverlay(profileId, keyHash, client)   client = { send(event, data), close() } (an SSE response); → detach()
 *     .closeOverlays(profileId)                    the overlay has a new address: the pages open with the old one stop and close
 *     .report(profileId, report)                   from the overlay: { playId, event: ready|started|progress|paused|ended|error, positionMs, durationMs, error }
 *     .gateChanged(profileId)                      Studio's status or an overlay changed: start, hold or pause
 *     .start(profileId) / .stop(profileId)         the dashboard's Play and Stop; a queued request starts it too
 *     .skip(profileId, reason) / .back / .pause / .resume / .restart / .setVolume(profileId, v) / .playPlaylist(profileId, id)
 *     .nowPlaying(profileId)  → { item, requestId, requester, startedAt, positionMs, paused, playlist } | null
 *       (a pause from the streamer — .pause — holds through player reconnects and VOD protection returning; only
 *        .resume, a skip or the page itself starting playback ends it)
 *     .history(profileId)     → items that played, newest first
 *     .listAt(profileId, listId, pos) / .playingFromList(profileId) → { listId, item } | null   shuffle turned off mid-list:
 *                                  in-order play carries on after the song playing, not from the top
 *     .status(profileId)      → { running, overlays, gate, current, held }
 *     .upstreamFor(profileId, playId) → the audio address behind a signed link (current or just-finished play only)
 *     .votes(profileId)       → the vote-skip set for the current play
 *     .continueSpotify(profileId) → { result: 'not_linked'|'nothing'|<advance result>, label }   !spotifyContinue: jump to
 *                                  the Spotify continuation now, ahead of an active playlist (requests still go first)
 *     .spotifyChanged(profileId)  Spotify was linked or unlinked: forget the cached continuation
 *     .queueCleared(profileId, trackKeys) → { dropped }   the queue was cleared: the Spotify continuation list and the radio
 *                                  songs waiting go too, with any prefetched audio of them (the song playing keeps playing).
 *                                  That Spotify list is not started again until something new is played on Spotify (or
 *                                  !spotifyContinue); the radio still finds new songs when everything has run out.
 *
 * A playlist plays shuffled, or with the setting inOrder first to last and round again; s.listPos remembers where each
 * list got to ({ position, id } of the last song taken from it), so playing a list again carries on there (kept over a restart).
 *
 * What plays next (pickNext): the oldest queued request → the active playlist → the fallback playlist → "pick up where I
 * left off on Spotify" (continuation, continue.js; setting spotifyContinue, the streamer linked Spotify) → the radio
 * (radio.js; setting radio: songs similar to the last ones played, from Deezer) → nothing (idle). The continuation list is read from
 * Spotify once and kept in the player state (s.spotify); the radio fetches a few songs at a time (s.radioBuf). Both are
 * autoplay (added_by 'autoplay', no requester) and skip banned songs, and explicit ones when the streamer does not allow
 * them. When a source has nothing, it waits before asking again (spotifyRecheckMs; radio 2, 4 … 30 minutes), so an idle
 * player does not ask Studio, Spotify, Deezer or Last.fm every few seconds.
 *
 * `emit(profileId, item, meta)` is the "song changed" hook (event log + automations + template variables).
 * Tested in tests/stream-bot-music.test.js (fake resolver and overlay client) and tests/stream-bot-music-autoplay.test.js.
 */
import { trackKeyOf, primaryArtist } from './text.js';
import { nameKey } from './radio.js';

export const PLAYER_LIMITS = Object.freeze({
    attempts: 3, history: 25, linkTtlMs: 3 * 60 * 60 * 1000, retryOnError: 1, reportsPer10s: 40,
    spotifyRecheckMs: 10 * 60_000, spotifyMaxAgeMs: 12 * 60 * 60_000, radioAvoid: 50, radioBatch: 3, radioBackoffMs: 2 * 60_000, radioBackoffMaxMs: 30 * 60_000,
    // 2026-12-02 restart: songs of the Spotify list kept in a snapshot
    snapshotSongs: 100,
});

export function createPlayer({
    mstore, resolver, signer, emit = () => {}, now = () => Date.now(), logger = null,
    settingsOf, profileOf, gateOf, prepare = async () => ({ ok: true }), direct = null, directFor = async () => null, limits = {},
    continuation = null, radio = null,
} = {}) {
    const L = { ...PLAYER_LIMITS, ...limits };
    const states = new Map();
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamMusic] ${msg}`, meta); } catch { /* ignore */ } };
    const st = (profileId) => {
        let s = states.get(profileId);
        if (!s) {
            s = { overlays: new Map(), running: false, current: null, previousPlay: null, history: [], votes: new Set(), activePlaylistId: null, chain: Promise.resolve(), held: null, seq: 0, directNote: null,
                preferSpotify: false, spotify: null, spotifyDoneAnchor: null, spotifyWaitUntil: 0, radioBuf: [], radioWaitUntil: 0, radioFails: 0,
                resumeChoice: null };
            states.set(profileId, s);
        }
        return s;
    };
    /** One change at a time per profile (skips, reports and gate changes can arrive together). */
    const serial = (profileId, fn) => {
        const s = st(profileId);
        const run = s.chain.then(fn, fn);
        s.chain = run.catch((err) => log('warn', 'player step failed', { profileId, error: err?.message }));
        return run;
    };
    const broadcast = (s, event, data) => { for (const c of s.overlays.values()) { try { c.send(event, data); } catch { /* the close handler removes it */ } } };
    const position = (cur) => {
        if (!cur) return 0;
        const base = cur.positionMs || 0;
        if (cur.paused || !cur.reportedAt) return base;
        return Math.max(0, base + (now() - cur.reportedAt));
    };
    const listened = (cur) => Math.round(position(cur) / 1000);

    /** The last page went away: the song waits where it is. */
    function holdWithoutPage(profileId, s) {
        if (!s.overlays.size && s.current) serial(profileId, async () => { if (s.current && !s.overlays.size) { s.current.positionMs = position(s.current); s.current.paused = true; s.current.reportedAt = now(); liveDo(s.current, 'pause'); } });
    }
    async function gate(profileId) {
        const s = st(profileId);
        const g = await Promise.resolve(gateOf(profileId)).catch(() => ({ vodSafe: false, reason: 'studio_unknown' }));
        const overlay = s.overlays.size > 0;
        const ok = overlay && g?.vodSafe === true;
        return { ok, overlay, vodSafe: g?.vodSafe === true, vodTrack: g?.vodTrack ?? null, reason: ok ? null : (!overlay ? 'no_overlay' : (g?.reason || 'vod_off')) };
    }

    function linkFor(profileId, keyHash, key, playId) {
        const { exp, sig } = signer.sign({ profileId, keyHash, playId, ttlMs: L.linkTtlMs });
        return { exp, sig };
    }

    /** What the overlay needs to play the current song (one link per overlay key). */
    function playFrame(profileId, s, cur, startMs, overlayKeyHash) {
        const settings = cur.settings || {};
        const sig = linkFor(profileId, overlayKeyHash, null, cur.playId);
        return {
            playId: cur.playId, exp: sig.exp, sig: sig.sig, startMs: Math.max(0, Math.round(startMs || 0)),
            volume: settings.volume ?? 70, card: settings.card !== false,
            title: cur.item.title, artist: cur.item.artist || '', thumbnail: cur.item.thumbnail || null, durationMs: cur.item.durationMs || null,
            requester: cur.requester || null, live: !!cur.live,
        };
    }
    /** go-librespot follows the player: pause, resume and seek a live Spotify song there too. */
    const liveDo = (cur, what, arg) => { if (cur?.live && !cur.live.ended) cur.live[what](arg); };
    const sendPlay = (profileId, s, cur, startMs) => {
        for (const [kh, c] of s.overlays) { try { c.send('play', playFrame(profileId, s, cur, startMs, kh)); } catch { /* removed on close */ } }
    };

    async function finishCurrent(profileId, s, outcome, { skipReason = null, error = null, requestStatus = null } = {}) {
        const cur = s.current;
        if (!cur) return;
        s.current = null;
        s.votes = new Set();
        s.previousPlay = { playId: cur.playId, upstream: cur.upstream, until: now() + 60_000 };
        if (cur.live) cur.live.close(outcome === 'ended' ? 'finished' : outcome);
        const secs = listened(cur);
        const final = outcome === 'ended' ? (cur.item.durationMs && secs < (cur.item.durationMs / 1000) * 0.9 && (cur.item.durationMs / 1000) - secs > 20 ? 'stopped' : 'completed') : outcome;
        await mstore.finishPlay(cur.logId, { outcome: final, listenedSec: secs, skipReason, error });
        if (cur.requestId) {
            await mstore.setRequestStatus(profileId, cur.requestId, requestStatus || (final === 'skipped' ? 'skipped' : final === 'failed' ? 'failed' : 'played'),
                { finished: true, ...(skipReason ? { reason: skipReason } : {}), ...(error ? { reason: String(error).slice(0, 160) } : {}) });
        }
        s.history.unshift({ ...cur.item, requester: cur.requester, requestId: cur.requestId, playlist: cur.playlist || null, at: now() });
        s.history = s.history.slice(0, L.history);
    }

    // ── autoplay: the Spotify continuation and the radio ──

    /** A song autoplay may play: not banned (song or artist), not explicit when the streamer does not allow explicit songs. */
    async function allowed(profileId, settings, item) {
        if (item.explicit === true && settings.allowExplicit === false) return false;
        const ban = await Promise.resolve(mstore.banFor(profileId, item.trackKey, primaryArtist(item.artist))).catch(() => null);
        return !ban;
    }
    const autoChoice = (it, label) => ({ request: null, requester: null, playlist: label, startMs: Number(it.startMs) > 0 ? Number(it.startMs) : 0,
        item: { source: it.source, title: it.title, artist: it.artist, url: it.url, trackKey: it.trackKey, durationMs: it.durationMs, explicit: it.explicit, thumbnail: it.thumbnail } });
    /** The profile's newest stream plays (music_play_log), newest first; [] when the log cannot be read. */
    const streamPlays = async (profileId) => (typeof mstore.recentPlays === 'function' ? await Promise.resolve(mstore.recentPlays(profileId, L.radioAvoid)).catch(() => []) : []) || [];

    /** Read Spotify into s.spotify. false when there is nothing (new) to pick up; it is asked again after spotifyRecheckMs. */
    async function loadSpotify(profileId, s, { force = false } = {}) {
        const plays = await streamPlays(profileId);
        const ownKeys = new Set([...plays.map((p) => trackKeyOf(p.url)), ...s.history.map((h) => h.trackKey)].filter((k) => k && k.startsWith('sp:')));
        let r;
        try { r = await continuation.load(profileId, { ownKeys }); } catch (err) {
            r = { items: [], reason: err?.code === 'rate_limited' ? 'Spotify asked us to slow down' : err?.code === 'not_linked' ? 'Spotify is not connected' : `Spotify could not be read (${err?.message || 'error'})` };
        }
        if (!r?.items?.length) {
            s.spotifyWaitUntil = now() + L.spotifyRecheckMs;
            log('info', `spotify continue: nothing to pick up (${r?.reason || 'no songs'})`, { profileId });
            return false;
        }
        if (!force && r.anchor && r.anchor === s.spotifyDoneAnchor) {
            // Nothing was played on Spotify since this list ran out: it is not played again.
            s.spotifyWaitUntil = now() + L.spotifyRecheckMs;
            return false;
        }
        s.spotify = { items: r.items, pos: 0, label: r.label || 'Spotify', anchor: r.anchor || null, at: now() };
        s.spotifyWaitUntil = 0;
        log('info', 'spotify continue: picking up where Spotify left off', { profileId, label: s.spotify.label, songs: r.items.length, from: r.source || null });
        return true;
    }

    async function nextFromSpotify(profileId, s, settings, skipKeys, { force = false } = {}) {
        if (!continuation || (!force && !settings.spotifyContinue)) return null;
        if (s.spotify && now() - s.spotify.at > L.spotifyMaxAgeMs) { s.spotify = null; s.spotifyDoneAnchor = null; }
        if (!s.spotify) {
            if (!force && s.spotifyWaitUntil > now()) return null;
            if (!(await Promise.resolve(continuation.linked(profileId)).catch(() => false))) return null;
            if (!(await loadSpotify(profileId, s, { force }))) return null;
        }
        const sp = s.spotify;
        while (sp.pos < sp.items.length) {
            const it = sp.items[sp.pos++];
            if (skipKeys.includes(it.trackKey) || !(await allowed(profileId, settings, it))) continue;
            return autoChoice(it, sp.label);
        }
        s.spotifyDoneAnchor = sp.anchor;
        s.spotify = null;
        s.preferSpotify = false;
        s.spotifyWaitUntil = now() + L.spotifyRecheckMs;
        log('info', 'spotify continue: reached the end of the list', { profileId, label: sp.label });
        return null;
    }

    async function nextFromRadio(profileId, s, settings, skipKeys) {
        if (!radio || !settings.radio || !radio.configured()) return null;
        for (let round = 0; round < 2; round++) {
            const played = new Set(s.history.slice(0, L.radioAvoid).map((h) => h.trackKey));
            while (s.radioBuf.length) {
                const it = s.radioBuf.shift();
                if (skipKeys.includes(it.trackKey) || played.has(it.trackKey) || !(await allowed(profileId, settings, it))) continue;
                return autoChoice(it, 'Radio');
            }
            if (round > 0 || s.radioWaitUntil > now()) return null;
            const plays = await streamPlays(profileId);
            // Seeds: songs that were really listened to (finished, or heard past a minute), newest first; else this session's.
            const good = plays.filter((p) => p.title && p.author && (p.outcome === 'completed' || p.outcome === 'playing' || Number(p.listened_sec) >= 60));
            const seeds = good.length ? good.map((p) => ({ title: p.title, artist: p.author })) : s.history.filter((h) => h.title && h.artist).map((h) => ({ title: h.title, artist: h.artist }));
            const avoidKeys = new Set([...plays.map((p) => trackKeyOf(p.url)), ...s.history.map((h) => h.trackKey), ...skipKeys].filter(Boolean));
            const avoidNames = new Set([...plays.map((p) => nameKey(p.title, p.author)), ...s.history.map((h) => nameKey(h.title, h.artist))]);
            const r = await Promise.resolve(radio.batch({ seeds, avoidKeys, avoidNames, accept: (it) => allowed(profileId, settings, it), want: L.radioBatch }))
                .catch((e) => ({ items: [], reason: e?.message || 'the radio failed' }));
            if (!r?.items?.length) {
                s.radioFails++;
                const wait = Math.min(L.radioBackoffMaxMs, L.radioBackoffMs * 2 ** (s.radioFails - 1));
                s.radioWaitUntil = now() + wait;
                log('warn', `radio: nothing to play (${r?.reason || 'no songs'}); the music goes idle, the radio tries again in ${Math.round(wait / 60_000)} min`, { profileId });
                return null;
            }
            s.radioFails = 0;
            s.radioBuf.push(...r.items);
        }
        return null;
    }

    /** Whether autoplay may have something, without asking Spotify, Deezer or Last.fm (checked before Studio's music.prepare). */
    async function autoAvailable(profileId, s, settings) {
        if (s.preferSpotify || (s.spotify && s.spotify.pos < s.spotify.items.length) || s.radioBuf.length) return true;
        if (continuation && settings.spotifyContinue && !(s.spotifyWaitUntil > now()) && await Promise.resolve(continuation.linked(profileId)).catch(() => false)) return true;
        return !!(radio && settings.radio && radio.configured() && !(s.radioWaitUntil > now()));
    }

    /**
     * The next thing to play: the oldest queued request; else (after !spotifyContinue) the Spotify continuation; else a
     * song from the active or fallback playlist; else the Spotify continuation; else the radio.
     */
    async function pickNext(profileId, s, settings, skipKeys) {
        if (s.resumeChoice) { const c = s.resumeChoice; s.resumeChoice = null; return c; }   // cut off by a restart: it goes first
        const req = await mstore.nextQueued(profileId);
        if (req) return { request: req, item: { source: req.source, title: req.title, artist: req.artist, url: req.url, trackKey: req.trackKey, durationMs: req.durationMs, explicit: req.explicit, thumbnail: req.thumbnail }, requester: req.viewerName || null };
        if (s.preferSpotify) {
            const c = await nextFromSpotify(profileId, s, settings, skipKeys, { force: true });
            if (c) return c;
            s.preferSpotify = false;
        }
        const listId = s.activePlaylistId || settings.fallbackPlaylistId;
        if (listId) {
            const list = await mstore.getPlaylist(profileId, listId);
            if (!list) { if (s.activePlaylistId === listId) s.activePlaylistId = null; } else {
                let it;
                if (settings.inOrder && mstore.nextInOrder) {
                    s.listPos ||= {};
                    it = await mstore.nextInOrder(profileId, listId, s.listPos[listId] || null);
                    if (it) s.listPos[listId] = { position: it.position, id: it.id };
                } else {
                    const recent = s.history.slice(0, 15).map((h) => h.trackKey).concat(skipKeys);
                    it = await mstore.randomItem(profileId, listId, recent);
                }
                if (it) return { request: null, item: { source: it.source, title: it.title, artist: it.artist, url: it.url, trackKey: it.trackKey, durationMs: it.durationMs, explicit: it.explicit, thumbnail: it.thumbnail }, requester: null, playlist: list.name };
            }
        }
        return (await nextFromSpotify(profileId, s, settings, skipKeys)) || (await nextFromRadio(profileId, s, settings, skipKeys));
    }
    /** Spotify-direct for a Spotify song when the streamer turned it on; null to use the music pipeline. */
    async function directAudio(profileId, s, item, startMs = 0) {
        if (!direct || !String(item.trackKey || '').startsWith('sp:')) return null;
        const who = await Promise.resolve(directFor(profileId)).catch(() => null);
        if (!who?.discordUserId) return null;
        const r = await direct.open({ profileId, discordUserId: who.discordUserId, item, startMs }).catch(() => ({ ok: false, reason: 'error' }));
        if (r.ok) { s.directNote = null; return { live: r.live, url: null, playback: 'spotify', account: r.live.account, matchedVia: null, matchedTitle: null }; }
        if (r.reason !== 'not_spotify') s.directNote = { reason: r.reason, title: item.title, at: now(), why: r.reason === 'suspended' ? direct.suspension(profileId)?.why || null : null };
        return null;
    }

    async function playItem(profileId, s, choice, settings, { startMs = 0 } = {}) {
        const audio = (choice.noDirect ? null : await directAudio(profileId, s, choice.item, startMs)) || await resolver.audioFor(choice.item);
        const profile = await profileOf(profileId);
        const logId = await mstore.insertPlay({
            context: 'stream', stream_profile_id: profileId, stream_request_id: choice.request?.id ?? null,
            guild_id: `sb:${profileId}`.slice(0, 20), guild_name: `Stream: ${profile?.displayName || profileId}`.slice(0, 100),
            requester_id: null, requester_name: null, added_by: choice.request ? 'user' : 'autoplay',
            request_source: choice.request ? (['spotify', 'youtube', 'soundcloud', 'search'].includes(choice.item.source) ? choice.item.source : 'other') : (choice.item.trackKey?.startsWith('sp:') ? 'spotify' : choice.item.source === 'youtube' ? 'youtube' : choice.item.source === 'soundcloud' ? 'soundcloud' : 'other'),
            playlist: choice.playlist ? String(choice.playlist).slice(0, 255) : null,
            title: String(choice.item.title || 'Unknown').slice(0, 500), author: choice.item.artist ? String(choice.item.artist).slice(0, 255) : null,
            url: choice.item.url ? String(choice.item.url).slice(0, 1000) : null,
            duration_sec: choice.item.durationMs ? Math.round(choice.item.durationMs / 1000) : null,
            explicit: choice.item.explicit == null ? null : (choice.item.explicit ? 1 : 0),
            playback: audio.playback ? String(audio.playback).slice(0, 48) : null, prefetched: 0, spotify_account: audio.account || null,
            matched_via: audio.matchedVia ? String(audio.matchedVia).slice(0, 16) : null, matched_title: audio.matchedTitle ? String(audio.matchedTitle).slice(0, 500) : null,
            requested_at: choice.request?.createdAt ? new Date(choice.request.createdAt) : null, started_at: new Date(now()), outcome: 'playing',
        });
        s.seq++;
        const playId = logId ? String(logId) : `t${now().toString(36)}${s.seq}`;
        s.current = { playId, logId, requestId: choice.request?.id ?? null, item: choice.item, requester: choice.requester, playlist: choice.playlist || null,
            upstream: audio.url, live: audio.live || null, settings, positionMs: startMs, reportedAt: null, paused: false, startedAt: now(), errors: 0,
            // a live Spotify song started part-way (go-librespot seeks): the OBS player counts from 0, so its reports are offset
            liveOffsetMs: audio.live ? (Number.isFinite(audio.live.fromMs) ? audio.live.fromMs : startMs) : 0 };
        if (choice.request) await mstore.setRequestStatus(profileId, choice.request.id, 'playing', { started: true, playLogId: logId });
        sendPlay(profileId, s, s.current, startMs);
        try { emit(profileId, s.current.item, { requester: s.current.requester, requestId: s.current.requestId, playlist: s.current.playlist }); } catch { /* hooks never stop the music */ }
        prefetchNext(profileId, s).catch(() => {});
    }

    async function prefetchNext(profileId, s) {
        const next = (await mstore.nextQueued(profileId)) || s?.spotify?.items?.[s.spotify.pos] || s?.radioBuf?.[0];
        if (!next) return;
        resolver.prefetch({ source: next.source, title: next.title, artist: next.artist, url: next.url, trackKey: next.trackKey, durationMs: next.durationMs, explicit: next.explicit });
    }

    /** Start the next song if the gate is open and something is waiting; otherwise hold or go idle. */
    async function advance(profileId) {
        const s = st(profileId);
        if (s.current) return 'playing';
        if (!s.running) return 'stopped';
        const g = await gate(profileId);
        if (!g.ok) { s.held = g.reason; broadcast(s, 'idle', { reason: g.reason }); return 'held'; }
        s.held = null;
        const settings = await settingsOf(profileId);
        if (!s.resumeChoice && !(await mstore.nextQueued(profileId)) && !(s.activePlaylistId || settings.fallbackPlaylistId) && !(await autoAvailable(profileId, s, settings))) { broadcast(s, 'idle', { reason: 'empty' }); return 'idle'; }
        const prep = await Promise.resolve(prepare(profileId)).catch((e) => ({ ok: false, reason: e?.message || 'Studio did not answer' }));
        if (!prep?.ok) { s.held = prep?.reason || 'vod_unsafe'; broadcast(s, 'idle', { reason: 'vod' }); return 'held'; }
        const failedKeys = [];
        for (let i = 0; i < L.attempts; i++) {
            const choice = await pickNext(profileId, s, settings, failedKeys);
            if (!choice) { broadcast(s, 'idle', { reason: 'empty' }); return 'idle'; }
            try {
                await playItem(profileId, s, choice, settings, { startMs: choice.startMs || 0 });
                return 'started';
            } catch (err) {
                log('warn', 'song could not be played', { profileId, title: choice.item.title, error: err?.message });
                failedKeys.push(choice.item.trackKey);
                await mstore.insertPlay({ context: 'stream', stream_profile_id: profileId, stream_request_id: choice.request?.id ?? null, guild_id: `sb:${profileId}`.slice(0, 20),
                    added_by: choice.request ? 'user' : 'autoplay', request_source: 'other', title: String(choice.item.title || 'Unknown').slice(0, 500),
                    author: choice.item.artist || null, url: choice.item.url || null, outcome: 'failed', ended_at: new Date(now()), error: String(err?.message || 'no audio').slice(0, 500) });
                if (choice.request) await mstore.setRequestStatus(profileId, choice.request.id, 'failed', { finished: true, reason: String(err?.message || 'no playable audio').slice(0, 160) });
            }
        }
        broadcast(s, 'idle', { reason: 'failed' });
        return 'failed';
    }

    const api = {
        attachOverlay(profileId, keyHash, client) {
            const s = st(profileId);
            const old = s.overlays.get(keyHash);
            if (old && old !== client) { try { old.close(); } catch { /* gone */ } }
            s.overlays.set(keyHash, client);
            serial(profileId, async () => {
                const settings = await settingsOf(profileId);
                if (s.overlays.get(keyHash) !== client) return;   // closed in the meantime
                client.send('hello', { card: settings.card !== false, volume: settings.volume });
                const g = await gate(profileId);
                // A pause from the streamer outlives the player reconnecting (an OBS source reload, a dropped SSE link):
                // the new page gets nothing to play now and the whole song when they resume (2026-11-24).
                if (s.current?.userPaused) { (s.current.cold ||= new Set()).add(keyHash); client.send('idle', { reason: 'paused' }); }
                else if (s.current && g.ok) { s.current.paused = false; s.current.reportedAt = now(); sendPlay(profileId, s, s.current, position(s.current)); liveDo(s.current, 'resume'); }
                else if (!s.current) await advance(profileId);
                else client.send('idle', { reason: g.reason });
            });
            return () => {
                if (s.overlays.get(keyHash) !== client) return;
                s.overlays.delete(keyHash);
                holdWithoutPage(profileId, s);
            };
        },
        closeOverlays(profileId) {
            const s = st(profileId);
            const open = [...s.overlays.values()];
            s.overlays.clear();
            for (const c of open) { try { c.send('stop', {}); c.close(); } catch { /* gone */ } }
            holdWithoutPage(profileId, s);
        },

        report(profileId, r = {}) {
            const s = st(profileId);
            return serial(profileId, async () => {
                const cur = s.current;
                const pos = Number.isFinite(Number(r.positionMs)) ? Math.max(0, Number(r.positionMs)) + (cur?.live ? cur.liveOffsetMs || 0 : 0) : null;
                if (r.event === 'ready') {
                    if (cur && !cur.userPaused && (await gate(profileId)).ok) sendPlay(profileId, s, cur, position(cur));
                    else if (!cur) await advance(profileId);
                    return 'ok';
                }
                if (!cur || String(r.playId) !== cur.playId) return 'stale';
                if (r.event === 'stalled') {
                    // 2026-12-02: the OBS player ran out of audio while it should be playing (it waits; nothing to do here but count)
                    cur.stalls = (cur.stalls || 0) + 1;
                    log('info', 'the OBS player stalled', { profileId, title: cur.item.title, live: !!cur.live, atMs: pos, stalls: cur.stalls, waitedMs: Number(r.waitedMs) || null });
                    return 'ok';
                }
                switch (r.event) {
                    case 'started': case 'progress': case 'resumed':
                        if (pos != null) cur.positionMs = pos;
                        cur.reportedAt = now();
                        cur.paused = false;
                        if (r.event !== 'progress') { cur.userPaused = false; cur.cold = null; }
                        if (Number(r.durationMs) > 0 && !cur.item.durationMs) cur.item.durationMs = Math.round(Number(r.durationMs));
                        return 'ok';
                    case 'paused':
                        if (pos != null) cur.positionMs = pos;
                        cur.reportedAt = now();
                        cur.paused = true;
                        return 'ok';
                    case 'ended':
                        if (pos != null) cur.positionMs = pos;
                        cur.reportedAt = now();
                        // 2026-12-02: Spotify cut the song short because another app on the account took playback: carry on
                        // from the same place with the YouTube Music match (the next song takes the account back).
                        if (cur.live && cur.live.early && cur.errors < L.retryOnError) {
                            cur.errors++;
                            try {
                                cur.live = null;
                                s.directNote = { reason: 'taken', title: cur.item.title, at: now(), why: null };
                                const audio = await resolver.audioFor(cur.item);
                                cur.upstream = audio.url;
                                sendPlay(profileId, s, cur, cur.positionMs || 0);
                                log('info', 'spotify was taken mid-song: carrying on with the YouTube Music match', { profileId, title: cur.item.title, atMs: cur.positionMs || 0 });
                                return 'retried';
                            } catch { /* finish it below */ }
                        }
                        await finishCurrent(profileId, s, 'ended');
                        await advance(profileId);
                        return 'ok';
                    case 'error': {
                        if (pos != null) cur.positionMs = pos;
                        if (cur.errors < L.retryOnError) {
                            // The relay link may have gone stale (a resolver restarted): resolve the same song again, carry on where it was.
                            cur.errors++;
                            try {
                                // A live Spotify song the player could not take: close it (go-librespot paused first) and carry on
                                // from the same place with the YouTube Music match.
                                if (cur.live) {
                                    await cur.live.close('player_error');
                                    cur.live = null;
                                    s.directNote = { reason: 'player_error', title: cur.item.title, at: now(), why: null };
                                }
                                const audio = await resolver.audioFor(cur.item);
                                cur.upstream = audio.url;
                                sendPlay(profileId, s, cur, cur.positionMs || 0);
                                return 'retried';
                            } catch { /* give up below */ }
                        }
                        await finishCurrent(profileId, s, 'failed', { error: String(r.error || 'the player could not play it').slice(0, 200) });
                        await advance(profileId);
                        return 'failed';
                    }
                    default: return 'ignored';
                }
            });
        },

        gateChanged(profileId) {
            const s = st(profileId);
            return serial(profileId, async () => {
                const g = await gate(profileId);
                if (s.current && !g.ok && !s.current.paused) {
                    s.current.positionMs = position(s.current);
                    s.current.paused = true;
                    s.current.reportedAt = now();
                    s.held = g.reason;
                    broadcast(s, 'pause', { reason: g.reason });
                    liveDo(s.current, 'pause');
                    return 'paused';
                }
                if (s.current && g.ok && s.current.paused && s.held) {
                    s.held = null;
                    if (s.current.userPaused) return 'unchanged';
                    s.current.paused = false; s.current.reportedAt = now();
                    sendPlay(profileId, s, s.current, position(s.current));
                    liveDo(s.current, 'resume');
                    return 'resumed';
                }
                if (!s.current) return advance(profileId);
                return 'unchanged';
            });
        },

        start(profileId) { const s = st(profileId); s.running = true; return serial(profileId, () => advance(profileId)); },
        stop(profileId) {
            const s = st(profileId);
            return serial(profileId, async () => {
                s.running = false;
                s.resumeChoice = null;
                if (s.current) await finishCurrent(profileId, s, 'stopped');
                broadcast(s, 'stop', {});
                return 'stopped';
            });
        },
        /** A request went into the queue: start the music if it is not running. */
        nudge(profileId) { const s = st(profileId); s.running = true; return serial(profileId, () => (s.current ? 'playing' : advance(profileId))); },

        skip(profileId, reason = 'command') {
            const s = st(profileId);
            return serial(profileId, async () => {
                if (!s.current) return null;
                const was = { ...s.current.item, requester: s.current.requester };
                await finishCurrent(profileId, s, 'skipped', { skipReason: reason });
                s.running = true;
                await advance(profileId);
                return was;
            });
        },
        back(profileId) {
            const s = st(profileId);
            return serial(profileId, async () => {
                const prev = s.history.find((h) => !s.current || h.trackKey !== s.current.item.trackKey);
                if (!prev) return null;
                const g = await gate(profileId);
                if (!g.ok) return { held: g.reason };
                const prep = await Promise.resolve(prepare(profileId)).catch((e) => ({ ok: false, reason: e?.message }));
                if (!prep?.ok) return { held: prep?.reason || 'vod_unsafe' };
                const settings = await settingsOf(profileId);
                if (s.current) {
                    // The song that was playing goes back to the front of the queue (a request) or is simply left.
                    const cur = s.current;
                    s.current = null;
                    // 2026-12-02: close a live Spotify song before the previous one opens (it used to be left running, and its
                    // late pause stopped the song "back" had just started)
                    if (cur.live) await cur.live.close('back');
                    await mstore.finishPlay(cur.logId, { outcome: 'stopped', listenedSec: listened(cur), skipReason: 'back' });
                    if (cur.requestId) await mstore.setRequestStatus(profileId, cur.requestId, 'queued', { reason: null });
                }
                s.running = true;
                await playItem(profileId, s, { request: null, item: { ...prev, requester: undefined }, requester: prev.requester || null, playlist: prev.playlist }, settings);
                return prev;
            });
        },
        pause(profileId) {
            const s = st(profileId);
            return serial(profileId, async () => {
                if (!s.current) return null;
                s.current.userPaused = true;
                if (s.current.paused) return 'already';
                s.current.positionMs = position(s.current);
                s.current.paused = true;
                s.current.reportedAt = now();
                broadcast(s, 'pause', {});
                liveDo(s.current, 'pause');
                return 'paused';
            });
        },
        resume(profileId) {
            const s = st(profileId);
            return serial(profileId, async () => {
                s.running = true;
                if (!s.current) return advance(profileId);
                const cur = s.current;
                const cold = cur.cold;
                cur.userPaused = false;
                cur.cold = null;
                const g = await gate(profileId);
                if (!g.ok) { s.held = g.reason; return 'held'; }
                cur.paused = false;
                cur.reportedAt = now();
                for (const [kh, c] of s.overlays) {
                    try {
                        if (cold?.has(kh)) c.send('play', playFrame(profileId, s, cur, cur.positionMs, kh));
                        else c.send('resume', { positionMs: cur.positionMs });
                    } catch { /* removed on close */ }
                }
                liveDo(cur, 'resume');
                return 'resumed';
            });
        },
        restart(profileId) {
            const s = st(profileId);
            return serial(profileId, async () => {
                if (!s.current) return null;
                s.current.positionMs = 0;
                s.current.reportedAt = now();
                broadcast(s, 'seek', { positionMs: 0 });
                s.current.liveOffsetMs = 0;
                liveDo(s.current, 'seek', 0);
                return s.current.item;
            });
        },
        setVolume(profileId, volume) {
            const s = st(profileId);
            const v = Math.max(0, Math.min(100, Math.round(Number(volume) || 0)));
            if (s.current?.settings) s.current.settings = { ...s.current.settings, volume: v };
            broadcast(s, 'volume', { volume: v });
            return v;
        },
        setCard(profileId, card) { broadcast(st(profileId), 'card', { card: !!card }); },
        playPlaylist(profileId, playlistId) {
            const s = st(profileId);
            return serial(profileId, async () => {
                s.activePlaylistId = playlistId;
                s.preferSpotify = false;
                s.running = true;
                // A song from the old list (not a request) gives way now; a request keeps playing.
                if (s.current && !s.current.requestId) await finishCurrent(profileId, s, 'skipped', { skipReason: 'playlist' });
                return advance(profileId);
            });
        },
        /** !spotifyContinue: read Spotify now and play from where it left off, ahead of an active playlist. */
        continueSpotify(profileId) {
            const s = st(profileId);
            return serial(profileId, async () => {
                if (!continuation || !(await Promise.resolve(continuation.linked(profileId)).catch(() => false))) return { result: 'not_linked' };
                const prev = s.spotify;
                s.spotify = null;
                if (!(await loadSpotify(profileId, s, { force: true }))) { s.spotify = prev; return { result: 'nothing' }; }
                const label = s.spotify.label;
                s.preferSpotify = true;
                s.activePlaylistId = null;
                s.running = true;
                // A playlist or radio song gives way now; a request keeps playing (the continuation follows the requests).
                if (s.current && !s.current.requestId) await finishCurrent(profileId, s, 'skipped', { skipReason: 'spotify' });
                return { result: await advance(profileId), label };
            });
        },
        spotifyChanged(profileId) {
            const s = st(profileId);
            s.spotify = null; s.spotifyDoneAnchor = null; s.spotifyWaitUntil = 0; s.preferSpotify = false;
            try { continuation?.forget?.(profileId); } catch { /* ignore */ }
        },
        queueCleared(profileId, trackKeys = []) {
            const s = st(profileId);
            const keys = new Set(trackKeys);
            let dropped = 0;
            if (s.spotify) {
                for (const it of s.spotify.items.slice(s.spotify.pos)) { keys.add(it.trackKey); dropped++; }
                s.spotifyDoneAnchor = s.spotify.anchor;
                s.spotify = null;
                s.spotifyWaitUntil = now() + L.spotifyRecheckMs;
            }
            for (const it of s.radioBuf) { keys.add(it.trackKey); dropped++; }
            s.radioBuf = [];
            s.preferSpotify = false;
            if (s.current) keys.delete(s.current.item.trackKey);
            try { resolver.dropPrefetch?.([...keys]); } catch { /* best effort */ }
            return { dropped };
        },
        removedRequest(profileId, requestId) {
            const s = st(profileId);
            if (s.current?.requestId === requestId) return api.skip(profileId, 'removed');
            return null;
        },

        nowPlaying(profileId) {
            const s = states.get(profileId);
            const cur = s?.current;
            if (!cur) return null;
            return { playId: cur.playId, item: cur.item, requestId: cur.requestId, requester: cur.requester, playlist: cur.playlist, startedAt: cur.startedAt,
                positionMs: position(cur), paused: !!cur.paused, live: !!cur.live };
        },
        /**
         * 2026-12-02: what the player needs to carry on after a restart: on or off, the song and where it was, the active
         * playlist, the rest of the Spotify list and the radio songs found. null when this profile has no player state.
         */
        snapshot(profileId) {
            const s = states.get(profileId);
            if (!s) return null;
            const cur = s.current;
            const slim = (it) => ({ source: it.source, title: it.title, artist: it.artist, url: it.url, trackKey: it.trackKey, durationMs: it.durationMs, explicit: it.explicit, thumbnail: it.thumbnail || null,
                ...(Number(it.startMs) > 0 ? { startMs: Number(it.startMs) } : {}) });
            const pending = s.resumeChoice;
            return {
                savedAt: now(), running: !!s.running, activePlaylistId: s.activePlaylistId ?? null, preferSpotify: !!s.preferSpotify,
                current: cur ? { item: slim(cur.item), requestId: cur.requestId ?? null, requester: cur.requester ?? null, playlist: cur.playlist ?? null, positionMs: position(cur), userPaused: !!cur.userPaused }
                    : pending ? { item: slim(pending.item), requestId: pending.request?.id ?? null, requester: pending.requester ?? null, playlist: pending.playlist ?? null, positionMs: pending.startMs || 0, userPaused: !!pending.userPaused } : null,
                spotify: s.spotify ? { label: s.spotify.label, anchor: s.spotify.anchor, items: s.spotify.items.slice(s.spotify.pos, s.spotify.pos + L.snapshotSongs).map(slim) } : null,
                spotifyDoneAnchor: s.spotifyDoneAnchor ?? null,
                radioBuf: (s.radioBuf || []).slice(0, 10).map(slim),
                listPos: s.listPos && Object.keys(s.listPos).length ? s.listPos : null,
            };
        },
        /**
         * Carry on from a snapshot after a restart: the song that was cut off plays first, from where it was (from YouTube
         * Music when it was well into the song: a live Spotify song can only start at the top), then everything as before.
         * Music the streamer had paused stays paused (it plays on "resume"); stopped music is not restored at all.
         */
        restore(profileId, snap) {
            if (!snap || !(snap.running || snap.current?.userPaused)) return Promise.resolve('skipped');
            const s = st(profileId);
            s.activePlaylistId = snap.activePlaylistId ?? null;
            s.preferSpotify = !!snap.preferSpotify;
            s.spotify = snap.spotify?.items?.length ? { items: snap.spotify.items, pos: 0, label: snap.spotify.label || 'Spotify', anchor: snap.spotify.anchor || null, at: now() } : null;
            s.spotifyDoneAnchor = snap.spotifyDoneAnchor ?? null;
            s.radioBuf = Array.isArray(snap.radioBuf) ? snap.radioBuf : [];
            if (snap.listPos && typeof snap.listPos === 'object') s.listPos = { ...snap.listPos };
            const c = snap.current;
            s.resumeChoice = c?.item?.trackKey ? {
                request: c.requestId ? { id: c.requestId } : null, item: c.item, requester: c.requester ?? null, playlist: c.playlist ?? null,
                startMs: Math.max(0, Number(c.positionMs) || 0), userPaused: !!c.userPaused,   // Spotify-direct can start part-way now
            } : null;
            if (c?.userPaused) { s.running = false; return Promise.resolve('paused'); }
            s.running = true;
            log('info', 'carrying on after a restart', { profileId, title: c?.item?.title || null, atMs: s.resumeChoice?.startMs ?? null });
            return serial(profileId, () => (s.current ? 'playing' : advance(profileId)));
        },
        /**
         * The songs autoplay has lined up after the requests, in order: the rest of the Spotify list, then the radio songs
         * already found. A preview: bans and the explicit setting are still checked when a song's turn comes. → [{ item, from }]
         * (from: the Spotify list's label, or 'Similar songs'). Requests are not in it (they come first; mstore has them).
         */
        upcoming(profileId, n = 10) {
            const s = states.get(profileId);
            if (!s) return [];
            const max = Math.max(0, Math.min(50, Number(n) || 0));
            const out = [];
            if (s.spotify) for (const it of s.spotify.items.slice(s.spotify.pos, s.spotify.pos + max)) out.push({ item: it, from: s.spotify.label });
            for (const it of s.radioBuf || []) { if (out.length >= max) break; out.push({ item: it, from: 'Similar songs' }); }
            return out.slice(0, max);
        },
        history: (profileId) => [...(states.get(profileId)?.history || [])],
        /** The playlist song playing now (not a request), with the list it came from; null otherwise. */
        playingFromList(profileId, fallbackId = null) {
            const s = states.get(profileId);
            const cur = s?.current;
            const listId = s?.activePlaylistId || fallbackId;
            return cur && !cur.requestId && cur.playlist && listId ? { listId, item: cur.item } : null;
        },
        listAt(profileId, listId, pos) {
            const s = st(profileId);
            s.listPos ||= {};
            s.listPos[listId] = { position: pos.position, id: pos.id };
        },
        votes: (profileId) => st(profileId).votes,
        async status(profileId) {
            const s = st(profileId);
            const g = await gate(profileId);
            return { running: s.running, overlays: s.overlays.size, gate: g, held: s.held, current: api.nowPlaying(profileId), activePlaylistId: s.activePlaylistId,
                live: !!s.current?.live, directNote: s.directNote, directSuspended: direct?.suspension(profileId) || null,
                autoplay: { spotify: s.spotify ? { label: s.spotify.label, left: Math.max(0, s.spotify.items.length - s.spotify.pos) } : null, preferSpotify: s.preferSpotify,
                    radioQueued: s.radioBuf.length, radioWaitUntil: s.radioWaitUntil > now() ? s.radioWaitUntil : null } };
        },
        /** A live Spotify song behind a signed link (current play only), or null. */
        liveFor(profileId, playId) {
            const cur = states.get(profileId)?.current;
            return cur && cur.live && cur.playId === String(playId) ? cur.live : null;
        },
        /** The audio behind a signed link: only the current play, or the one that just ended (a last Range request). */
        upstreamFor(profileId, playId) {
            const s = states.get(profileId);
            if (!s) return null;
            if (s.current && s.current.playId === String(playId)) return s.current.upstream;
            if (s.previousPlay && s.previousPlay.playId === String(playId) && s.previousPlay.until > now()) return s.previousPlay.upstream;
            return null;
        },
        overlayCount: (profileId) => states.get(profileId)?.overlays.size || 0,
        estimatedWaitMs(profileId, queuedBefore) {
            const cur = states.get(profileId)?.current;
            const left = cur?.item?.durationMs ? Math.max(0, cur.item.durationMs - position(cur)) : 0;
            return left + queuedBefore.reduce((a, r) => a + (r.durationMs || 0), 0);
        },
        _states: states,
    };
    return api;
}

export default { createPlayer, PLAYER_LIMITS };
