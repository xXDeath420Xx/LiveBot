import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.BOT_ENCRYPTION_KEY ||= 'cd'.repeat(32);
const { EncryptionService } = await import('../utils/encryption.js');
const { createPrizeStore, runSchedules, cleanSchedule, parseKeyLines, cleanPool, LINK_DAYS, WIPE_DAYS } = await import('../services/certifried-bot/giveaway-prizes.js');

/*
 * Wave H, gap #52: prize keys (encrypted, shown once to the winning account) and scheduled giveaways. An in-memory table stands in
 * for tokes_giveaway_prize_keys (the SQL is checked against MariaDB in tests/wave-h-db.test.js). Fake keys only.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
import { prizeDb as fakeDb } from './fixtures/wave-h-prize-db.js';
const enc = new EncryptionService({ BOT_ENCRYPTION_KEY: 'ab'.repeat(32) });

test('key lines: "label | key" or just the key; list names are checked', () => {
    assert.deepEqual(parseKeyLines('AAAA-1111\n\nLantern Hollow | BBBB-2222\n  CCCC  '), [{ label: '', key: 'AAAA-1111' }, { label: 'Lantern Hollow', key: 'BBBB-2222' }, { label: '', key: 'CCCC' }]);
    assert.equal(cleanPool(''), 'default');
    assert.equal(cleanPool('Steam Keys'), 'steam keys');
    assert.equal(cleanPool('bad;name'), null);
});

test('keys are stored encrypted, never listed, and shown once to the winning account only', async () => {
    let t = Date.parse('2026-11-23T12:00:00Z');
    const db = fakeDb();
    const p = createPrizeStore({ db, encryption: enc, now: () => t, rand: (() => { let n = 0; return () => `tok${String(++n).padStart(30, 'x')}`; })() });
    const add = await p.addKeys(4, 'default', 'Game one | FAKE-KEY-0001\nFAKE-KEY-0002');
    assert.equal(add.ok, true);
    assert.equal(add.added, 2);
    for (const r of db.rows) { assert.ok(!String(r.key_enc).includes('FAKE-KEY')); assert.equal(enc.decrypt(JSON.parse(r.key_enc)).startsWith('FAKE-KEY'), true); }
    const listed = JSON.stringify(await p.list(4));
    assert.ok(!listed.includes('FAKE-KEY') && !listed.includes('key_enc') && !listed.includes('encryptedData'));
    assert.match(listed, /Game one/);

    const a = await p.assign(4, 'default', { giveawayId: 9, platform: 'twitch', userId: '123456', name: 'ann' });
    assert.equal(a.ok, true);
    assert.ok(!db.rows.some((r) => r.reveal_hash === a.token), 'only the hash of the link is stored');
    assert.equal((await p.peek(a.token)).winnerName, 'ann');
    assert.equal((await p.reveal(a.token, [])).error, 'not_winner');
    assert.equal((await p.reveal(a.token, [{ platform: 'kick', id: '123456' }])).error, 'not_winner', 'same id on another platform is not the winner');
    assert.equal((await p.reveal(a.token, [{ platform: 'twitch', id: '999' }])).error, 'not_winner');
    const r = await p.reveal(a.token, [{ platform: 'twitch', id: '123456' }]);
    assert.deepEqual([r.ok, r.key, r.label], [true, 'FAKE-KEY-0001', 'Game one']);
    assert.equal((await p.reveal(a.token, [{ platform: 'twitch', id: '123456' }])).error, 'already', 'a key is shown once');
    assert.equal((await p.reveal('x'.repeat(30), [{ platform: 'twitch', id: '123456' }])).error, 'not_found');

    // The removal of a given-out key is refused; a waiting one can go.
    assert.equal((await p.remove(4, db.rows[0].id)).ok, false);
    // Wipe after WIPE_DAYS.
    t += (WIPE_DAYS + 1) * 86_400_000;
    const sw = await p.sweep();
    assert.equal(sw.wiped, 1);
    assert.equal(db.rows[0].key_enc, null);
});

test('an unopened prize goes back to its list after the link expires; an empty list gives nothing', async () => {
    let t = Date.parse('2026-11-23T12:00:00Z');
    const db = fakeDb();
    const p = createPrizeStore({ db, encryption: enc, now: () => t });
    await p.addKeys(4, 'default', 'FAKE-1');
    const a = await p.assign(4, 'default', { giveawayId: 1, platform: 'kick', userId: '55', name: 'bo' });
    assert.equal((await p.assign(4, 'default', { giveawayId: 2, platform: 'kick', userId: '56', name: 'cy' })).error, 'no_keys');
    t += (LINK_DAYS + 1) * 86_400_000;
    assert.equal((await p.reveal(a.token, [{ platform: 'kick', id: '55' }])).error, 'expired');
    assert.equal((await p.sweep()).returned, 1);
    assert.equal(await p.readyCount(4, 'default'), 1);
    assert.equal((await p.assign(4, 'default', { platform: 'youtube', userId: 'UCx', name: 'yt' })).error, 'bad_winner', 'YouTube winners get no keys through this path');
});

test('schedules: cleaned, opened only while live with keys, drawn after the window, winner gets the link', async () => {
    assert.equal(cleanSchedule({}).ok, false);
    const v = cleanSchedule({ title: 'Nightly key', keyword: '!Join', everyHours: 9999, openMinutes: 0, rules: { mode: 'number', claimSeconds: 60 } });
    assert.equal(v.ok, true);
    assert.deepEqual([v.value.keyword, v.value.everyHours, v.value.openMinutes, v.value.rules.mode, v.value.rules.claimSeconds, v.value.enabled], ['join', 720, 1, 'keyword', 0, false]);

    let t = Date.parse('2026-11-23T12:00:00Z');
    const s = { id: 1, channelRowId: 4, title: 'Nightly key', keyword: 'join', pool: 'default', rules: {}, everyHours: 24, openMinutes: 10, onlyLive: true, enabled: true,
        nextRunAt: new Date(t - 1000).toISOString(), lastRunAt: null, lastGiveawayId: null };
    const marks = [];
    const schedules = { due: async () => [s], mark: async (id, f) => { marks.push(f); Object.assign(s, f); } };
    let ready = 1; let live = false;
    const said = [];
    const G = { open: async () => ({ ok: true, id: 77 }), get: async () => ({ status: 'active' }), close: async () => ({ ok: true }), draw: async () => ({ ok: true, winner: { userId: '42', name: 'ann' } }) };
    const prizes = { readyCount: async () => ready, assign: async (ch, pool, w) => (w.userId === '42' ? { ok: true, token: 'T'.repeat(32) } : { ok: false }) };
    const deps = { schedules, prizes, giveaways: G, say: async (id, text) => said.push(text), isLive: async () => live, platformOf: async () => 'twitch', linkFor: (tk) => `https://example.test/prize/${tk}`, now: () => t };
    await runSchedules(deps);
    assert.match(s.lastResult, /not live/);
    live = true; s.nextRunAt = new Date(t - 1).toISOString(); ready = 0;
    await runSchedules(deps);
    assert.match(s.lastResult, /key list is empty/);
    ready = 1; s.nextRunAt = new Date(t - 1).toISOString();
    await runSchedules(deps);
    assert.equal(s.lastGiveawayId, 77);
    assert.match(said.at(-1), /Type !join to enter/);
    await runSchedules(deps);
    assert.equal(s.lastGiveawayId, 77, 'not drawn before the window ends');
    t += 11 * 60_000;
    await runSchedules(deps);
    assert.equal(s.lastGiveawayId, null);
    assert.match(said.at(-1), /@ann won Nightly key! Open https:\/\/example.test\/prize\/T+ signed in/);
    assert.ok(!said.join(' ').includes('FAKE'), 'chat never sees a key');
});

test('no key ever reaches a log line or the activity log in the prize code', () => {
    const src = fs.readFileSync(path.join(root, 'services/certifried-bot/giveaway-prizes.js'), 'utf8') + fs.readFileSync(path.join(root, 'dashboard/routes/studio-web-wave-h.js'), 'utf8');
    for (const m of src.matchAll(/logger\.\w+\(([^;]*)\);/g)) assert.ok(!/\bkey\b|r\.key|token/.test(m[1].replace(/'[^']*'/g, '')), `log call names a key or token: ${m[1].slice(0, 80)}`);
    for (const m of src.matchAll(/recordActivity\(\{([^;]*)\}\);/g)) assert.ok(!/\br\.key\b|a\.token|text:/.test(m[1]), 'activity entry carries a key');
});
