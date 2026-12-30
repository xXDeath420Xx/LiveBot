/*
 * Stream bot music: the service everything else calls (chat commands, the Music page, the overlay routes,
 * CertiFried Studio's status reports). Design: docs/superpowers/specs/2026-11-19-stream-bot-design.md §7.
 *
 *   createMusicService({ db, store, mstore, resolver, hub, ingest, encryption, signer, logger, now })
 *     settingsOf(profileId) / saveSettings(profileId, input)
 *     overlayKey(profileId, { rotate }) → key            the browser-source key (made on first use; rotate = new key)
 *     profileForKey(key) → { profileId, keyHash } | null
 *     onStudioRequest(conn, method, params)               'music.overlay' → { url } for Studio's "CertiFried Music" source
 *     gateOf(profileId) → { vodSafe, vodTrack, reason, studio, manual }   studioMusicStatus() (core/stream-bot/studio.js) + the
 *                                                         VOD track; with no Studio connected, the streamer's own confirmation
 *     gateFor(profileId) → the same, after reading the settings (so that confirmation is current)
 *     prepare(profileId) → { ok, vodTrack, reason }        the music.prepare action, answered by Studio before each song
 *     setShuffle(profileId, on) → { ok, shuffle }      the Music page's Shuffle button: playlists shuffled, or (off) in order;
 *                                                         turned off mid-list, it carries on after the song playing
 *     setManualVod(profileId, { on, track, liveTrack }) / manualVodOf(profileId)   2026-12-21: OBS without CertiFried Studio. The streamer
 *                                                         confirms on the Music page that the "CertiFried Music" source is off
 *                                                         their Twitch VOD track (1 to 6). Used only while no Studio is connected;
 *                                                         a connected Studio's own check always decides.
 *     submit(profile, { input, viewer, roles, via }) → { outcome: 'queued'|'pending'|'refused'|'added_many', key, vars, requests }
 *     approve / deny / denyAll / remove / removeById / bans / playlists / status / history / templateValues
 *     clearQueue(profileId, by) → { count, dropped }       every waiting request (queued and pending approval) is marked
 *                                                         removed ('cleared'), with the autoplay songs waiting; the song playing stays
 *     player                                              core/stream-bot/music/player.js
 *     spotifyStatus(profile) → { linked, enabled, suspended, note }  Spotify-direct (spotify-direct.js) for the Music page
 *     spotifyWeb                                          spotify-web.js accounts (the streamer's Spotify Web API link), or null
 *     spotifyWebStatus(profileId) → { configured, linked, displayName, status, lastError }   for the Music page
 *     spotifyWebChanged(profileId)                        after a link or unlink: the player forgets its Spotify list
 *     upNext(profileId, n, { showRequester }) → [{ title, artist, label, request }]   2026-12-02: the next n songs (1 to 5) for
 *                                                         the Now playing overlay's "Up next": requests waiting, then autoplay
 *                                                         (upnext.js; the same order as !queue and the Music page)
 *     autoplayKey(profileId, n) → string                  the autoplay part of it as a key (player state only, no database)
 *     onQueueChanged(fn) → off                            fn(profileId) after a request was added, approved, removed or cleared
 *     queueChanged(profileId)                             tell those listeners (media share hands videos to the queue itself)
 *
 * Viewer identity on a request is { platform, id, login, name }; mods are the broadcaster and moderators.
 */
import { createSessionFile, restorable } from './session-file.js';
import { createPlayer } from './player.js';
import { withDefaults, validateSettings, messageFor, OWNER_PRESET, SOURCE_LABEL } from './settings.js';
import { parseRequestInput, trackKeyOf, primaryArtist, normalise, fill, formatWait, namesList } from './text.js';
import { newOverlayKey, keyHash, isKeyShape } from './audio.js';
import { studioMusicStatus } from '../studio.js';
import { createSpotifyAccounts } from './spotify-web.js';
import { createContinuation } from './continue.js';
import { createRadio } from './radio.js';
import { upNextList, autoplayKey as autoplayKeyOf, upNextCount } from './upnext.js';

const PREPARE_WAIT_MS = 12_000;
const PREPARE_POLL_MS = 200;
const GATE_SWEEP_MS = 5_000;
const KEY_CACHE_MS = 60_000;
export const SOURCE_OF = (parsed) => (parsed.kind === 'spotify' ? 'spotify' : parsed.kind === 'search' ? 'search'
    : parsed.platform === 'youtube' ? 'youtube' : parsed.platform === 'soundcloud' ? 'soundcloud' : 'links');
export const SOURCE_NAME = { spotify: 'Spotify', youtube: 'YouTube', soundcloud: 'SoundCloud', links: 'that site', search: 'search', playlists: 'playlists' };

/** The playlist "Save the songs I add to" makes when the streamer picks "A new playlist". */
export const SAVED_LIST_NAME = 'Songs I added';

