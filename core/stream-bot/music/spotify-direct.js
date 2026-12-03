/*
 * Stream bot music: Spotify-direct. A streamer who linked Spotify (spotify_links, or the bot owner) can choose on the
 * Music page to play Spotify requests with real Spotify audio instead of the YouTube Music match.
 *
 *   go-librespot session ──FIFO──▶ streamTrack() (core/spotify-connect-manager.js, unchanged: 48 kHz WAV, end-of-track,
 *   fail-fast, bleed and preemption handling) ──▶ ffmpeg MP3 192k ──▶ a bounded buffer ──▶ the signed audio link ──▶ OBS player
 *
 * Sessions are the Discord bot's: getSessionForUser() picks the account (the owner's for the owner, the streamer's own
 * linked account otherwise; never the shared fallback for anyone else), and every song is acquired with
 * acquire(session, 'stream:<profile>', { owner: false }) and released when it ends. owner:false means a stream never
 * preempts anyone: when Discord voice holds the session, that song plays from the YouTube Music match instead, and the
 * Music page says so. The bot owner can still take the session back from a stream in Discord (the manager's own rule);
 * the stream then moves on and plays the next songs from YouTube Music for a while.
 *
 * Pause, resume and seek go to go-librespot as well as to the player, so the two stay in step. While nothing reads the
 * audio, at most bufferBytes are held and then the pipe is left to push back, exactly as Discord voice does; the reader
 * of the FIFO is never closed before go-librespot is paused (an EPIPE is what sent go-librespot into its busy loop).
 *
 *   createSpotifyDirect({ manager?, encode?, logger?, now?, limits? })
 *     .eligible(discordUserId) → { ok, why }                 linked (or the owner)
 *     .open({ profileId, discordUserId, item }) → { ok: true, live } | { ok: false, reason }
 *         reason: not_linked | not_spotify | busy | no_audio | suspended | error
 *     .suspend(profileId, why, ms) / .suspension(profileId) → { why, until } | null
 *   live: { account, attach(req, res), pause(), resume(), seek(ms), close(why), done (Promise<{ why, early, preempted }>), startedAt }
 *
 * Tested in tests/stream-bot-music-direct.test.js with a fake manager and encoder (no Spotify account is touched).
 */
import { spawn } from 'node:child_process';
import { PassThrough, Transform } from 'node:stream';

// 48 kHz, 16-bit, stereo WAV out of streamTrack (core/spotify-connect-manager.js)
export const WAV_BYTES_PER_SEC = 48_000 * 2 * 2;

/**
 * 2026-12-02: lets audio through at playback speed, leadMs ahead. Without it the OBS player pulled the song as fast as the
 * network allowed, go-librespot decoded it in seconds, and Spotify showed the song (and its progress) far ahead of what
 * was heard. The clock runs only between clockStart() and clockPause() / after clockResume(): before the player asks for the audio only
 * the lead goes through, and a pause does not bank time for a burst afterwards.
 *   createPacer({ bytesPerSec, leadMs, now, setTimer }) → Transform & { clockStart(), clockPause(), clockResume(), playedMs() }
 */
export function createPacer({ bytesPerSec = WAV_BYTES_PER_SEC, leadMs = 4000, now = () => Date.now(), setTimer = (fn, ms) => setTimeout(fn, ms) } = {}) {
    let banked = 0;          // ms of play time before the current run
    let runningSince = null; // when the clock last started (null: stopped)
    let sent = 0;            // bytes let through
    const playedMs = () => banked + (runningSince == null ? 0 : now() - runningSince);
    const t = new Transform({
        transform(chunk, enc, cb) {
            const go = () => {
                const allowedBytes = ((playedMs() + leadMs) / 1000) * bytesPerSec;
                if (sent + chunk.length <= allowedBytes || t.destroyed) { sent += chunk.length; cb(null, chunk); return; }
                // wait until the clock reaches this chunk (or poll while the clock is stopped)
                const wait = runningSince == null ? 200 : Math.max(5, Math.ceil(((sent + chunk.length) / bytesPerSec) * 1000 - leadMs - playedMs()));
                const h = setTimer(go, Math.min(wait, 1000));
                h?.unref?.();
            };
            go();
        },
    });
    // own names: a stream's pause() / resume() drive its flow and must not be replaced
    t.clockStart = () => { if (runningSince == null) runningSince = now(); };
    t.clockPause = () => { if (runningSince != null) { banked += now() - runningSince; runningSince = null; } };
    t.clockResume = t.clockStart;
    t.playedMs = playedMs;
    return t;
}

