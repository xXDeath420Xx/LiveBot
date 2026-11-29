import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecentChat, compilePattern, matchLines, planActions, createSweeper, SWEEP_CAPS } from '../core/stream-bot/moderation/sweep.js';

/*
 * Wave B Sweep (gap #6; core/stream-bot/moderation/sweep.js): the look-back buffer, the preview, the run, keep sweeping, undo,
 * the YouTube caps and who is never touched. Every platform call is a fake: nothing is removed, timed out or banned anywhere real.
 */
let clock = 1_000_000;
const now = () => clock;
const U = (id, login, roles = []) => ({ id: String(id), login, name: login, roles });
const line = (platform, id, user, text, at = clock) => ({ platform, channelId: platform === 'twitch' ? '900' : platform === 'kick' ? '700' : 'UCx', messageId: `m${id}`, user, text, at });

function fakeMod() {
    const calls = [];
    return {
        calls,
        delete: async (pl, ch, id) => { calls.push(['delete', pl, id]); return { ok: true }; },
        timeout: async (pl, ch, u, s) => { calls.push(['timeout', pl, u.id, s]); return { ok: true }; },
        unban: async (pl, ch, uid) => { calls.push(['unban', pl, uid]); return { ok: true }; },
        blockTerm: async (p, t) => { calls.push(['block', t]); return { ok: true, id: 'term-1' }; },
        unblockTerm: async (p, id) => { calls.push(['unblock', id]); return { ok: true }; },
    };
}
function fakeLog() {
    const rows = [];
    return {
        rows,
        add: async (pid, row) => { rows.push({ id: rows.length + 1, profileId: pid, ...row, undo: row.undo, detail: row.detail, undoneAt: null }); return rows.length; },
        get: async (pid, id) => rows.find((r) => r.id === id && r.profileId === pid) || null,
        markUndone: async (pid, id, r) => { const x = rows.find((y) => y.id === id); x.undoneAt = new Date(clock).toISOString(); x.undoResult = r; },
        addUndo: async (pid, id, more) => { const x = rows.find((y) => y.id === id); x.undo.timeouts.push(...more); },
    };
}

test('the buffer keeps 10 minutes and a line cap per profile, in memory', () => {
    const r = createRecentChat({ maxPerProfile: 3, now });
    for (let i = 0; i < 5; i++) r.add(1, line('twitch', i, U(i, `v${i}`), `hello ${i}`));
    assert.equal(r.size(1), 3);
    clock += 11 * 60_000;
    assert.equal(r.since(1, 60_000).length, 0);
    assert.equal(r.size(2), 0);
});

test('patterns: plain words ignore case and look-alike letters; risky or empty patterns are refused', () => {
    const p = compilePattern('free followers');
    assert.ok(p.test('Get FREE followers now'));
    assert.ok(p.test('get fr3e f0ll0wers'));
    assert.equal(compilePattern('b[i1]gfollows?', { regex: true }).test('BIGFOLLOW dot com'), true);
    assert.equal(compilePattern('(a+)+$', { regex: true }).ok, false);
    assert.equal(compilePattern('.*', { regex: true }).ok, false);
    assert.equal(compilePattern('[', { regex: true }).ok, false);
    assert.equal(compilePattern('x').ok, false);
});

test('who is never swept, and who the settings leave alone', async () => {
    const p = compilePattern('spam');
    const lines = [
        line('twitch', 1, U(1, 'boss', ['broadcaster']), 'spam'), line('twitch', 2, U(2, 'mod1', ['moderator']), 'spam'),
        line('twitch', 3, U(3, 'vip1', ['vip']), 'spam'), line('twitch', 4, U(4, 'sub1', ['subscriber']), 'spam'),
        line('twitch', 5, U(5, 'trusty'), 'spam'), line('twitch', 6, U(6, 'regular'), 'spam'), line('twitch', 7, U(7, 'bot1'), 'spam'),
        line('twitch', 8, U(8, 'other'), 'fine'),
    ];
    const m = await matchLines({ lines, pattern: p, exclude: { vip: true, sub: true, trusted: true, watchMinutes: 60 },
        isTrusted: (pl, u) => u.login === 'trusty', watchMinutes: async (pl, id) => (id === '6' ? 300 : 0) });
    assert.deepEqual(m.hits.map((l) => l.user.login), ['bot1']);
    assert.deepEqual(m.skipped, { mod: 2, vip: 1, sub: 1, trusted: 1, watch: 1 });
    const loose = await matchLines({ lines, pattern: p, exclude: {} });
    assert.deepEqual(loose.hits.map((l) => l.user.login), ['vip1', 'sub1', 'trusty', 'regular', 'bot1'], 'moderators and the broadcaster stay out even then');
});

