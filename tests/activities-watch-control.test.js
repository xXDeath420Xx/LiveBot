import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isStale, playerKey, correction } from '../frontend/activities/src/sync.js';
import { createWatchSessions } from '../core/activities/watch/sessions.js';

/*
 * Watch Together: the host keeps control of the player while a film plays (owner report 2026-11-21).
 *  - an older copy of the session arriving late (event stream, a control's answer and polled reads race) never undoes
 *    a newer pause, play or jump;
 *  - Space/K still pause after the volume or seek slider was touched (a focused slider used to swallow them);
 *  - the server's views carry the process boot so a restart's rev 0 is not mistaken for an old state;
 *  - only the bot process runs the sessions' clock and restore (cf-dashboard builds the same router).
 * The page itself (click the picture, full screen with the controls) is tests/activities-watch-ui.test.js.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('isStale: only an older rev of the same session and boot is ignored', () => {
    const cur = { id: 's1', boot: 'b1', rev: 7 };
    assert.equal(isStale({ id: 's1', boot: 'b1', rev: 6 }, cur), true, 'older copy');
    assert.equal(isStale({ id: 's1', boot: 'b1', rev: 7 }, cur), false, 'the same rev (a polled read) is fine');
    assert.equal(isStale({ id: 's1', boot: 'b1', rev: 8 }, cur), false, 'newer');
    assert.equal(isStale({ id: 's1', boot: 'b2', rev: 0 }, cur), false, 'after a restart revs start again');
    assert.equal(isStale({ id: 's2', boot: 'b1', rev: 0 }, cur), false, 'a new session');
    assert.equal(isStale(null, cur), false);
    assert.equal(isStale({ id: 's1', rev: 1 }, { id: 's1', rev: 9 }), false, 'a server without boots: never ignored (its revs restart after a restart)');
    assert.equal(isStale({ id: 's1', boot: 'b1', rev: 1 }, null), false, 'nothing shown yet');
});

test('a late older state cannot re-start a film the host paused', () => {
    // The host pauses (rev 5 from the control answer); the event for rev 4 (still playing) arrives afterwards.
    let shown = null;
    const apply = (st) => { if (!isStale(st, shown)) shown = st; };
    apply({ id: 's', boot: 'b', rev: 5, playback: { paused: true, position: 30, at: 1000 } });
    apply({ id: 's', boot: 'b', rev: 4, playback: { paused: false, position: 29, at: 0 } });
    assert.equal(shown.playback.paused, true);
    // and the player is steered to stay paused, not played
    assert.deepEqual(correction({ current: 30, target: 30, paused: shown.playback.paused }), { seek: null, rate: 1 });
});

test('playerKey: Space and K work after a slider was touched; typing places keep their keys', () => {
    const range = { tagName: 'INPUT', type: 'range' };
    assert.equal(playerKey(' ', range), 'toggle', 'Space on the focused volume/seek slider');
    assert.equal(playerKey('k', range), 'toggle');
    assert.equal(playerKey('ArrowRight', range), null, 'arrows stay the slider\'s own (volume, fine seek)');
    assert.equal(playerKey(' ', { tagName: 'BODY' }), 'toggle');
    assert.equal(playerKey(' ', { tagName: 'BUTTON' }), 'toggle');
    assert.equal(playerKey('ArrowRight', { tagName: 'BODY' }), 'forward');
    assert.equal(playerKey('ArrowLeft', { tagName: 'DIV' }), 'back');
    assert.equal(playerKey(' ', { tagName: 'INPUT', type: 'search' }), null, 'the library search');
    assert.equal(playerKey('k', { tagName: 'INPUT', type: 'search' }), null);
    assert.equal(playerKey(' ', { tagName: 'SELECT' }), null);
    assert.equal(playerKey(' ', { tagName: 'TEXTAREA' }), null);
    assert.equal(playerKey(' ', { tagName: 'DIV', isContentEditable: true }), null);
    assert.equal(playerKey('a', { tagName: 'BODY' }), null);
});

test('session views carry the boot and a rev that grows with every change', async () => {
    let t = 1_000_000;
    const cfg = { watch: { maxSessions: 2, maxViewers: 10, maxBitrateKbps: 6000, idleEndSec: 120, hostHandoverSec: 60 } };
    const media = { startPlayback: async () => ({ playSessionId: 'p', path: '/videos/x/master.m3u8', runtimeSec: 100, remux: true }), stopPlayback: async () => {} };
    const a = createWatchSessions({ cfg, media, now: () => t });
    const b = createWatchSessions({ cfg, media, now: () => t });
    const s = a.open({ instanceId: 'i1', guildId: 'g', channelId: 'c', user: { id: 'u1', name: 'Ash' } });
    const events = [];
    a.join(s, { id: 'u1', name: 'Ash' }, (type, data) => events.push(data));
    await a.play(s, { item: { id: 'it', name: 'Film', type: 'Movie', audio: [], subtitles: [], runtimeSec: 100 } });
    t += 5000;
    const paused = await a.control(s, { action: 'pause' });
    assert.ok(paused.boot && typeof paused.boot === 'string');
    assert.notEqual(paused.boot, b.view(b.open({ instanceId: 'i2', guildId: 'g', channelId: 'c', user: { id: 'u1', name: 'Ash' } })).boot, 'each process has its own boot');
    const revs = events.map((e) => e.rev);
    assert.deepEqual(revs, [...revs].sort((x, y) => x - y), 'events go out in rev order');
    assert.equal(paused.rev, revs.at(-1), 'the control answer is the newest state');
    assert.equal(isStale(events[events.length - 2], paused), true, 'the event before the pause is older than its answer');
});

test('only the bot process restores sessions and runs their clock (cf-dashboard builds the same router)', () => {
    const src = fs.readFileSync(path.join(root, 'dashboard/routes/activities/index.js'), 'utf8');
    assert.match(src, /const ownsSessions = runsSingletonJobs\(\);/);
    assert.match(src, /if \(!sessions && ownsSessions\) \{\s*setWatchSessions\(watch\);\s*watch\.restore\(\)/);
    assert.match(src, /if \(startTicker && ownsSessions\) setInterval\(/);
});

test('the page applies the stale check, the key rule, the picture click and a full screen with controls', () => {
    const src = fs.readFileSync(path.join(root, 'frontend/activities/src/watch.js'), 'utf8');
    assert.match(src, /if \(isStale\(st, state\)\) return;/);
    assert.match(src, /playerKey\(e\.key, e\.target \|\| \{\}\)/);
    assert.match(src, /video\.addEventListener\('click'/);
    assert.match(src, /playerEl\.requestFullscreen/);
    assert.doesNotMatch(src, /stage\.requestFullscreen/, 'the picture alone is never the full-screen element');
});
