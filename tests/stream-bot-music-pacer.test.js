import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createPacer, WAV_BYTES_PER_SEC, createSpotifyDirect } from '../core/stream-bot/music/spotify-direct.js';

/*
 * 2026-12-02: Spotify-direct at playback speed. The OBS player read the audio as fast as it could, so go-librespot played a
 * whole song in seconds: the Spotify app showed the wrong song and progress, and the song looked "taken" 4 s in.
 */
const tick = () => new Promise((r) => setImmediate(r));
function clock() {
    const c = { t: 0, timers: [] };
    c.now = () => c.t;
    c.setTimer = (fn, ms) => { c.timers.push({ at: c.t + ms, fn }); return { unref() {} }; };
    c.advance = async (ms) => {
        const end = c.t + ms;
        for (;;) {
            c.timers.sort((a, b) => a.at - b.at);
            const next = c.timers[0];
            if (!next || next.at > end) break;
            c.timers.shift();
            c.t = next.at;
            next.fn();
            await tick();
        }
        c.t = end;
        await tick();
    };
    return c;
}
const SEC = WAV_BYTES_PER_SEC;

test('pacer: only the lead goes through before the player starts; then playback speed; a pause banks nothing', async () => {
    const c = clock();
    const p = createPacer({ leadMs: 4000, now: c.now, setTimer: c.setTimer });
    let got = 0;
    p.on('data', (b) => { got += b.length; });
    for (let i = 0; i < 60; i++) p.write(Buffer.alloc(SEC / 2));   // 30 s of audio offered at once
    await c.advance(10_000);
    assert.ok(got <= 4 * SEC, `before start: only the 4 s lead (${got / SEC} s)`);
    p.clockStart();
    await c.advance(10_000);
    const at10 = got / SEC;
    assert.ok(at10 >= 13.4 && at10 <= 14.01, `10 s after start: 10 s + the lead (${at10} s), not all 30`);
    p.clockPause();
    await c.advance(20_000);
    assert.equal(got / SEC, at10, 'nothing while paused');
    p.clockResume();
    await c.advance(5_000);
    const at15 = got / SEC;
    assert.ok(at15 >= 18.4 && at15 <= 19.01, `after resume: still playback speed, no burst (${at15} s)`);
    assert.ok(Math.abs(p.playedMs() - 15_000) < 5, 'its clock counts only playing time');
    p.destroy();
});

// 2026-12-02: "Play the last song again" left go-librespot paused at 0:00: the closing song's pause landed after the new play.
test('spotify-direct: a closing song\'s pause lands before the next song plays, and it never releases the next song', async () => {
    const order = [];
    const session = { id: 'owner', busyGuildId: null };
    let releaseSlowPause;
    const m = {
        isOwnerUser: () => true, isLinked: async () => true, getSessionForUser: async () => session,
        acquire(s, holder) { if (s.busyGuildId && s.busyGuildId !== holder) return false; s.busyGuildId = holder; return true; },
        release(s, holder) { if (s.busyGuildId === holder) s.busyGuildId = null; },
        streamTrack: async (s, uri) => { order.push(`play ${uri.slice(-1)}`); return new PassThrough(); },
        pause: () => { order.push('pause'); return new Promise((r) => { releaseSlowPause = () => { order.push('paused'); r(); }; }); },
        resume: async () => {}, seek: async () => {},
    };
    const encode = () => { const stdin = new PassThrough(); const stdout = new PassThrough(); stdin.pipe(stdout); return { stdin, stdout, kill() { stdout.end(); } }; };
    const d = createSpotifyDirect({ manager: m, encode, now: () => Date.now() });
    const item = (n) => ({ trackKey: `sp:${'A'.repeat(21)}${n}`, title: `Song ${n}`, durationMs: 200_000 });
    const a = await d.open({ profileId: 2, discordUserId: 'owner-1', item: item(1) });
    assert.equal(a.ok, true);
    a.live.close('back');                       // its pause is still on its way…
    const bOpen = d.open({ profileId: 2, discordUserId: 'owner-1', item: item(2) });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, ['play 1', 'pause'], 'the next song waits for the pause');
    releaseSlowPause();
    const b = await bOpen;
    assert.equal(b.ok, true);
    assert.deepEqual(order, ['play 1', 'pause', 'paused', 'play 2'], 'pause, then play: never the other way round');
    assert.equal(session.busyGuildId, 'stream:2', 'held by the new song');
    await new Promise((r) => setTimeout(r, 300));   // the old song retires its readers
    assert.equal(session.busyGuildId, 'stream:2', 'the old song did not release it');
    await b.live.close('done');
    releaseSlowPause?.();
});
