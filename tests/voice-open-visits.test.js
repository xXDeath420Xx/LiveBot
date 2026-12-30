/*
 * Time spent in voice survives a bot restart (core/voice-activity-manager.js, voice_open_visits): a visit is stored while
 * it goes on, so after a restart it carries on, or is recorded up to when the bot last saw it. The database is a small fake
 * that keeps the two tables; Discord is a few plain objects.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const pool = (await import('../utils/db.js')).default;
const { default: VoiceActivityManager } = await import('../core/voice-activity-manager.js');

const GUILD = '200000000000000001', USER = '100000000000000001', OTHER = '100000000000000002';
const A = '300000000000000001', B = '300000000000000002';
const MIN = 60_000;

let open, visits, noTable, mapped;
const execute = async (q, p = []) => {
    if (/voice_open_visits/.test(q)) {
        if (noTable) throw Object.assign(new Error('no such table'), { code: 'ER_NO_SUCH_TABLE' });
        const key = `${p[0]}_${p[1]}`;
        if (/^\s*INSERT/.test(q)) { open.set(key, { guild_id: p[0], user_id: p[1], channel_id: p[2], started_at: p[3], last_seen_at: p[4] }); return [{ affectedRows: 1 }]; }
        if (/^\s*DELETE/.test(q)) return [{ affectedRows: open.delete(key) ? 1 : 0 }];
        if (/^\s*UPDATE/.test(q)) { for (const r of open.values()) if (p[0].includes(r.guild_id)) r.last_seen_at = new Date(); return [{}]; }
        if (/IN \(\?\)/.test(q)) return [[...open.values()].filter((r) => p[0].includes(r.guild_id)).map((r) => ({ ...r }))];
        return [open.has(key) ? [{ ...open.get(key) }] : []];
    }
    if (/^\s*INSERT INTO voice_activity/.test(q)) { visits.push({ user: p[1], channel: p[2], joined: p[3].getTime(), left: p[4].getTime(), seconds: p[5] }); return [{ affectedRows: 1 }]; }
    if (/guild_bot_mapping|custom_bots/.test(q)) return [mapped];
    return [[]];
};
pool.execute = execute;
pool.query = execute;

test.beforeEach(() => { open = new Map(); visits = []; noTable = false; mapped = []; });

/** A server where `inVoice` = { userId: channelId }; members can be bots. */
function client(inVoice = {}, { bots = [], ready = false, isDefaultBot = false } = {}) {
    const states = new Map(Object.entries(inVoice).map(([id, channelId]) => [id, { id, channelId, member: { id, user: { bot: bots.includes(id) } } }]));
    const guild = { id: GUILD, voiceStates: { cache: states } };
    return { guild, isDefaultBot, isReady: () => ready, once() {}, users: { cache: new Map() }, guilds: { cache: new Map([[GUILD, guild]]) } };
}
const state = (id, channelId) => ({ channelId, guild: { id: GUILD }, member: { id, user: { bot: false } } });
const stored = (userId, channelId, startedAgo, seenAgo) => open.set(`${GUILD}_${userId}`, { guild_id: GUILD, user_id: userId, channel_id: channelId, started_at: new Date(Date.now() - startedAgo), last_seen_at: new Date(Date.now() - seenAgo) });
const about = (actual, minutes) => assert.ok(Math.abs(actual - minutes * 60) <= 2, `${actual} s is about ${minutes} min`);

test('a visit is stored while it goes on and recorded once when it ends', async () => {
    const m = new VoiceActivityManager(client());
    await m.handleVoiceStateUpdate(state(USER, null), state(USER, A));
    assert.equal(open.get(`${GUILD}_${USER}`).channel_id, A);
    m.activeSessions.get(`${GUILD}_${USER}`).joinedAt = new Date(Date.now() - 12 * MIN);
    await m.handleVoiceStateUpdate(state(USER, A), state(USER, B));
    assert.deepEqual(visits.map((v) => v.channel), [A]);
    about(visits[0].seconds, 12);
    assert.equal(open.get(`${GUILD}_${USER}`).channel_id, B, 'a move ends one visit and starts the next');
    await m.handleVoiceStateUpdate(state(USER, B), state(USER, null));
    assert.deepEqual(visits.map((v) => v.channel), [A, B]);
    assert.equal(open.size, 0);
});

test('a restart while people are in voice: the whole visit counts', async () => {
    stored(USER, A, 40 * MIN, 1 * MIN);
    const m = new VoiceActivityManager(client({ [USER]: A }));
    await m.restoreOpenVisits();
    assert.deepEqual(visits, [], 'nothing is cut in two');
    await m.handleVoiceStateUpdate(state(USER, A), state(USER, null));
    assert.equal(visits.length, 1);
    about(visits[0].seconds, 40);
});

test('who left or moved while the bot was away is recorded up to when it last saw them', async () => {
    stored(USER, A, 40 * MIN, 5 * MIN);
    stored(OTHER, A, 30 * MIN, 5 * MIN);
    const m = new VoiceActivityManager(client({ [OTHER]: B }));
    await m.restoreOpenVisits();
    about(visits.find((v) => v.user === USER).seconds, 35);
    about(visits.find((v) => v.user === OTHER).seconds, 25);
    assert.deepEqual([...open.values()].map((r) => [r.user_id, r.channel_id]), [[OTHER, B]], 'the new channel counts from now');
});

test('in voice without a stored visit: the rest counts from now; bots never do', async () => {
    const m = new VoiceActivityManager(client({ [USER]: A, [OTHER]: A }, { bots: [OTHER] }));
    await m.restoreOpenVisits();
    assert.deepEqual([...open.keys()], [`${GUILD}_${USER}`]);
    await m.handleVoiceStateUpdate(state(USER, A), state(USER, null));
    assert.equal(visits.length, 1);
});

test('the bot was away for half a day: the time between is not counted', async () => {
    stored(USER, A, 14 * 60 * MIN, 12 * 60 * MIN);
    const m = new VoiceActivityManager(client({ [USER]: A }));
    await m.restoreOpenVisits();
    about(visits[0].seconds, 120);
    assert.equal(open.get(`${GUILD}_${USER}`).channel_id, A, 'a new visit from now');
});

test('somebody leaves before the stored visits were picked up: recorded once', async () => {
    stored(USER, A, 20 * MIN, 0);
    const m = new VoiceActivityManager(client());
    const leaving = m.handleVoiceStateUpdate(state(USER, A), state(USER, null));
    await Promise.all([leaving, m.restoreOpenVisits()]);
    assert.equal(visits.length, 1);
    about(visits[0].seconds, 20);
    assert.equal(open.size, 0);
});

test('the main bot leaves a server with its own bot alone', async () => {
    stored(USER, A, 20 * MIN, 0);
    mapped = [{ bot_id: '900000000000000001' }];
    const { invalidateGuildMappingCache } = await import('../utils/custom-bot-check.js');
    invalidateGuildMappingCache();
    const m = new VoiceActivityManager(client({ [USER]: A }, { isDefaultBot: true }));
    await m.restoreOpenVisits();
    assert.equal(m.activeSessions.size, 0);
    assert.equal(open.size, 1, 'its own bot picks the visit up');
    invalidateGuildMappingCache();
});

test('before migration 581 has run, visits count as they always did', async () => {
    noTable = true;
    const m = new VoiceActivityManager(client({ [USER]: A }));
    await m.restoreOpenVisits();
    await m.handleVoiceStateUpdate(state(OTHER, null), state(OTHER, A));
    await m.handleVoiceStateUpdate(state(OTHER, A), state(OTHER, null));
    assert.equal(visits.length, 1);
});