export const DIRECT_LIMITS = Object.freeze({
    bufferBytes: 30 * 24 * 1024,      // about 30 s of MP3 at 192 kbps held while nothing reads
    attachWaitMs: 20_000,             // the player must ask for the audio within this, or the song is closed
    leadMs: 10_000,                   // 2026-12-02: was 4 s; proxies on the way to OBS hold chunks back and 4 s ran dry
    minStartMs: 3_000,                // 2026-12-02: a start part-way below this starts the song at the top instead                    // 2026-12-02: audio let through ahead of playback (createPacer); Spotify's progress is this far ahead
    earlyEndSlackMs: 20_000,          // ending this much before the song's length, not by us: someone else took the account
    suspendMs: 30 * 60_000,           // then Spotify-direct rests for this long (YouTube Music meanwhile)
    // 2026-12-02: the stream comes first on the streamer's own account. Another app taking playback costs one song (it
    // carries on with the YouTube Music match) and the next song takes the account back; only when that happens
    // takebackMax times within takebackWindowMs does Spotify-direct rest for fightRestMs, so the two never cut each other off.
    takebackMax: 3,
    takebackWindowMs: 10 * 60_000,
    fightRestMs: 10 * 60_000,
});

const SP_TRACK = /^sp:([A-Za-z0-9]{22})$/;

/** The real encoder: 48 kHz WAV in, MP3 192k out (what every browser, OBS's included, plays as a live stream). */
export function ffmpegMp3() {
    const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'wav', '-i', 'pipe:0', '-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3', 'pipe:1'],
        { stdio: ['pipe', 'pipe', 'ignore'] });
    ff.on('error', () => {});
    return { stdin: ff.stdin, stdout: ff.stdout, kill: () => { try { ff.kill('SIGKILL'); } catch { /* gone */ } } };
}

