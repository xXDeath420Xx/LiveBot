import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * A subscription created while the streamer is live is announced at once, not on the Stream Check Scheduler's next
 * pass of its bot (core/feeds/announce-now.js). Incident 2026-11-29 (ledger 7374:1795925602): moonfern369 went live
 * 04:13:22, the EventSub push at 04:13:42 read her subscriptions and posted the one server that had her (0.4 s),
 * that server's auto-track subscribed her at 04:13:53 in a cf-bots worker, and that server's post waited for the scheduler pass of
 * that server's bot at 04:16:06 (send_ms 144732). Stubbed pool: no query reaches MariaDB, nothing reaches Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // stream-manager's imports want one (no secret is decrypted here)
const { default: pool } = await import('../utils/db.js');
const presence = (await import('../events/presenceUpdate.js')).default;
const announce = await import('../core/feeds/announce-now.js');
const { onlyGuilds } = await import('../core/feeds/fanout.js');
const { receiveForTest } = await import('../core/cache-bus.js');
const { ActivityType } = await import('discord.js');

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// ── a tiny in-memory database: just what Twitch auto-track reads and writes ──
const db = { streamers: [], subs: [], autoTrack: [], smSubs: [], mapping: [] };
let nextId = 9000;
const flat = (q) => String(q).replace(/\s+/g, ' ').trim();
const streamerById = (id) => db.streamers.find(s => s.streamer_id === id) || {};
function answer(q, p = []) {
    const s = flat(q);
    if (/^SELECT \* FROM guild_streamer_auto_track WHERE guild_id = \?/.test(s)) return [db.autoTrack.filter(c => c.guild_id === p[0])];
    // stream-manager: the go-live read (loadStreamContext) and the owner lookup of checkStreamerNow
    if (/^SELECT sub\.subscription_id, sub\.guild_id, .* FROM subscriptions sub JOIN streamers s ON sub\.streamer_id = s\.streamer_id LEFT JOIN guild_config/.test(s)) {
        const ids = (p[p.length - 1] || []).map(String);
        return [db.smSubs.filter(x => ids.includes(String(x.streamer_id))).map(x => ({ ...x }))];
    }
    if (/^SELECT guild_id, bot_id FROM guild_bot_mapping WHERE guild_id IN \(\?\)/.test(s)) return [db.mapping.filter(m => p[0].includes(m.guild_id))];
    if (/^SELECT (platform_user_id|streamer_id) FROM streamers WHERE platform = \? AND LOWER\(username\) = \?/.test(s)) {
        return [db.streamers.filter(r => r.platform === p[0] && r.username.toLowerCase() === p[1])];
    }
    if (/^SELECT sub\.subscription_id FROM subscriptions sub JOIN streamers s .* s\.discord_user_id = \?/.test(s)) {
        return [db.subs.filter(x => x.guild_id === p[0] && streamerById(x.streamer_id).discord_user_id === p[1])];
    }
    if (/^SELECT sub\.subscription_id FROM subscriptions sub JOIN streamers s .* LOWER\(s\.username\) = \?/.test(s)) {
        return [db.subs.filter(x => x.guild_id === p[0] && streamerById(x.streamer_id).username?.toLowerCase() === p[1])];
    }
    if (/^INSERT INTO subscriptions \(guild_id, streamer_id, announcement_channel_id/.test(s)) {
        db.subs.push({ subscription_id: nextId++, guild_id: p[0], streamer_id: p[1], announcement_channel_id: p[2] });
        return [{ insertId: nextId, affectedRows: 1 }];
    }
    if (/^(INSERT|UPDATE)/.test(s)) return [{ affectedRows: 1 }];
    return [[]];
}
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
pool.execute = async (q, p) => answer(q, p);
pool.query = async (q, p) => answer(q, p);
pool.getConnection = async () => ({ query: async (q, p) => answer(q, p), execute: async (q, p) => answer(q, p), release() {} });
after(async () => { announce._resetForTest(); Object.assign(pool, real); await pool.end().catch(() => {}); });

const MAPLE = '100000000000020005', CH = '905558403869310988', LIVE_ROLE = '889553268441612308';
const SID = 7374, LOGIN = 'moonfern369';
function member(id) {
    return { id, user: { id, tag: `u${id}`, bot: false }, roles: { cache: { has: () => false }, add: async () => {} } };
}
function guild(id, members) {
    return {
        id, memberCount: members.length,
        members: { cache: new Map(members.map(m => [m.id, m])), fetch: async (u) => members.find(m => m.id === u) || null },
        roles: { cache: new Map() },
    };
}
async function startsStreaming(g, m, login) {
    const client = { guilds: { cache: new Map([[g.id, g]]) }, isDefaultBot: false };
    await presence.execute(null, {
        guild: g, client, member: m, user: m.user, status: 'online',
        activities: [{ type: ActivityType.Streaming, name: 'Twitch', url: `https://www.twitch.tv/${login}` }],
    });
}
const until = async (cond, ms = 2000) => { const t0 = Date.now(); while (!cond() && Date.now() - t0 < ms) await new Promise(r => setTimeout(r, 5)); return cond(); };

test('the 2026-11-29 MAPLE timeline: auto-track after the push gets its own check at once (bot process)', async () => {
    announce._resetForTest();
    const checks = [];
    // The bot process: the push had already run and posted the other server; one server had no subscription then.
    announce.startAnnounceNowHandler(async (streamerId, guildIds) => { checks.push({ streamerId, guildIds, at: Date.now() }); }, { debounceMs: 10 });
    const uid = '570805266044420106';
    db.streamers.push({ streamer_id: SID, platform: 'twitch', platform_user_id: '168250288', username: LOGIN, discord_user_id: uid });
    db.autoTrack.push({ auto_id: 34, guild_id: MAPLE, role_id: null, announcement_channel_id: CH, live_role_id: LIVE_ROLE, min_level: 0, enabled: 1, delete_on_end: 0, edit_on_end: 1, grant_streamer_role: 0, track_youtube: 1, track_kick: 1 });
    const m = member(uid);
    const t0 = Date.now();
    await startsStreaming(guild(MAPLE, [m]), m, LOGIN);

    assert.equal(db.subs.filter(s => s.guild_id === MAPLE && s.streamer_id === SID).length, 1, 'auto-track created the subscription');
    // Before the fix nothing asked for a check: MAPLE waited for the scheduler pass of its bot (145 s that night).
    assert.ok(await until(() => checks.length > 0), 'a targeted check of the new subscription was asked for');
    assert.deepEqual(checks[0], { streamerId: String(SID), guildIds: [MAPLE], at: checks[0].at });
    assert.ok(checks[0].at - t0 < 2000, `checked within the debounce, not a scheduler cycle (${checks[0].at - t0} ms)`);

    // The member's status flapping (or the 30-min presence cooldown expiring) never posts twice: the subscription
    // exists, so auto-track stops before the request, and the queue would refuse a repeat anyway.
    await startsStreaming(guild(MAPLE, [m]), m, LOGIN);
    await new Promise(r => setTimeout(r, 40));
    assert.equal(checks.length, 1, 'one check per new subscription');
});

test('in a custom-bot worker the request goes over the cache bus, and only the bot process serves it', async () => {
    announce._resetForTest();
    const sent = [];
    announce._setPublishForTest((name, args) => { sent.push({ name, args }); return true; });
    assert.equal(announce.requestAnnounceNow(SID, ['100000000000020006', 'junk', MAPLE, MAPLE]), 'bus');
    assert.deepEqual(sent, [{ name: announce.BUS_NAME, args: [String(SID), ['100000000000020006', MAPLE]] }]);
    assert.equal(announce.requestAnnounceNow('x', [MAPLE]), 'invalid');
    assert.equal(announce.requestAnnounceNow(SID, []), 'invalid');
    announce._setPublishForTest(() => false);
    assert.equal(announce.requestAnnounceNow(SID, [MAPLE]), 'none', 'no bus: dropped, the scheduler posts as before');

    // A process that never started the handler (a worker, the dashboard) ignores the message.
    const msg = (o) => JSON.stringify({ o, n: announce.BUS_NAME, a: [String(SID), [MAPLE]] });
    assert.equal(receiveForTest(msg('worker-a')), 'unknown');
    // The bot process registered it: the worker's message lands in its queue.
    const checks = [];
    announce.startAnnounceNowHandler(async (s, g) => { checks.push([s, g]); }, { debounceMs: 5 });
    assert.equal(receiveForTest(msg('worker-b')), 'applied');
    assert.ok(await until(() => checks.length === 1));
    assert.deepEqual(checks, [[String(SID), [MAPLE]]]);
    assert.equal(announce.requestAnnounceNow(SID, ['1000000000000200070']), 'local', 'the bot process queues its own requests directly');
    assert.ok(await until(() => checks.length === 2));
    announce._resetForTest();
});

test('queue: merges, refuses repeats, caps, one check at a time, survives a failing check', async () => {
    let clock = 1_000_000;
    const timers = [];
    const runs = [];
    let active = 0, maxActive = 0;
    const q = announce.createAnnounceNowQueue({
        now: () => clock,
        setTimer: (fn) => { timers.push(fn); return { unref() {} }; },
        repeatGapMs: 600_000,
        maxPending: 2,
        run: async (s, g) => {
            active++; maxActive = Math.max(maxActive, active);
            await new Promise(r => setTimeout(r, 2));
            active--;
            runs.push([s, g]);
            if (s === '3') throw new Error('boom');
        },
    });
    assert.equal(q.request('1', ['100000000000020006']), 1);
    assert.equal(q.request('1', ['100000000000020005', '100000000000020006']), 1, 'cross-pollinated servers merge in; the repeat does not');
    assert.equal(q.request('2', ['100000000000020008']), 1);
    assert.equal(q.request('3', ['100000000000020004']), 0, 'queue full: left to the scheduler');
    assert.equal(timers.length, 1, 'one debounce timer');
    timers.shift()();
    await q.drain();
    assert.deepEqual(runs, [['1', ['100000000000020006', '100000000000020005']], ['2', ['100000000000020008']]]);
    assert.equal(maxActive, 1);

    assert.equal(q.request('1', ['100000000000020006']), 0, 'same streamer + server inside the gap: refused');
    clock += 600_000;
    assert.equal(q.request('1', ['100000000000020006']), 1, 'after the gap it may be asked again');
    assert.equal(q.request('3', ['100000000000020004']), 1);
    timers.shift()();
    await q.drain();
    assert.equal(q.stats.errors, 1, 'the failing check is counted');
    assert.deepEqual(runs.slice(2).map(r => r[0]), ['1', '3'], 'and the queue went on');
    assert.equal(q.stats.dropped, 1);
    assert.ok(q.stats.repeats >= 2);
});

test('queue: drain() on an empty queue does not stall later requests', async () => {
    const timers = [];
    const runs = [];
    const q = announce.createAnnounceNowQueue({
        setTimer: (fn) => { timers.push(fn); return { unref() {} }; },
        run: async (s, g) => { runs.push([s, g]); },
    });
    await q.drain();
    assert.equal(q.request('1', [MAPLE]), 1);
    assert.equal(timers.length, 1, 'the request schedules its debounce timer');
    timers.shift()();
    await q.drain();
    assert.deepEqual(runs, [['1', [MAPLE]]], 'and the request runs');
});

test('normalizeRequest takes at most MAX_GUILDS guild ids, cut before they are converted', () => {
    const many = Array.from({ length: 1000 }, (_, i) => String(900000000000000000n + BigInt(i)));
    const req = announce.normalizeRequest(SID, many);
    assert.equal(req.guildIds.length, announce.MAX_GUILDS);
    assert.deepEqual(req.guildIds, many.slice(0, announce.MAX_GUILDS));
});

test('checkStreamerNow can be limited to the new servers', () => {
    const subs = [{ guild_id: '100000000000020006', id: 1 }, { guild_id: MAPLE, id: 2 }, { guild_id: MAPLE, id: 3 }];
    assert.deepEqual(onlyGuilds(subs, [MAPLE]).map(s => s.id), [2, 3]);
    assert.equal(onlyGuilds(subs, null), subs, 'no list: every server, as for a push');
    assert.equal(onlyGuilds(subs, []), subs);
    assert.deepEqual(onlyGuilds(subs, new Set(['1'])), []);
});

test('checkStreamerNow({ guildIds }) checks only the new server, through the bot that owns it', async () => {
    const sm = await import('../core/stream-manager.js');
    const platformCache = (await import('../utils/platformCache.js')).default;
    // Live (primed cache): no network call, and no post, because these bots open no server. What is checked is which are asked for, by whom.
    platformCache.set('twitch', 'isLive', LOGIN, true);
    platformCache.set('twitch', 'getDetails', LOGIN, { title: 'x', started_at: new Date().toISOString() });
    const OTHER = '100000000000020006', MAPLE_BOT = '1576383029427830986', OTHER_BOT = '1440571406256439309';
    const opened = [];
    const bot = (botId, isDefaultBot = false) => ({ botId, isDefaultBot, guilds: { cache: new Map(), fetch: async (g) => { opened.push(`${botId}:${g}`); return null; } } });
    const clients = new Map([['default', bot(null, true)], [MAPLE_BOT, bot(MAPLE_BOT)], [OTHER_BOT, bot(OTHER_BOT)]]);
    const saved = global.botManager;
    global.botManager = { clients, allClientValues: () => [...clients.values()] };
    const row = (subscription_id, guild_id) => ({
        subscription_id, guild_id, sub_channel_id: CH, explicit_channel_id: CH, sub_role_id: null, override_nickname: null, override_avatar_url: null,
        post_as_streamer: null, team_subscription_id: null, delete_on_end: 0, edit_on_end: 1, custom_message: null, ping_role_id: null,
        streamer_id: SID, discord_user_id: '570805266044420106', username: LOGIN, platform: 'twitch', profile_image_url: null, platform_user_id: '168250288',
    });
    db.smSubs.push(row(7926, OTHER), row(8454, MAPLE));
    db.mapping.push({ guild_id: OTHER, bot_id: OTHER_BOT }, { guild_id: MAPLE, bot_id: MAPLE_BOT });
    try {
        await sm.checkStreamerNow(SID, { guildIds: [MAPLE] });
        assert.deepEqual(opened, [`${MAPLE_BOT}:${MAPLE}`], 'only the server with the new subscription, by its own bot');
        opened.length = 0;
        await sm.checkStreamerNow(SID);
        assert.deepEqual(opened.sort(), [`${OTHER_BOT}:${OTHER}`, `${MAPLE_BOT}:${MAPLE}`].sort(), 'a push still covers every server');
    } finally {
        global.botManager = saved;
        platformCache.invalidate('twitch', LOGIN);
    }
});

test('wiring: the scheduler serves the requests with a guild-scoped checkStreamerNow; auto-track asks after it subscribes', () => {
    const sched = read('jobs/stream-check-scheduler.js');
    assert.match(sched, /startAnnounceNowHandler\(async \(streamerId, guildIds\) => \{[\s\S]*?await checkStreamerNow\(streamerId, \{ guildIds \}\);/);
    assert.doesNotMatch(sched, /checkStreamerNow\(streamerId, \{[^}]*forceLive/, 'a Discord status is no proof of a live stream: Helix decides');
    const sm = read('core/stream-manager.js');
    assert.match(sm, /async function checkStreamerNow\(streamerId, \{ forceLive = false, guildIds = null \} = \{\}\)/);
    assert.match(sm, /const subscriptions = onlyGuilds\(loaded\.subscriptions, guildIds\);/);
    // the parameter must not be shadowed by a later `const guildIds` in the same block (TDZ: every push would throw)
    const body = sm.slice(sm.indexOf('async function checkStreamerNow('), sm.indexOf('async function resolveLiveState('));
    assert.doesNotMatch(body, /const guildIds\b/);
    const pu = read('events/presenceUpdate.js');
    const insertAt = pu.indexOf("INSERT INTO subscriptions (guild_id, streamer_id, announcement_channel_id, live_role_id, delete_on_end, edit_on_end, tracking_origin)");
    const askAt = pu.indexOf('requestAnnounceNow(streamerId, [guildId]);');
    assert.ok(insertAt > 0 && askAt > insertAt, 'asked after the subscription is written');
    assert.match(pu, /requestAnnounceNow\(streamerId, crossAdded\.map\(g => g\.guildId\)\);/);
});
