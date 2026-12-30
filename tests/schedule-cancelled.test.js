/*
 * The automatic update of a posted Twitch schedule (LIVE-15, 29 December 2026). It did not load what was planned before, nor how the
 * pictures alternate, so a cancelled stream just disappeared and "Rotate" always showed the first picture.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
process.env.LOG_LEVEL ||= 'error';
process.env.TWITCH_CLIENT_ID ||= 'test'; process.env.TWITCH_CLIENT_SECRET ||= 'test';
const { default: pool } = await import('../utils/db.js');
const { default: axios } = await import('axios');
const { default: Schedules } = await import('../core/twitch-schedule-manager.js');

const G = '100000000000000001', C = '100000000000000011', DAY = 86_400_000;
const at = (days) => new Date(Date.now() + days * DAY).toISOString();
const seg = (id, days, more = {}) => ({ id, title: `Stream ${id}`, start_time: at(days), end_time: at(days + 0.1), category: null, canceled_until: null, ...more });

/** One saved schedule in a database that gives back only the columns a query names; run(listed) is one automatic update. */
function saved(row) {
    const full = { id: 1, guild_id: G, streamer_id: 1, discord_channel_id: C, schedule_source: 'twitch', layout: 'month', last_message_id: '9', schedule_hash: null, change_detected_at: null, platform_user_id: '501', username: 'alice', background_rotation: 'fixed', ...row };
    const q = async (sql, p = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (/FROM twitch_schedule_sync_config tss/.test(s)) return [[Object.fromEntries(s.match(/^SELECT (.*?) FROM/)[1].split(', ').map((c) => c.split('.').pop().trim()).map((c) => [c, full[c] ?? null]))]];
        if (/^UPDATE twitch_schedule_sync_config SET change_detected_at = NOW\(\)/.test(s)) Object.assign(full, { change_detected_at: new Date(Date.now() - 3600_000), schedule_hash: p[0] });
        if (/previous_segments_json = \?/.test(s)) Object.assign(full, { schedule_hash: p[0], last_message_id: p[1], previous_segments_json: p[2], change_detected_at: null });
        return [/^SELECT/.test(s) ? [] : { affectedRows: 1 }];
    };
    pool.execute = q; pool.query = q;
    axios.post = async () => ({ data: { access_token: 'test', expires_in: 3600 } });
    const channel = { id: C, guildId: G, isTextBased: () => true };
    const manager = new Schedules({ isDefaultBot: true, token: 'x', channels: { fetch: async () => channel } });
    const drawn = [];
    manager.buildScheduleImage = async (config, data, cancelled) => { drawn.push({ config, streams: data.segments.map((s) => s.id), cancelled: cancelled.map((s) => s.id) }); return null; };
    manager.writeScheduleMessage = async () => '9';
    return {
        full, drawn,
        async run(listed, { cursor = null } = {}) {
            axios.get = async () => ({ data: { data: { segments: listed }, pagination: cursor ? { cursor } : {} } });
            for (let i = 0; i < 2; i++) for (const s of await manager.getEnabledSyncs()) await manager.syncSchedule(s);   // sees the change, then posts it
            return drawn.at(-1);
        },
    };
}
const before = (...segments) => JSON.stringify(segments);

test('a stream that is cancelled is shown as cancelled', async () => {
    const s = saved({ previous_segments_json: before(seg('a', 1), seg('b', 2), seg('c', 3), seg('old', -1)) });
    const card = await s.run([seg('a', 1), seg('c', 3)]);
    assert.deepEqual([card.streams, card.cancelled], [['a', 'c'], ['b']]);
    assert.deepEqual(JSON.parse(s.full.previous_segments_json).map((x) => x.id), ['a', 'c']);
});

test('a stream that only fell off the end of Twitch\'s list is not cancelled', async () => {
    const s = saved({ previous_segments_json: before(seg('a', 1), seg('b', 2), seg('z', 30)) });
    const card = await s.run([seg('a', 1), seg('new', 1.5), seg('c', 20)], { cursor: 'more' });
    assert.deepEqual(card.cancelled, ['b'], 'b would be in the list; z is later than the last one listed');
});

test('one date of a recurring stream that was called off is cancelled too, and that alone updates the card', async () => {
    const s = saved({});
    const a = seg('a', 1), b = seg('b', 8);
    await s.run([a, b]);
    assert.equal(s.drawn.length, 1);
    await s.run([a, b]);
    assert.equal(s.drawn.length, 1, 'nothing changed');
    const card = await s.run([{ ...a, canceled_until: a.end_time }, b]);
    assert.deepEqual([s.drawn.length, card.streams, card.cancelled], [2, ['b'], ['a']]);
});

test('the pictures alternate in the automatic update as well', async () => {
    const s = saved({ background_rotation: 'random', template_bag: '[3,5]', last_template_id: 2 });
    const { config } = await s.run([seg('a', 1)]);
    assert.deepEqual([config.background_rotation, config.template_bag, config.last_template_id], ['random', '[3,5]', 2]);
});