test('plan: one timeout per viewer; YouTube capped (quota); the total capped', () => {
    const hits = [line('twitch', 1, U(1, 'a'), 'x'), line('twitch', 2, U(1, 'a'), 'x'), line('kick', 3, U(2, 'b'), 'x')];
    const t = planActions({ hits, action: 'timeout', seconds: 30 });
    assert.equal(t.timeouts.length, 2);
    assert.equal(t.deletes.length, 0);
    const yt = Array.from({ length: 40 }, (_, i) => line('youtube', i, U(`yt${i}`, `y${i}`), 'x'));
    const d = planActions({ hits: yt, action: 'delete' });
    assert.equal(d.deletes.length, SWEEP_CAPS.youtubeDeletes);
    assert.equal(d.capped, true);
    assert.equal(planActions({ hits: yt, action: 'timeout' }).timeouts.length, SWEEP_CAPS.youtubeTimeouts);
    assert.equal(planActions({ hits: yt.slice(0, 5), action: 'delete', caps: { total: 2, youtubeDeletes: 99, youtubeTimeouts: 9 } }).deletes.length, 2);
});

test('preview changes nothing; run acts, logs the undo, adds the blocked term; undo lifts timeouts and removes the term', async () => {
    clock = 5_000_000;
    const recent = createRecentChat({ now });
    const mod = fakeMod();
    const log = fakeLog();
    const s = createSweeper({ recent, mod, log, now });
    const profile = { id: 9, settings: {} };
    recent.add(9, line('twitch', 1, U(11, 'spammer1'), 'buy cheap viewers here'));
    recent.add(9, line('kick', 2, U(12, 'spammer2'), 'CHEAP VIEWERS'));
    recent.add(9, line('youtube', 3, U('UCyt', 'ytguy'), 'cheap viewers!!'));
    recent.add(9, line('twitch', 4, U(13, 'friend'), 'hi all'));
    const pv = await s.preview(profile, { pattern: 'cheap viewers', lookbackSeconds: 60 });
    assert.equal(pv.lines, 3);
    assert.equal(pv.viewers, 3);
    assert.equal(mod.calls.length, 0, 'the preview acted on nothing');
    const r = await s.run(profile, { pattern: 'cheap viewers', lookbackSeconds: 60, action: 'timeout', seconds: 120, blockTerm: true, blockMinutes: 30, actor: 'tester' });
    assert.equal(r.ok, true);
    assert.equal(r.timedOut, 3);
    assert.deepEqual(mod.calls.map((c) => c[0]).sort(), ['block', 'timeout', 'timeout', 'timeout']);
    assert.equal(log.rows[0].kind, 'sweep');
    assert.equal(log.rows[0].undo.timeouts.length, 2, 'YouTube timeouts end on their own; Twitch and Kick can be lifted');
    assert.ok(log.rows[0].expiresAt instanceof Date, 'the blocked term expires');
    const again = await s.preview(profile, { pattern: 'cheap viewers' });
    assert.equal(again.lines, 0, 'swept lines are not matched twice');
    mod.calls.length = 0;
    const u = await s.undo(profile, r.id);
    assert.equal(u.ok, true);
    assert.equal(u.lifted, 2);
    assert.equal(u.termRemoved, true);
    assert.deepEqual(mod.calls.map((c) => c[0]).sort(), ['unban', 'unban', 'unblock']);
    assert.equal((await s.undo(profile, r.id)).ok, false, 'only once');
    assert.equal((await s.undo({ id: 10 }, r.id)).ok, false, 'another profile cannot undo it');
});

test('keep sweeping: new matching lines get the same action until the window ends', async () => {
    clock = 9_000_000;
    const recent = createRecentChat({ now });
    const mod = fakeMod();
    const log = fakeLog();
    const s = createSweeper({ recent, mod, log, now });
    const profile = { id: 3, settings: {} };
    const r = await s.run(profile, { pattern: 'raid spam', action: 'delete', keepSeconds: 30 });
    assert.equal(r.matched, 0);
    assert.equal(s.active(3).length, 1);
    const hit = await s.onChat(profile, line('twitch', 50, U(50, 'late'), 'raid spam again'));
    assert.equal(hit.deleted, 1);
    assert.equal(await s.onChat(profile, line('twitch', 51, U(51, 'ok'), 'nice stream')), null);
    clock += 31_000;
    assert.equal(await s.onChat(profile, line('twitch', 52, U(52, 'later'), 'raid spam')), null, 'the window ended');
    assert.equal(s.active(3).length, 0);
});
