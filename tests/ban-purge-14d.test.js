// H-879: a staff Ban on a detection card removes the member's last 14 days of messages: Discord's 7 days
// with the ban, the rest by id from message_logs (and, for unlogged channels, by reading the channel).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { snowflakeMs, snowflakeAt, purgeWindow, planPurge, purgeAfterBan, BAN_DELETE_SECONDS, BULK_LIMIT_MS } from '../core/ban-purge.js';

const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const at = (daysAgo) => snowflakeAt(NOW - daysAgo * DAY);

test('snowflakes round-trip to the millisecond range they name', () => {
    const ms = NOW - 3 * DAY;
    assert.ok(Math.abs(snowflakeMs(snowflakeAt(ms)) - ms) < 1);
    assert.equal(snowflakeMs('1582755234826944534') > Date.UTC(2026, 11, 16), true);
});

test('the window starts where the ban stopped and ends inside the bulk-delete limit', () => {
    const w = purgeWindow(NOW, BAN_DELETE_SECONDS);
    assert.equal(BAN_DELETE_SECONDS, 604800, "Discord's maximum");
    assert.ok(w.to > NOW - 7 * DAY && w.to <= NOW - 7 * DAY + 60000);
    assert.equal(w.from, NOW - BULK_LIMIT_MS);
    assert.ok(NOW - w.from < 14 * DAY);
    const hour = purgeWindow(NOW, 3600);
    assert.ok(hour.to > NOW - 3600000);
});

test('planPurge keeps days 7-14, drops newer, older and repeated messages', () => {
    const w = purgeWindow(NOW, BAN_DELETE_SECONDS);
    const plan = planPurge([
        { channel_id: 'a', message_id: at(8) }, { channel_id: 'a', message_id: at(13) },
        { channel_id: 'b', message_id: at(10) }, { channel_id: 'a', message_id: at(8) },
        { channel_id: 'a', message_id: at(2) },     // the ban already deleted it
        { channel_id: 'c', message_id: at(15) },    // past the bulk-delete limit
    ], w);
    assert.deepEqual([...plan.keys()].sort(), ['a', 'b']);
    assert.equal(plan.get('a').length, 2);
});

function fakeChannel(id, history = []) {
    const calls = { bulk: [], single: [] };
    return {
        id, calls,
        bulkDelete: async (ids) => { calls.bulk.push([...ids]); return { size: ids.length }; },
        messages: {
            delete: async (mid) => { calls.single.push(mid); },
            fetch: async ({ before }) => {
                const b = snowflakeMs(before);
                const page = history.filter(m => m.createdTimestamp < b).sort((x, y) => y.createdTimestamp - x.createdTimestamp).slice(0, 100);
                return { size: page.length, values: () => page.values() };
            },
        },
    };
}

test('logged messages are deleted by id: bulk for several, single for one; unlogged channels are read', async () => {
    const [a, b, gap] = ['400000000000000001', '400000000000000002', '400000000000000003'];
    const chA = fakeChannel(a), chB = fakeChannel(b);
    const mine = { id: at(9), createdTimestamp: NOW - 9 * DAY, author: { id: 'u1' } };
    const theirs = { id: at(9.5), createdTimestamp: NOW - 9.5 * DAY, author: { id: 'u2' } };
    const tooNew = { id: at(3), createdTimestamp: NOW - 3 * DAY, author: { id: 'u1' } };
    const chGap = fakeChannel(gap, [mine, theirs, tooNew]);
    const channels = new Map([[a, chA], [b, chB], [gap, chGap]]);
    const guild = { id: 'g1', channels: { fetch: async (id) => channels.get(id) ?? null } };
    const db = {
        async execute(sql) {
            if (/FROM message_logs/.test(sql)) return [[
                { channel_id: a, message_id: at(8) }, { channel_id: a, message_id: at(12) }, { channel_id: b, message_id: at(10) },
                { channel_id: a, message_id: at(1) },
            ]];
            if (/FROM message_stats/.test(sql)) return [[{ channel_id: a }, { channel_id: gap }]];
            throw new Error('unexpected ' + sql);
        },
    };
    const r = await purgeAfterBan(guild, 'u1', { now: NOW, db });
    assert.equal(chA.calls.bulk.length, 1);
    assert.equal(chA.calls.bulk[0].length, 2, 'the 1-day-old message was left to the ban');
    assert.deepEqual(chB.calls.single, [at(10)]);
    assert.deepEqual(chGap.calls.single, [mine.id], 'only their message, only inside the window');
    assert.deepEqual(r, { deleted: 4, channels: 3, scanned: 1 });
});

test('every staff Ban path asks for 7 days and purges the rest; automatic bans are unchanged', () => {
    const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
    const full = /deleteMessageSeconds: BAN_DELETE_SECONDS[\s\S]{0,200}purgeAfterBanInBackground\(/;
    for (const p of ['core/message-threats.js', 'interactions/buttons/word_filter.js', 'core/selfbot-detection-manager.js',
        'core/raid-detection-manager.js', 'core/alt-detection.js', 'core/nsfw-protection.js']) assert.match(read(p), full, p);
    for (const p of ['core/avatar-protection.js', 'core/name-filters.js', 'core/nsfw-protection.js'])
        assert.match(read(p), /if \(decision === 'ban'\) purgeAfterBanInBackground\(guild, id, \{ nativeSeconds: 3600 \}\)/, p);
    // The automatic enforcement ban still deletes only the last hour.
    assert.match(read('core/message-threats.js'), /guild\.members\.ban\(user\.id, \{ deleteMessageSeconds: DELETE_SECONDS,/);
    assert.match(read('interactions/buttons/message_threats.js'), /last 14 days are being removed/);
});