/** The Twitch VOD track a streamer can name when they confirm VOD protection themselves (OBS has six audio tracks). */
export const VOD_TRACKS = Object.freeze([1, 2, 3, 4, 5, 6]);
/**
 * The stored confirmation (music settings `manualVod`) → { track, liveTrack, clash, at } or null.
 * track = the Twitch VOD track, liveTrack = the stream's own audio track (what viewers hear). Confirmations saved before
 * 2026-12-29 have no liveTrack: the page assumed track 1 then, so 1 is read. clash = both on one track: the music is off
 * the VOD (so the gate stays open, it is VOD-safe) but it is off the stream too, and viewers hear nothing; the page warns.
 */
export function manualOf(raw) {
    const m = raw && typeof raw === 'object' ? raw.manualVod : null;
    const track = Number(m?.track);
    if (!m || !VOD_TRACKS.includes(track)) return null;
    const lt = Number(m.liveTrack);
    const liveTrack = VOD_TRACKS.includes(lt) ? lt : 1;
    return { track, liveTrack, clash: liveTrack === track, at: typeof m.at === 'string' ? m.at : null };
}
/** Why one track cannot be both the stream's and the VOD's, in the words the page shows. */
export const sameTrackError = (t) => `Your stream and your Twitch VOD both use track ${t}, so the music cannot reach viewers without ending up in the VOD. `
    + 'In OBS, open Settings, Output, Streaming and set Twitch VOD Track to a different track than Audio Track, then pick both here.';

export const isModRoles = (roles) => (roles || []).some((r) => r === 'broadcaster' || r === 'moderator');