export function createSpotifyDirect({ manager = null, encode = ffmpegMp3, logger = null, now = () => Date.now(), limits = {} } = {}) {
    const L = { ...DIRECT_LIMITS, ...limits };
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamMusic] ${msg}`, meta); } catch { /* ignore */ } };
    let loading = null;
    const mgr = () => (manager ? Promise.resolve(manager) : (loading ||= import('../../spotify-connect-manager.js').catch((e) => { loading = null; throw e; })));
    const suspended = new Map();   // profileId -> { why, until }

    async function eligible(discordUserId) {
        if (!discordUserId) return { ok: false, why: 'not_linked' };
        try {
            const m = await mgr();
            if (m.isOwnerUser(discordUserId)) return { ok: true, why: 'owner' };
            return (await m.isLinked(discordUserId)) ? { ok: true, why: 'linked' } : { ok: false, why: 'not_linked' };
        } catch { return { ok: false, why: 'error' }; }
    }

    function suspension(profileId) {
        const s = suspended.get(profileId);
        if (!s) return null;
        if (s.until <= now()) { suspended.delete(profileId); return null; }
        return s;
    }
    function suspend(profileId, why, ms = L.suspendMs) { suspended.set(profileId, { why, until: now() + ms }); }
    const taken = new Map();   // profileId -> times another app took the account (within takebackWindowMs)
    function noteTaken(profileId) {
        const list = (taken.get(profileId) || []).filter((t) => now() - t < L.takebackWindowMs);
        list.push(now());
        taken.set(profileId, list);
        if (list.length >= L.takebackMax) {
            taken.delete(profileId);
            suspend(profileId, 'Another Spotify app kept taking your account, so the stream leaves it alone for 10 minutes.', L.fightRestMs);
        }
    }

    async function open({ profileId, discordUserId, item, startMs = 0 }) {
        // 2026-12-02: start part-way (streamTrack loads it paused and seeks before any audio); under 3 s, from the top
        const asked = Math.max(0, Math.round(Number(startMs) || 0));
        const from = asked >= L.minStartMs ? asked : 0;
        const idMatch = String(item?.trackKey || '').match(SP_TRACK);
        if (!idMatch) return { ok: false, reason: 'not_spotify' };
        if (suspension(profileId)) return { ok: false, reason: 'suspended' };
        const el = await eligible(discordUserId);
        if (!el.ok) return { ok: false, reason: el.why === 'error' ? 'error' : 'not_linked' };
        let m;
        try { m = await mgr(); } catch { return { ok: false, reason: 'error' }; }
        const session = await m.getSessionForUser(discordUserId).catch(() => null);
        // getSessionForUser() falls back to the shared owner account when a linked user's own instance fails to start:
        // never play a streamer's requests on someone else's account.
        if (!session || (el.why === 'linked' && session.id === 'owner')) return { ok: false, reason: 'no_audio' };
        const holder = `stream:${profileId}`;
        // 2026-12-02: the song before this one may still be pausing go-librespot (a skip or "back" closes it a moment before
        // this opens). Let that pause land first, or it pauses THIS song at 0:00.
        if (session._directPause) await session._directPause;
        const gen = (session._directGen = (session._directGen || 0) + 1);   // newer songs on this session have a higher gen
        const mine = () => session._directGen === gen;
        let ended = null;
        let closing = false;
        let preempted = false;
        let finish = () => {};
        // 2026-12-02: takeover — the stream comes first on its streamer's own account (Discord holders are bumped)
        if (!m.acquire(session, holder, { owner: false, takeover: true, stopHolder: () => { preempted = true; finish('preempted'); } })) return { ok: false, reason: 'busy' };
        let wav;
        try { wav = await m.streamTrack(session, `spotify:track:${idMatch[1]}`, { positionMs: from }); } catch { wav = null; }
        if (!wav) { m.release(session, holder); return { ok: false, reason: preempted ? 'busy' : 'no_audio' }; }

        const enc = encode();
        wav.on('error', () => {});
        const pacer = createPacer({ leadMs: L.leadMs });   // real speed, so Spotify shows what the stream plays
        pacer.on('error', () => {});
        enc.stdin.on('error', () => {});
        wav.pipe(pacer).pipe(enc.stdin);
        const startedAt = now();
        const out = new PassThrough({ highWaterMark: L.bufferBytes });
        let consumer = null;
        let resolveDone;
        let endedEarly = false;
        const done = new Promise((r) => { resolveDone = r; });
        let attachTimer = null;

        // Encoder → bounded buffer. Above the cap, stop reading: the pipe pushes back to go-librespot, as with Discord voice.
        enc.stdout.on('data', (chunk) => { if (!out.write(chunk)) enc.stdout.pause(); });
        out.on('drain', () => enc.stdout.resume());
        enc.stdout.on('end', () => finish('ended'));
        enc.stdout.on('error', () => finish('encoder_error'));

        finish = (why) => {
            if (ended) return;
            ended = why;
            // The manager's owner preemption kills streamTrack's ffmpeg (our audio ends), moves the session to the new
            // holder and then calls our stopHolder (since H-760; before, it called the new holder's). Whichever arrives
            // first, another holder on the session is how a preemption shows.
            if (!preempted && session.busyGuildId && session.busyGuildId !== holder) preempted = true;
            const short = item.durationMs ? (now() - startedAt) < item.durationMs - from - L.earlyEndSlackMs : false;
            const early = !closing && (why !== 'ended' || short);
            endedEarly = early && !preempted;
            if (preempted) suspend(profileId, 'Your Spotify was taken for Discord.');
            else if (early) noteTaken(profileId);   // another app took playback: the next song takes it back
            try { out.end(); } catch { /* ignore */ }
            if (why === 'ended' && !closing) enc.kill();
            else if (preempted) {
                // The session is the owner's now and its FIFO has a new reader: never pause it from here, only retire ours.
                try { wav.destroy?.(); } catch { /* gone */ }
                enc.kill();
            } else {
                // Pause first, then retire the readers: go-librespot must never write into a pipe nobody reads (EPIPE).
                // only while no newer song has opened (its go-librespot play must not be paused by us); open() awaits this
                const paused = mine() ? Promise.resolve(m.pause(session)).catch(() => {}) : Promise.resolve();
                session._directPause = paused;
                paused.finally(() => {
                    if (session._directPause === paused) session._directPause = null;
                    setTimeout(() => { try { wav.destroy?.(); pacer.destroy(); } catch { /* gone */ } enc.kill(); }, 250);
                });
            }
            if (mine()) m.release(session, holder);   // a newer song holds it under the same name: never release that
            clearTimeout(attachTimer);
            resolveDone({ why, early, preempted });
        };

        attachTimer = setTimeout(() => {
            if (consumer) return;
            log('warn', 'the player never asked for the Spotify audio; closing it', { profileId });
            closing = true;
            finish('no_player');
        }, L.attachWaitMs);
        attachTimer.unref?.();

        const live = {
            account: session.id === 'owner' ? 'owner' : 'linked',
            startedAt,
            done,
            get ended() { return ended; },
            /** Where in the song this audio starts (ms): the player adds it to the OBS player's 0-based positions. */
            fromMs: from,
            /** Spotify stopped before the song's end, not by us: another app on the account took playback. */
            get early() { return endedEarly; },
            /** Stream to one player at a time; a newer request takes over (an MP3 stream can start mid-way). */
            attach(req, res) {
                pacer.clockStart();
                if (ended && !out.readableLength) { res.status(410).json({ ok: false, error: 'gone' }); return Promise.resolve(false); }
                if (consumer) { try { out.unpipe(consumer); consumer.end(); } catch { /* gone */ } }
                consumer = res;
                clearTimeout(attachTimer);
                res.status(200);
                res.setHeader('content-type', 'audio/mpeg');
                res.setHeader('cache-control', 'no-store');
                res.setHeader('accept-ranges', 'none');
                res.setHeader('x-accel-buffering', 'no');   // proxies pass it on as it comes (it arrives at playback speed)
                res.setHeader('x-content-type-options', 'nosniff');
                out.pipe(res);
                return new Promise((resolve) => res.on('close', () => {
                    if (consumer === res) { try { out.unpipe(res); } catch { /* ignore */ } consumer = null; }
                    resolve(true);
                }));
            },
            // Only while this song still holds the session: after a preemption it plays someone else's music.
            pause: () => { pacer.clockPause(); return session.busyGuildId === holder ? Promise.resolve(m.pause(session)).catch(() => {}) : Promise.resolve(); },
            resume: () => { pacer.clockResume(); return session.busyGuildId === holder ? Promise.resolve(m.resume(session)).catch(() => {}) : Promise.resolve(); },
            seek: (ms) => (session.busyGuildId === holder ? Promise.resolve(typeof m.seek === 'function' ? m.seek(session, Math.max(0, Math.round(ms))) : null).catch(() => {}) : Promise.resolve()),
            close(why = 'closed') { if (!ended) { closing = true; finish(why); } return done; },
        };
        return { ok: true, live };
    }

    return { eligible, open, suspend, suspension, _suspended: suspended, _taken: taken };
}

export default { createSpotifyDirect, ffmpegMp3, DIRECT_LIMITS };