export function createMusicService({ db, store, mstore, resolver, hub = null, ingest = null, encryption = null, signer, logger = null, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), musicStatus = studioMusicStatus, direct = null,
    spotifyWeb = undefined, continuation = undefined, radio = undefined, sessionFile = undefined, sessionSaveMs = 5_000 } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamMusic] ${msg}`, meta); } catch { /* ignore */ } };
    const keyCache = new Map();       // keyHash -> { at, profileId }
    const nowPlayingVars = new Map(); // profileId -> template values
    const manualVod = new Map();      // profileId -> { track, at } | null, the streamer's own VOD confirmation as last read

    const profileOf = (id) => store.getProfile(id);
    async function rawMusic(profileId) {
        const raw = (await Promise.resolve().then(() => store.getSettingsKey(profileId, 'music')).catch(() => null)) || {};
        manualVod.set(Number(profileId), manualOf(raw));
        return raw;
    }
    async function settingsOf(profileId) { return withDefaults(await rawMusic(profileId)); }

    /** VOD protection as Studio last reported it (state.music), with the track the VOD records. */
    function gateOf(profileId) {
        const st = musicStatus(hub, profileId);
        if (!st.deviceId) {
            // No Studio connected: the streamer's own confirmation from the Music page, if they gave one.
            const own = manualVod.get(Number(profileId));
            if (own) return { vodSafe: true, vodTrack: own.track, liveTrack: own.liveTrack, sourceReady: null, reason: null, studio: false, manual: true };
        }
        const dev = (hub?.connected?.(profileId) || []).find((d) => d.deviceId === st.deviceId);
        const m = dev?.state?.music || null;
        return { vodSafe: st.vodSafe === true, vodTrack: m?.vodTrack ?? null, liveTrack: m?.liveTrack ?? null, sourceReady: m?.sourceReady ?? null,
            reason: st.vodSafe ? null : (st.reason || 'Music is not VOD-safe yet.'), studio: !!st.deviceId, manual: false };
    }
    /** gateOf after reading the settings, so the streamer's own confirmation is the current one (the player and status use this). */
    async function gateFor(profileId) {
        await rawMusic(profileId);
        return gateOf(profileId);
    }

    /** Studio checks OBS once more right before a song: the music.prepare action, acked { vodSafe: true, vodTrack }. */
    async function prepare(profileId) {
        // OBS without Studio: nothing to ask, the streamer confirmed the tracks on the Music page. A connected Studio is always asked.
        if (!musicStatus(hub, profileId).deviceId) {
            const own = manualOf(await rawMusic(profileId));
            if (own) return { ok: true, vodTrack: own.track, manual: true };
        }
        if (!hub?.dispatch) return { ok: false, reason: 'CertiFried Studio is not connected.' };
        const d = await hub.dispatch({ profileId, runId: null, target: 'studio', capability: 'obs', actionType: 'music.prepare', params: {}, queueSeconds: 0 });
        if (d.status === 'none' || !d.id) return { ok: false, reason: 'CertiFried Studio is not connected.' };
        const until = now() + PREPARE_WAIT_MS;
        // H-758: wake on the hub's onAck instead of reading the row every 200 ms. The row is still what decides (read
        // right after registering, then on each wake), so the answers are the same; a hub without onAck polls as before.
        let wake = null;
        let fired = false;   // an answer that came while we were reading the row: read again instead of waiting
        let off = () => {};
        if (typeof hub.onAck === 'function') off = hub.onAck(d.id, () => { fired = true; const w = wake; wake = null; w?.(); });
        try {
            while (now() < until) {
                fired = false;
                const row = await store.getDispatch(d.id).catch(() => null);
                if (row?.status === 'acked') return row.result?.vodSafe === true ? { ok: true, vodTrack: row.result.vodTrack ?? null } : { ok: false, reason: 'Studio did not confirm VOD protection.' };
                if (row && ['failed', 'expired'].includes(row.status)) return { ok: false, reason: String(row.error || 'Studio could not confirm VOD protection.').replace(/^vod_unsafe:\s*/, '').slice(0, 200) };
                if (typeof hub.onAck !== 'function') { await sleep(PREPARE_POLL_MS); continue; }
                if (fired) continue;
                await new Promise((resolve) => {
                    const t = setTimeout(() => { wake = null; resolve(); }, Math.max(0, until - now()));
                    t.unref?.();
                    wake = () => { clearTimeout(t); resolve(); };
                });
                if (now() >= until) {
                    // One last look, as the last poll did: an answer written right at the deadline still counts.
                    const last = await store.getDispatch(d.id).catch(() => null);
                    if (last?.status === 'acked') return last.result?.vodSafe === true ? { ok: true, vodTrack: last.result.vodTrack ?? null } : { ok: false, reason: 'Studio did not confirm VOD protection.' };
                    if (last && ['failed', 'expired'].includes(last.status)) return { ok: false, reason: String(last.error || 'Studio could not confirm VOD protection.').replace(/^vod_unsafe:\s*/, '').slice(0, 200) };
                }
            }
        } finally { off(); }
        return { ok: false, reason: 'Studio did not answer in time.' };
    }

    /** Spotify-direct applies when the streamer turned it on; the account is chosen by the Discord bot's session manager. */
    async function directFor(profileId) {
        if (!direct) return null;
        const [settings, profile] = await Promise.all([settingsOf(profileId), profileOf(profileId)]);
        return settings.spotifyDirect && profile?.ownerDiscordId ? { discordUserId: profile.ownerDiscordId } : null;
    }
    const DIRECT_NOTE = {
        busy: 'your Spotify was in use by the Discord music bot',
        taken: 'another Spotify app on your account took playback for a moment, so the song carried on from there (the next song takes Spotify back)',
        suspended: 'Spotify-direct is resting after Spotify stopped early',
        no_audio: "Spotify didn't start playing it",
        not_linked: 'your Spotify is not linked any more',
        player_error: "the OBS player couldn't play the Spotify audio",
        error: 'Spotify-direct ran into an error',
    };
    async function spotifyStatus(profile) {
        const settings = await settingsOf(profile.id);
        const el = direct ? await direct.eligible(profile.ownerDiscordId) : { ok: false };
        const st = await player.status(profile.id);
        const n = st.directNote;
        return {
            linked: !!el.ok, enabled: !!settings.spotifyDirect, playingLive: !!st.live,
            suspended: st.directSuspended ? { why: st.directSuspended.why, until: new Date(st.directSuspended.until).toISOString() } : null,
            note: n ? `'${n.title}' played from YouTube Music: ${n.why || DIRECT_NOTE[n.reason] || n.reason}.` : null,
        };
    }

    // "Pick up where I left off on Spotify" (the streamer's own Spotify Web API link) and the radio (Deezer, else Last.fm, + Spotify search).
    const accounts = spotifyWeb !== undefined ? spotifyWeb : (db && encryption ? createSpotifyAccounts({ db, prefix: store.prefix, encryption, now, logger }) : null);
    const cont = continuation !== undefined ? continuation : (accounts ? createContinuation({ accounts, now, logger }) : null);
    const rad = radio !== undefined ? radio : createRadio({ now, logger });
    async function spotifyWebStatus(profileId) {
        if (!accounts) return { configured: false, linked: false };
        const st = await accounts.status(profileId).catch(() => ({ linked: false }));
        return { configured: accounts.configured(), ...st };
    }
    function spotifyWebChanged(profileId) { player.spotifyChanged(profileId); }

    const player = createPlayer({ mstore, resolver, signer, now, logger, settingsOf, profileOf, gateOf: gateFor, prepare, direct, directFor, emit: songChanged, continuation: cont, radio: rad });

    // Studio's state reports are not pushed to this module: look at the gate every few seconds where an overlay is
    // open, so a held song starts (or a playing one pauses) without waiting for a command.
    let sweeper = null;
    function startSweep() {
        if (sweeper) return;
        sweeper = setInterval(() => {
            for (const [profileId, s] of player._states) if (s.overlays.size && (s.running || s.current)) player.gateChanged(profileId).catch(() => {});
        }, GATE_SWEEP_MS);
        sweeper.unref?.();
    }

    /** The "song changed" event: event log, live feed and automations (trigger music.song_changed), and the variables. */
    function songChanged(profileId, item, { requester, requestId, playlist }) {
        nowPlayingVars.set(profileId, varsFor(item, requester));
        // A request that starts playing goes into the streamer's saved-songs playlist when they asked for viewer requests too.
        if (requestId) settingsOf(profileId).then((st) => (st.saveRequests && st.saveTo ? keepSongs(profileId, st.saveTo, [item], requester || 'request') : null)).catch(() => {});
        if (!ingest) return;
        const ev = {
            platform: 'studio', type: 'music.song_changed', channelId: null, user: null, amount: null, currency: null,
            message: `${item.title}${item.artist ? ` — ${item.artist}` : ''}`.slice(0, 1000),
            metadata: { title: String(item.title || '').slice(0, 200), artist: String(item.artist || '').slice(0, 200), url: item.url || null,
                requestedBy: requester || null, requested: !!requestId, playlist: playlist || null, source: item.source || null },
            raw: null, occurredAt: new Date(now()), dedupeKey: null,
        };
        ingest.studio(profileId, ev).catch?.(() => {});
    }
    const varsFor = (item, requester) => ({
        'music.track': item?.title || '', 'music.artist': item?.artist || '', 'music.url': item?.url || '', 'music.requester': requester || '',
        'spotify.track': item?.title || '', 'spotify.artist': item?.artist || '', 'spotify.url': item?.url || '',
    });
    const templateValues = (profileId) => nowPlayingVars.get(Number(profileId)) || varsFor(null, null);

    // ── settings and the overlay key ──
    async function saveSettings(profileId, input) {
        // "A new playlist: Songs I added" under "Save the songs I add to": made here (or the one of that name, if it is there).
        let made = null;
        if (input?.saveTo === 'new') {
            const lists = await mstore.listPlaylists(profileId);
            made = lists.find((p) => p.name.toLowerCase() === SAVED_LIST_NAME.toLowerCase()) || null;
            if (!made) {
                const r = await mstore.createPlaylist(profileId, { name: SAVED_LIST_NAME, kind: 'custom' });
                if (!r.ok) return { ok: false, errors: ['You have the most playlists allowed (50). Delete one, or pick a playlist you have.'], value: null };
                made = { id: r.id };
            }
            input = { ...input, saveTo: made.id };
        }
        const v = validateSettings(input);
        if (!v.ok) return v;
        const raw = await rawMusic(profileId);
        const playlists = await mstore.listPlaylists(profileId);
        const ids = new Set(playlists.map((p) => p.id));
        if (v.value.fallbackPlaylistId && !ids.has(v.value.fallbackPlaylistId)) v.value.fallbackPlaylistId = null;
        if (v.value.defaultPlaylistId && !ids.has(v.value.defaultPlaylistId)) v.value.defaultPlaylistId = null;
        if (v.value.saveTo && !ids.has(v.value.saveTo)) v.value.saveTo = null;
        await store.setSettingsKey(profileId, 'music', { ...v.value, ...kept(raw) });
        player.setVolume(profileId, v.value.volume);
        player.setCard(profileId, v.value.card);
        return v;
    }
    async function applyPreset(profileId, preset = OWNER_PRESET) {
        const raw = await rawMusic(profileId);
        await store.setSettingsKey(profileId, 'music', { ...withDefaults({ ...raw, ...preset }), ...kept(raw) });
    }
    /** Put songs into the saved-songs playlist (a song already there is left alone). Never fails the caller. */
    async function keepSongs(profileId, listId, items, by) {
        try {
            if (!listId || !items.length || !(await mstore.getPlaylist(profileId, listId))) return 0;
            return (await mstore.addPlaylistItems(profileId, listId, items, String(by || 'saved').slice(0, 100))).added;
        } catch (err) {
            log('warn', `profile ${profileId}: songs not saved to playlist ${listId}: ${err?.message || err}`);
            return 0;
        }
    }
    /** What a settings save keeps from the stored value: the player link and the streamer's own VOD confirmation. */
    function kept(raw) {
        return { ...(raw.overlay ? { overlay: raw.overlay } : {}), ...(manualOf(raw) ? { manualVod: raw.manualVod } : {}) };
    }

    /**
     * The Music page's "I set the tracks myself" for OBS without Studio: on with the Twitch VOD track and the stream's audio
     * track (1 to 6 each, never the same one; liveTrack defaults to 1 for older pages), or off.
     */
    async function setManualVod(profileId, { on, track, liveTrack } = {}) {
        // Read without rawMusic's fallback: a failed read must not turn into a save that wipes the other settings.
        const raw = (await store.getSettingsKey(profileId, 'music')) || {};
        const next = { ...raw };
        if (on) {
            const t = Number(track);
            if (!VOD_TRACKS.includes(t)) return { ok: false, error: 'Pick the audio track your Twitch VOD records, 1 to 6.' };
            const lt = liveTrack == null || liveTrack === '' ? 1 : Number(liveTrack);
            if (!VOD_TRACKS.includes(lt)) return { ok: false, error: 'Pick the audio track your stream uses, 1 to 6.' };
            if (lt === t) return { ok: false, error: sameTrackError(t) };
            next.manualVod = { track: t, liveTrack: lt, at: new Date(now()).toISOString() };
        } else delete next.manualVod;
        await store.setSettingsKey(profileId, 'music', next);
        manualVod.set(Number(profileId), manualOf(next));
        log('info', `profile ${profileId}: own VOD confirmation ${on ? `on (VOD track ${next.manualVod.track}, stream track ${next.manualVod.liveTrack})` : 'off'}`);
        if (player._states.has(profileId)) player.gateChanged(profileId).catch(() => {});
        return { ok: true, manualVod: manualOf(next) };
    }
    /** The Shuffle button (settings inOrder = !on). Takes effect from the next song. */
    async function setShuffle(profileId, on) {
        // Read without rawMusic's fallback: a failed read must not turn into a save that wipes the other settings.
        const raw = (await store.getSettingsKey(profileId, 'music')) || {};
        const shuffle = on === true || on === 'true';
        await store.setSettingsKey(profileId, 'music', { ...raw, inOrder: !shuffle });
        if (!shuffle) {
            const at = player.playingFromList(profileId, withDefaults(raw).fallbackPlaylistId);
            const it = at && mstore.itemByKey ? await mstore.itemByKey(profileId, at.listId, at.item.trackKey).catch(() => null) : null;
            if (it) player.listAt(profileId, at.listId, it);
        }
        return { ok: true, shuffle };
    }
    async function manualVodOf(profileId) { return manualOf(await rawMusic(profileId)); }

    async function overlayKey(profileId, { rotate = false } = {}) {
        const raw = await rawMusic(profileId);
        if (!rotate && raw.overlay?.keyEnc && encryption) {
            try { const k = encryption.decrypt(JSON.parse(raw.overlay.keyEnc)); if (isKeyShape(k)) return k; } catch { /* make a new one */ }
        }
        const key = newOverlayKey();
        const overlay = { keyEnc: encryption ? JSON.stringify(encryption.encrypt(key)) : null, keyHash: keyHash(key), createdAt: new Date(now()).toISOString() };
        if (raw.overlay?.keyHash) keyCache.delete(raw.overlay.keyHash);
        await store.setSettingsKey(profileId, 'music', { ...withDefaults(raw), overlay });
        player.closeOverlays(profileId);
        return key;
    }
    async function profileForKey(key) {
        if (!isKeyShape(key)) return null;
        const kh = keyHash(key);
        const hit = keyCache.get(kh);
        if (hit && now() - hit.at < KEY_CACHE_MS) return hit.profileId ? { profileId: hit.profileId, keyHash: kh } : null;
        const [rows] = await db.query(`SELECT id FROM \`${store.prefix}profiles\` WHERE enabled = 1 AND JSON_UNQUOTE(JSON_EXTRACT(settings, '$.music.overlay.keyHash')) = ? LIMIT 1`, [kh]);
        const profileId = rows[0] ? Number(rows[0].id) : null;
        if (keyCache.size > 5000) keyCache.clear();
        keyCache.set(kh, { at: now(), profileId });
        return profileId ? { profileId, keyHash: kh } : null;
    }

    // ── CertiFried Studio ──
    async function onStudioRequest(conn, method, params = {}) {
        const err = (code, message) => Object.assign(new Error(message), { code });
        if (method === 'music.overlay') {
            const key = await overlayKey(conn.profileId, { rotate: params.rotate === true });
            const base = String(process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
            return { url: `${base}/stream/bot/overlay/music/${key}`, sourceName: 'CertiFried Music' };
        }
        throw err('unknown_method', 'Unknown method');
    }

    // ── requests ──
    const vars = (item, extra = {}) => ({ song: item?.title || '', artist: item?.artist || 'unknown artist', link: item?.url || '', ...extra });

    async function queueInfo(profileId, requestId) {
        const queued = await mstore.requestsWithStatus(profileId, 'queued');
        const i = queued.findIndex((r) => r.id === requestId);
        const before = i < 0 ? queued : queued.slice(0, i);
        return { position: (i < 0 ? queued.length : i) + 1, wait: formatWait(player.estimatedWaitMs(profileId, before)) };
    }

    function refusal(key, v = {}) { return { outcome: 'refused', key, vars: v, requests: [] }; }

    /**
     * A song request from chat (via the "Song requests" action), a reward, or the dashboard (via: 'dashboard' skips the
     * gate, limits and approval: the streamer is adding it).
     */
    async function submit(profile, { input, viewer = {}, roles = [], via = 'chat' } = {}) {
        const profileId = profile.id;
        const settings = await settingsOf(profileId);
        const streamer = via === 'dashboard';
        if (!settings.open && !streamer) return refusal('requests_closed');
        if (!streamer) {
            const g = await player.status(profileId).then((s) => s.gate).catch(() => ({ ok: false }));
            if (!g.ok) return refusal('requests_paused');
        }
        const parsed = parseRequestInput(input);
        if (parsed.kind === 'empty') return refusal('request_usage');
        if (parsed.kind === 'censored') return refusal('short_link');
        if (parsed.kind === 'unsupported') return refusal(parsed.what === 'short_link' ? 'short_link' : 'not_found');

        const source = SOURCE_OF(parsed);
        const fromPlaylists = settings.sources.includes('playlists');
        let items = null, playlistName = null, total = 0;
        if (!streamer && !settings.sources.includes(source)) {
            if (!fromPlaylists) return refusal('source_not_allowed', { source: SOURCE_NAME[source] || source });
            const hit = parsed.kind === 'search'
                ? await mstore.findInPlaylists(profileId, { words: normalise(parsed.query) })
                : (parsed.kind === 'spotify' && parsed.type === 'track') || parsed.kind === 'url' ? await mstore.findInPlaylists(profileId, { trackKey: trackKeyOf(parsed.url) }) : null;
            if (!hit) return refusal('playlists_only');
            items = [{ source: hit.source, title: hit.title, artist: hit.artist, url: hit.url, trackKey: hit.trackKey, durationMs: hit.durationMs, explicit: hit.explicit, thumbnail: hit.thumbnail }];
        }

        const bypassLimits = streamer || settings.limitBypass.some((r) => roles.includes(r));
        const active = await mstore.activeRequests(profileId);
        const waiting = active.filter((r) => r.status !== 'playing');
        const mine = viewer.id ? waiting.filter((r) => r.platform === viewer.platform && String(r.viewerId) === String(viewer.id)) : [];
        if (!bypassLimits && mine.length >= settings.maxPerUser) return refusal('user_limit', { max: settings.maxPerUser });
        if (!bypassLimits && waiting.length >= settings.maxQueue) return refusal('queue_full', { max: settings.maxQueue });
        const room = bypassLimits ? Math.min(200, settings.maxQueue * 2) : Math.min(settings.maxPerUser - mine.length, settings.maxQueue - waiting.length);

        if (!items) {
            const multi = (parsed.kind === 'spotify' && parsed.type !== 'track') || (parsed.kind === 'url' && parsed.playlist);
            const found = await resolver.lookup(parsed, { max: multi ? Math.max(1, room) : 1 });
            if (!found.ok) return refusal(found.error === 'link_failed' ? 'link_failed' : found.error === 'music_error' ? 'music_error' : 'not_found');
            items = found.items;
            playlistName = multi ? (found.playlist || 'that playlist') : null;
            total = found.total || items.length;
        }

        const bypassApproval = streamer || settings.approvalBypass.some((r) => roles.includes(r));
        const created = [];
        let firstRefusal = null;
        const activeKeys = new Set(active.map((r) => r.trackKey));
        for (const item of items) {
            const ban = await mstore.banFor(profileId, item.trackKey, primaryArtist(item.artist));
            let why = null;
            if (ban) why = ban.kind === 'artist' ? ['banned_artist', { artist: ban.artist || item.artist }] : ['banned_song', {}];
            else if (item.explicit === true && !settings.allowExplicit && !streamer) why = ['explicit', vars(item)];
            else if (item.durationMs && item.durationMs > settings.maxDurationSec * 1000 && !streamer) why = ['too_long', { max: formatWait(settings.maxDurationSec * 1000) }];
            else if (!settings.allowDuplicates && activeKeys.has(item.trackKey) && !streamer) why = ['duplicate', {}];
            if (why) { firstRefusal ||= why; continue; }
            const needs = !bypassApproval && (settings.approval === 'all' || (settings.approval === 'explicit' && item.explicit === true)
                || (settings.approval === 'explicit_or_unknown' && item.explicit !== false));
            const id = await mstore.insertRequest(profileId, {
                platform: viewer.platform || (streamer ? 'dashboard' : 'unknown'), viewerId: viewer.id || null, viewerLogin: viewer.login || null, viewerName: viewer.name || null,
                source: items.length > 1 ? 'playlist' : (item.source === 'search' ? 'search' : item.source), input: String(input || '').slice(0, 300),
                title: item.title, artist: item.artist, url: item.url, trackKey: item.trackKey, durationMs: item.durationMs, explicit: item.explicit, thumbnail: item.thumbnail,
                playlistName, status: needs ? 'pending' : 'queued',
            });
            activeKeys.add(item.trackKey);
            created.push({ id, item, status: needs ? 'pending' : 'queued' });
            if (created.length >= room) break;
        }
        if (!created.length) return firstRefusal ? refusal(firstRefusal[0], firstRefusal[1]) : refusal('not_found');
        if (streamer && settings.saveTo) await keepSongs(profileId, settings.saveTo, created.map((c) => c.item), viewer.name || 'dashboard');
        if (created.some((c) => c.status === 'queued')) { player.nudge(profileId).catch(() => {}); queueChanged(profileId); }
        if (created.length > 1) return { outcome: 'added_many', key: 'added_many', vars: { count: created.length, playlist: playlistName || 'that playlist', total }, requests: created };
        const c = created[0];
        if (c.status === 'pending') {
            const pending = await mstore.requestsWithStatus(profileId, 'pending');
            return { outcome: 'pending', key: 'needs_approval', vars: { ...vars(c.item), input: String(input || '').slice(0, 100), count: pending.length }, requests: created };
        }
        const info = await queueInfo(profileId, c.id);
        const likedBy = await mstore.likesFor(profileId, c.item.trackKey).catch(() => []);
        return { outcome: 'queued', key: likedBy.length ? 'added_liked' : 'added', vars: { ...vars(c.item), position: info.position, wait: info.wait, liked_by: namesList(likedBy) }, requests: created };
    }

    async function approve(profileId, index, by) {
        const pending = await mstore.requestsWithStatus(profileId, 'pending');
        if (!pending.length) return { key: 'pending_none', vars: {} };
        const r = pending[index];
        if (!r) return { key: 'bad_number', vars: { count: pending.length } };
        await mstore.setRequestStatus(profileId, r.id, 'queued', { decidedBy: by, decided: true });
        player.nudge(profileId).catch(() => {});
        queueChanged(profileId);
        return { key: 'approved', vars: { ...vars(r), number: index + 1, requester: r.viewerName || 'the dashboard', left: pending.length - 1 }, request: r };
    }
    async function deny(profileId, index, by) {
        const pending = await mstore.requestsWithStatus(profileId, 'pending');
        if (!pending.length) return { key: 'pending_none', vars: {} };
        const r = pending[index];
        if (!r) return { key: 'bad_number', vars: { count: pending.length } };
        await mstore.setRequestStatus(profileId, r.id, 'denied', { decidedBy: by, decided: true, finished: true });
        return { key: 'denied', vars: { ...vars(r), number: index + 1, requester: r.viewerName || 'the dashboard', left: pending.length - 1 }, request: r };
    }
    async function denyAll(profileId, by) {
        const pending = await mstore.requestsWithStatus(profileId, 'pending');
        for (const r of pending) await mstore.setRequestStatus(profileId, r.id, 'denied', { decidedBy: by, decided: true, finished: true });
        return { key: pending.length ? 'denied_all' : 'pending_none', vars: { count: pending.length } };
    }
    /** Take a request out (dashboard or chat). A song that is playing is skipped. */
    async function removeRequest(profileId, given, by) {
        // Read it again: a song taken from an older list may have started playing since.
        const r = (await mstore.getRequest(profileId, given.id)) || given;
        if (r.status === 'playing' || player.nowPlaying(profileId)?.requestId === r.id) {
            await player.removedRequest(profileId, r.id);
            await mstore.setRequestStatus(profileId, r.id, 'removed', { decidedBy: by, reason: 'removed' });
            return true;
        }
        if (!['pending', 'queued'].includes(r.status)) return false;
        await mstore.setRequestStatus(profileId, r.id, 'removed', { decidedBy: by, decided: true, finished: true });
        if (r.status === 'queued') queueChanged(profileId);
        return true;
    }
    /** "Clear all" (Music page) and !clearQueue: what is waiting goes, the song playing keeps playing. */
    async function clearQueue(profileId, by = null) {
        const r = await mstore.clearWaiting(profileId, { by });
        const auto = player.queueCleared(profileId, r.trackKeys);
        log('info', 'queue cleared', { profileId, requests: r.count, autoplay: auto.dropped });
        queueChanged(profileId);
        return { count: r.count, dropped: auto.dropped };
    }
    async function decideById(profileId, id, action, by) {
        const r = await mstore.getRequest(profileId, id);
        if (!r) return { ok: false, error: 'not_found' };
        if (action === 'remove') return { ok: await removeRequest(profileId, r, by) };
        if (r.status !== 'pending') return { ok: false, error: 'not_pending' };
        if (action === 'approve') { await mstore.setRequestStatus(profileId, id, 'queued', { decidedBy: by, decided: true }); player.nudge(profileId).catch(() => {}); queueChanged(profileId); return { ok: true }; }
        if (action === 'deny') { await mstore.setRequestStatus(profileId, id, 'denied', { decidedBy: by, decided: true, finished: true }); return { ok: true }; }
        return { ok: false, error: 'bad_action' };
    }

    // ── bans and playlists (dashboard) ──
    async function banLink(profileId, { input, kind = 'track', by }) {
        if (kind === 'artist') {
            const name = String(input || '').trim().slice(0, 200);
            if (!primaryArtist(name)) return { ok: false, error: 'Enter the artist name.' };
            await mstore.addBan(profileId, { kind: 'artist', ref: primaryArtist(name), artist: name, createdBy: by });
            return { ok: true };
        }
        const parsed = parseRequestInput(input);
        if (parsed.kind !== 'spotify' && parsed.kind !== 'url' && parsed.kind !== 'search') return { ok: false, error: 'Enter a song link or name.' };
        const found = await resolver.lookup(parsed, { max: 1 });
        if (!found.ok) return { ok: false, error: 'No song was found for that.' };
        const it = found.items[0];
        await mstore.addBan(profileId, { kind: 'track', ref: it.trackKey, title: it.title, artist: it.artist, url: it.url, createdBy: by });
        return { ok: true, item: it };
    }
    async function importPlaylist(profileId, { name, url, by }) {
        const parsed = parseRequestInput(url);
        const listy = (parsed.kind === 'spotify' && parsed.type !== 'track') || (parsed.kind === 'url' && (parsed.playlist || parsed.platform === 'soundcloud'));
        if (!listy) return { ok: false, error: 'Paste a Spotify playlist or album, a YouTube playlist or a SoundCloud set link.' };
        const found = await resolver.lookup(parsed, { max: 2000 });
        if (!found.ok) return { ok: false, error: "That playlist couldn't be read. Check that it is public." };
        const title = String(name || '').trim().slice(0, 100) || String(found.playlist && found.playlist !== 'that playlist' ? found.playlist : 'Imported playlist').slice(0, 100);
        const made = await mstore.createPlaylist(profileId, { name: title, kind: 'imported', sourceUrl: parsed.url });
        if (!made.ok) return { ok: false, error: made.error === 'exists' ? 'You already have a playlist with that name.' : 'You have the most playlists allowed (50).' };
        const r = await mstore.addPlaylistItems(profileId, made.id, found.items, by);
        return { ok: true, id: made.id, name: title, added: r.added, full: r.full };
    }

    async function status(profileId) {
        const st = await player.status(profileId);
        const gate = await gateFor(profileId);
        const studios = (hub?.connected(profileId) || []).filter((d) => d.kind === 'studio');
        return { ...st, vod: gate, studioOnline: studios.length > 0 };
    }

    /** Text for a reply: the streamer's wording or the default, placeholders filled, "@viewer " in front when set. */
    async function replyText(profileId, key, v = {}, { viewerName = null, settings = null } = {}) {
        const s = settings || await settingsOf(profileId);
        const tpl = messageFor(s, key);
        let text = fill(tpl, { user: viewerName || '', ...v });
        if (s.mention && viewerName && !tpl.includes('{user}')) text = `@${viewerName} ${text}`;
        return text;
    }

    // 2026-12-02: the music carries on after a restart. The player's snapshot is saved while it changes (every
    // sessionSaveMs at most) and read back at boot; sessions older than RESUME_MAX_AGE_MS are left alone.
    const sessions = sessionFile === undefined ? createSessionFile({ logger }) : sessionFile;
    let saver = null;
    let lastSaved = '';
    function saveSessions() {
        if (!sessions) return;
        const all = {};
        for (const pid of player._states.keys()) {
            const snap = player.snapshot(pid);
            if (snap && (snap.running || snap.current?.userPaused)) all[pid] = snap;
        }
        const key = JSON.stringify(Object.fromEntries(Object.entries(all).map(([k, v]) => [k, { ...v, savedAt: 0, current: v.current && { ...v.current, positionMs: Math.floor((v.current.positionMs || 0) / 5000) } }])));
        // unchanged (apart from the clock): rewrite once a minute so savedAt says the music is still on
        if (key === lastSaved && Object.keys(all).length && now() - (saveSessions.at || 0) < 60_000) return;
        if (key === lastSaved && !Object.keys(all).length) return;
        lastSaved = key;
        saveSessions.at = now();
        sessions.write(all);
    }
    async function restoreSessions() {
        if (!sessions) return 0;
        const list = restorable(sessions.read(), now());
        for (const [pid, snap] of list) {
            try { await player.restore(pid, snap); } catch (err) { log('warn', 'could not carry on after the restart', { profileId: pid, error: err?.message }); }
        }
        if (list.length) log('info', 'music sessions carried over the restart', { profiles: list.map(([p]) => p) });
        return list.length;
    }

    async function boot(before = new Date()) {
        await mstore.closePlaying().catch(() => {});
        await mstore.interruptPlays(before).catch(() => {});
        startSweep();
        await restoreSessions().catch(() => {});
        if (sessions && !saver) { saver = setInterval(saveSessions, sessionSaveMs); saver.unref?.(); }
    }
    const close = () => { if (sweeper) clearInterval(sweeper); sweeper = null; if (saver) { clearInterval(saver); saver = null; try { saveSessions(); } catch { /* ignore */ } } };

    /** What autoplay has lined up after the requests (player.upcoming). */
    const upcoming = (profileId, n) => player.upcoming(profileId, n);

    // 2026-12-02: "Up next" on the Now playing overlay. The overlay service listens (core/stream-bot/overlays/index.js) and
    // reads upNext() again when a request is added, approved, removed or the queue is cleared; a new song comes as the
    // music.song_changed event, and the autoplay list moving on is noticed from autoplayKey() (player state, every 5 s).
    const queueListeners = new Set();
    function onQueueChanged(fn) {
        if (typeof fn !== 'function') return () => {};
        queueListeners.add(fn);
        return () => queueListeners.delete(fn);
    }
    function queueChanged(profileId) {
        for (const fn of queueListeners) {
            try { const r = fn(Number(profileId)); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch { /* a listener never breaks a request */ }
        }
    }
    async function upNext(profileId, n, { showRequester = true } = {}) {
        const max = upNextCount(n);
        const queued = await mstore.requestsWithStatus(profileId, 'queued', max);
        const auto = queued.length >= max ? [] : player.upcoming(profileId, max - queued.length);
        return upNextList(queued, auto, max, { showRequester });
    }
    const autoplayKey = (profileId, n) => autoplayKeyOf(player.upcoming(profileId, upNextCount(n)));

    return {
        upcoming, upNext, autoplayKey, onQueueChanged, queueChanged, saveSessions, restoreSessions,
        player, settingsOf, saveSettings, applyPreset, overlayKey, profileForKey, onStudioRequest, gateOf, gateFor, setManualVod, manualVodOf, setShuffle, submit, approve, deny, denyAll,
        removeRequest, decideById, clearQueue, banLink, importPlaylist, status, replyText, templateValues, boot, close, prepare, spotifyStatus, direct, mstore, resolver, signer, store,
        spotifyWeb: accounts, spotifyWebStatus, spotifyWebChanged, radio: rad,
        sourceLabels: SOURCE_LABEL,
    };
}

export default { createMusicService, isModRoles, SOURCE_OF, SOURCE_NAME };
