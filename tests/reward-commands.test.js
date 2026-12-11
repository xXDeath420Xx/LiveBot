import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
    deriveCommandName, cleanRewardTitle, cleanRewardSettings, rewardSettings, takenNames, buildRewardCommands, rewardCommandFrom, rewardReply,
    makeRewardCommandHandler, rewardCommandsFor, refreshRewards, rememberRewards, rememberedRewards, forgetRewards, createRewardCommandSync, NAME_RE,
} from '../core/stream-bot/channel-basics/reward-commands.js';
import { createRedemptionCounts } from '../core/twitch-redemption-counts.js';
import { loadRewardCommands, invalidateChannelCache } from '../services/certifried-bot/command-registry.js';
import { createBasicsRouter } from '../dashboard/routes/studio-web-basics.js';
import { createBotAccounts } from '../core/stream-bot/channel-basics/bot-accounts.js';

/*
 * Reward commands (core/stream-bot/channel-basics/reward-commands.js, the registry fallback, the Studio Web routes) with fakes:
 * no database, no chat, no Twitch.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

test('names are derived from the real reward titles', () => {
    const cases = {
        '🍊: kpop demon hunter screaming': 'kpopdemonhunterscreaming',
        '🍊: Koolaid Man': 'koolaidman',
        'What Digimon are you?': 'whatdigimonareyou',
        '🍊: Hat of Discipline': 'hatofdiscipline',
        'Daily Digimon Check-in': 'dailydigimoncheckin',
        '🍊: Ren and Stimpy - Log': 'renandstimpylog',
        Jazz: 'jazz',
        '🍊: Rolf Rips Time and Space': 'rolfripstimeandspace',
        '🍊: Spongebob Breaks into the Stream': 'spongebobbreaksintothestr',   // 28 letters, cut to 25
        'First!': 'first', Second: 'second', 'Third!': 'third', Fourth: 'fourth', Fifth: 'fifth', 'Hydrate!': 'hydrate', 'Q&A': 'qa',
        'Kiss, Marry, Cancel': 'kissmarrycancel', 'Awooga! (turning red meme)': 'awoogaturningredmeme', 'Jackbox Encore!!!': 'jackboxencore',
        Sharing2: 'sharing2', 'Do your job!': 'doyourjob', 'Café Olé': 'cafeole', '🍊🍊': '', '': '',
    };
    for (const [title, name] of Object.entries(cases)) {
        assert.equal(deriveCommandName(title), name, title);
        if (name) assert.ok(NAME_RE.test(name), name);
    }
});

test('titles keep emoji but lose control and bidi characters', () => {
    assert.equal(cleanRewardTitle('🍊: Koolaid\u0007 Man‮'), '🍊: Koolaid Man');
    assert.equal(cleanRewardTitle('a\n\tb'), 'a b');
    assert.equal(cleanRewardTitle('x'.repeat(300)).length, 100);
});

test('settings: off for everyone by default, junk dropped', () => {
    assert.deepEqual(rewardSettings(null), { on: false, off: [], names: {} });
    assert.deepEqual(rewardSettings('{"commands":true}'), { on: false, off: [], names: {} });
    assert.equal(rewardSettings({ reward_commands: { on: 'true' } }).on, false);
    assert.equal(rewardSettings(JSON.stringify({ reward_commands: { on: true } })).on, true);
    const s = cleanRewardSettings({ on: true, off: ['r1', 'r1', 'bad id!'], names: { r2: 'Jazzy', r3: 'no spaces', r4: 'x'.repeat(26), 'bad id': 'ok' } });
    assert.deepEqual(s, { on: true, off: ['r1'], names: { r2: 'jazzy' } });
});

const GLOBALS = [{ command_key: 'uptime', default_aliases: '[]' }, { command_key: 'game', default_aliases: '["category"]' }, { command_key: 'lit', default_aliases: '[]' }];
const taken = () => takenNames({
    globals: GLOBALS,
    overrides: [{ command_key: 'commands', custom_name: 'help', custom_aliases: '["cmdlist"]' }],
    custom: [{ command_name: 'Jazz', is_enabled: 1 }, { command_name: 'hydrate', is_enabled: 0 }],
});

test('a name any regular command has stays with it; the reward is listed as taken', () => {
    const t = taken();
    for (const n of ['uptime', 'game', 'category', 'lit', 'help', 'cmdlist', 'jazz', 'hydrate', 'addcmd', 'cmd']) assert.ok(t.has(n), n);
    assert.match(t.get('uptime'), /ready-made command !uptime/);
    assert.match(t.get('lit'), /built-in command !lit/);
    assert.equal(t.get('jazz'), 'your command !jazz');
    assert.equal(t.get('hydrate'), 'your command !hydrate (switched off)');
    const b = buildRewardCommands({ rewards: [{ id: 'r1', title: 'Jazz' }, { id: 'r2', title: 'Hydrate!' }, { id: 'r3', title: '🍊: Koolaid Man' }, { id: 'r4', title: 'Category' }], settings: { on: true }, taken: t });
    const by = Object.fromEntries(b.list.map((e) => [e.id, e]));
    assert.equal(by.r1.status, 'taken'); assert.equal(by.r1.takenBy, 'your command !jazz');
    assert.equal(by.r2.status, 'taken');
    assert.equal(by.r4.status, 'taken'); assert.match(by.r4.takenBy, /!game/);
    assert.equal(by.r3.status, 'ok');
    assert.deepEqual([...b.byName.keys()], ['koolaidman']);
});

test('between rewards: the earlier reward keeps a derived name, a typed name wins, off and empty make no command', () => {
    const rewards = [{ id: 'a', title: 'First!' }, { id: 'b', title: 'first' }, { id: 'c', title: '🍊🍊' }, { id: 'd', title: 'Second' }, { id: 'e', title: 'Third!' }];
    let b = buildRewardCommands({ rewards, settings: { on: true }, taken: new Map() });
    assert.deepEqual(b.list.map((e) => e.status), ['ok', 'taken', 'empty', 'ok', 'ok']);
    assert.equal(b.list[1].takenBy, 'the reward "First!"');
    // rename the second "first" and the emoji-only one, switch Third off
    b = buildRewardCommands({ rewards, settings: { on: true, names: { b: 'first2', c: 'oranges', d: 'first' }, off: ['e'] }, taken: new Map() });
    const by = Object.fromEntries(b.list.map((e) => [e.id, e]));
    assert.equal(by.d.status, 'ok'); assert.equal(by.d.name, 'first');            // a typed name beats a derived one
    assert.equal(by.a.status, 'taken'); assert.equal(by.a.takenBy, 'the reward "Second"');
    assert.equal(by.b.name, 'first2'); assert.equal(by.c.name, 'oranges'); assert.equal(by.c.status, 'ok');
    assert.equal(by.e.status, 'off'); assert.equal(b.byName.has('third'), false);
    // a rename that clashes with a regular command is taken too
    b = buildRewardCommands({ rewards, settings: { names: { a: 'uptime' } }, taken: taken() });
    assert.equal(b.list[0].status, 'taken');
});

test('rewardCommandFrom: what getCommand returns (10 s cooldown, everyone)', () => {
    const b = buildRewardCommands({ rewards: [{ id: 'r9', title: 'Jazz' }], settings: { on: true }, taken: new Map() });
    const h = () => {};
    const c = rewardCommandFrom(b, 'JAZZ', h);
    assert.equal(c.key, 'reward:r9'); assert.equal(c.cooldown, 10); assert.equal(c.modOnly, false); assert.equal(c.isCustom, false); assert.equal(c.handler, h);
    assert.deepEqual(c.reward, { id: 'r9', title: 'Jazz', name: 'jazz' });
    assert.equal(rewardCommandFrom(b, 'nope', h), null);
    assert.equal(rewardCommandFrom(null, 'jazz', h), null);
});

test('reply wording: count, once, zero; the name never starts with / or .', () => {
    assert.equal(rewardReply({ name: 'Pip', title: 'Jazz', count: 12, total: 340 }), 'Pip has redeemed Jazz 12 times (340 in total).');
    assert.equal(rewardReply({ name: 'Pip', title: 'Jazz', count: 1, total: 1 }), 'Pip has redeemed Jazz once (1 in total).');
    assert.equal(rewardReply({ name: 'Pip', title: 'Jazz', count: 0, total: 340 }), 'Pip has not redeemed Jazz yet (340 in total).');
    assert.equal(rewardReply({ name: '/ban', title: 'Jazz', count: 0, total: 0 }), 'ban has not redeemed Jazz yet (0 in total).');
});

function handlerWith({ counts = {}, total = 340, fail = false } = {}) {
    const calls = [];
    const h = makeRewardCommandHandler({
        async forViewer(b, who, opts) { calls.push({ b, who, opts }); if (fail) throw new Error('db down'); const n = counts[who.userId || who.login] || 0; return n ? [{ reward_id: opts.rewardId, count: n }] : []; },
        async rewardTotal(b, id, opts) { calls.push({ total: id, opts }); return total; },
    });
    return { h, calls };
}
const ctxFor = (args = [], extra = {}) => {
    const out = [];
    return { out, ctx: { platform: 'twitch', channelId: '234202350', userId: '111', username: 'Pip', args, reply: (t) => out.push(t), commandConfig: { reward: { id: 'r9', title: '🍊: Jazz', name: 'jazz' } }, ...extra } };
};

test('!jazz answers the viewer by id (login fallback), the channel total, 365 days', async () => {
    const { h, calls } = handlerWith({ counts: { 111: 12 } });
    const { out, ctx } = ctxFor();
    await h(ctx);
    assert.deepEqual(out, ['Pip has redeemed 🍊: Jazz 12 times (340 in total).']);
    assert.deepEqual(calls[0], { b: '234202350', who: { userId: '111', login: 'pip' }, opts: { rewardId: 'r9', days: 365, limit: 1 } });
    assert.deepEqual(calls[1], { total: 'r9', opts: { days: 365 } });
});

test('!jazz @Mary answers for Mary; zero; / and . stripped; own name means self; Kick and failures', async () => {
    let { h, calls } = handlerWith({ counts: { mary: 3 } });
    let { out, ctx } = ctxFor(['@Mary']);
    await h(ctx);
    assert.deepEqual(out, ['Mary has redeemed 🍊: Jazz 3 times (340 in total).']);
    assert.deepEqual(calls[0].who, { userId: null, login: 'mary' });
    ({ h } = handlerWith({}));
    ({ out, ctx } = ctxFor(['@/mary']));
    await h(ctx);
    assert.deepEqual(out, ['mary has not redeemed 🍊: Jazz yet (340 in total).']);
    ({ h, calls } = handlerWith({ counts: { 111: 2 } }));
    ({ out, ctx } = ctxFor(['@pip']));
    await h(ctx);
    assert.equal(calls[0].who.userId, '111');
    ({ out, ctx } = ctxFor(['@not a login!']));
    await h(ctx);
    assert.match(out[0], /^Pip /);
    ({ out, ctx } = ctxFor([], { platform: 'kick' }));
    await h(ctx);
    assert.deepEqual(out, []);
    ({ h } = handlerWith({ fail: true }));
    ({ out, ctx } = ctxFor());
    await h(ctx);
    assert.match(out[0], /could not read the redemptions/);
});

test('rewardTotal: one COUNT over the same rows as !redeems (365 days, refunds out, someone to attribute)', async () => {
    const seen = [];
    const counts = createRedemptionCounts({ db: { query: async (sql, p) => { seen.push({ sql, p }); return [[{ total: 340 }]]; } } });
    assert.equal(await counts.rewardTotal('234202350', 'r9', { days: 365 }), 340);
    assert.match(seen[0].sql, /COUNT\(\*\) AS total/);
    assert.match(seen[0].sql, /INTERVAL 365 DAY/);
    assert.match(seen[0].sql, /status <> 'canceled'/);
    assert.match(seen[0].sql, /redeemer_user_id IS NOT NULL OR redeemer_user_login IS NOT NULL/);
    assert.deepEqual(seen[0].p, ['234202350', 'r9']);
    assert.equal(await counts.rewardTotal('234202350', null), 0);
});

function listDb({ table = [{ reward_id: 't1', title: 'Jazz' }], custom = [], overrides = [], channels = [] } = {}) {
    const sqls = [];
    const execute = async (sql, p = []) => {
        sqls.push(sql);
        if (/FROM twitch_custom_rewards WHERE broadcaster_id = \?/.test(sql)) return [table];
        if (/FROM tokes_global_command_config WHERE is_enabled = 1/.test(sql)) return [GLOBALS];
        if (/FROM tokes_channel_commands WHERE channel_id = \?/.test(sql)) return [overrides];
        if (/FROM tokes_custom_commands WHERE channel_id = \?/.test(sql)) return [custom];
        if (/FROM tokes_channels WHERE platform = 'twitch' AND is_enabled = 1/.test(sql)) return [channels];
        throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    };
    return { execute, sqls };
}
const CH = { id: 31, platform: 'twitch', channel_id: '900000001' };

test('rewardCommandsFor: only Twitch, only with the switch on; Twitch list first, the table as the fallback', async () => {
    forgetRewards();
    const on = { reward_commands: { on: true } };
    assert.equal(await rewardCommandsFor({ db: listDb(), channel: CH, feats: {} }), null);
    assert.equal(await rewardCommandsFor({ db: listDb(), channel: { ...CH, platform: 'kick' }, feats: on }), null);
    let refreshed = 0;
    let r = await rewardCommandsFor({ db: listDb(), channel: CH, feats: on, refresh: () => { refreshed++; } });
    assert.equal(r.source, 'saved'); assert.deepEqual([...r.byName.keys()], ['jazz']);
    await new Promise((res) => setImmediate(res));
    assert.equal(refreshed, 1, 'a missing Twitch list is fetched in the background');
    rememberRewards('900000001', [{ id: 'h1', title: 'Hydrate!' }, { id: 'h2', title: 'Q&A' }]);
    r = await rewardCommandsFor({ db: listDb(), channel: CH, feats: on, refresh: () => { refreshed++; } });
    assert.equal(r.source, 'twitch'); assert.deepEqual([...r.byName.keys()], ['hydrate', 'qa']);
    await new Promise((res) => setImmediate(res));
    assert.equal(refreshed, 1, 'a fresh list is not fetched again');
    forgetRewards();
});

test('refreshRewards: the channel\'s own grant only; missing scope says reconnect; reused for a minute', async () => {
    forgetRewards();
    let calls = 0;
    const twitch = { allRewards: async () => { calls++; return [{ id: 'r1', title: 'Jazz' }]; } };
    const store = (g) => ({ getTwitchGrant: async () => g });
    let r = await refreshRewards({ store: store({ twitch_user_id: '999', status: 'active' }), twitch, profileId: 7, broadcasterId: '900000001' });
    assert.equal(r.ok, false); assert.match(r.message, /another account/); assert.equal(calls, 0);
    r = await refreshRewards({ store: store({ twitch_user_id: '900000001', status: 'active' }), twitch: { allRewards: async () => { throw Object.assign(new Error('x'), { code: 'missing_scope' }); } }, profileId: 7, broadcasterId: '900000001' });
    assert.match(r.message, /Reconnect Twitch/);
    r = await refreshRewards({ store: store({ twitch_user_id: '900000001', status: 'active' }), twitch, profileId: 7, broadcasterId: '900000001', now: 1000 });
    assert.equal(r.ok, true); assert.equal(calls, 1);
    assert.deepEqual(rememberedRewards('900000001').rewards, [{ id: 'r1', title: 'Jazz' }]);
    r = await refreshRewards({ store: store({ twitch_user_id: '900000001', status: 'active' }), twitch, profileId: 7, broadcasterId: '900000001', now: 30_000 });
    assert.equal(r.fresh, false); assert.equal(calls, 1);
    forgetRewards();
});

test('the 30-minute sync refreshes only channels with the switch on and tells the bot when a list changed', async () => {
    forgetRewards();
    const db = listDb({ channels: [
        { id: 31, channel_id: '900000001', features_enabled: JSON.stringify({ reward_commands: { on: true } }) },
        { id: 32, channel_id: '900000002', features_enabled: JSON.stringify({ reward_commands: { on: false } }) },
    ] });
    const asked = [];
    const store = { profilesForChannel: async (pl, id) => [{ profileId: id === '900000001' ? 7 : 8 }], getTwitchGrant: async (pid) => ({ twitch_user_id: pid === 7 ? '900000001' : '900000002', status: 'active' }) };
    const twitch = { allRewards: async (pid) => { asked.push(pid); return [{ id: 'r1', title: 'Jazz' }]; } };
    const changed = [];
    const sync = createRewardCommandSync({ db, store, twitch, onChange: (id) => changed.push(id) });
    assert.equal(await sync.runOnce(), 1);
    assert.deepEqual(asked, [7]); assert.deepEqual(changed, [31]);
    await sync.runOnce();
    assert.deepEqual(changed, [31], 'no change, no invalidation');
    forgetRewards();
});

test('registry: off means no lookup at all; cached two minutes; invalidateChannelCache drops it', async () => {
    let loads = 0;
    const loader = async () => { loads++; return buildRewardCommands({ rewards: [{ id: 'r1', title: 'Jazz' }], settings: { on: true }, taken: new Map() }); };
    assert.equal(await loadRewardCommands(901, {}, { loader }), null);
    assert.equal(loads, 0);
    const on = { reward_commands: { on: true } };
    assert.ok((await loadRewardCommands(901, on, { loader, now: 1000 })).byName.has('jazz'));
    await loadRewardCommands(901, on, { loader, now: 1000 + 60_000 });
    assert.equal(loads, 1);
    await loadRewardCommands(901, on, { loader, now: 1000 + 121_000 });
    assert.equal(loads, 2);
    invalidateChannelCache(901);
    await loadRewardCommands(901, on, { loader, now: 1000 + 122_000 });
    assert.equal(loads, 3);
});

test('dispatch order: regular commands first, reward commands only when nothing matched; !commands lists them', () => {
    const src = read('services/certifried-bot/command-registry.js');
    const get = src.slice(src.indexOf('export async function getCommand'), src.indexOf('export async function getAvailableCommands'));
    assert.ok(get.indexOf('customCommands.has(cmdLower)') < get.indexOf('rewardCommandFrom('));
    assert.ok(get.indexOf('resolveBuiltin(') < get.indexOf('rewardCommandFrom('));
    assert.match(get, /if \(!foundKey \|\| !foundConfig\) \{\s*\/\/[^\n]*\n\s*return rewardCommandFrom\(await loadRewardCommands\(channelId, feats\), cmdLower, rewardCommandHandler\);/);
    assert.match(src.slice(src.indexOf('export async function getAvailableCommands')), /loadRewardCommands\(channelId, feats\)/);
    assert.match(src, /rewardCommandCache\.delete\(channelId\)/);
});

// ── routes ──
const OWNER = '100000000000000777';
function routeDb() {
    const channel = { id: 31, platform: 'twitch', channel_id: '900000001', channel_name: 'crispy', features_enabled: JSON.stringify({ commands: true }), command_prefix: '!' };
    const inner = listDb({ table: [{ reward_id: 'old', title: 'Old' }], custom: [{ command_name: 'discord', is_enabled: 1 }] });
    const execute = async (sql, p = []) => {
        if (/FROM tokes_channels WHERE platform = 'twitch' AND channel_id = \?/.test(sql)) return [p[0] === channel.channel_id ? [channel] : []];
        if (/FROM tokes_channels WHERE platform = 'kick' AND channel_id = \?/.test(sql)) return [[]];
        if (/SELECT features_enabled(, command_prefix)? FROM tokes_channels WHERE id = \?/.test(sql)) return [[channel]];
        if (/^UPDATE tokes_channels SET features_enabled = JSON_SET\(COALESCE\(features_enabled, '\{\}'\), '\$\.reward_commands', JSON_EXTRACT\(\?, '\$'\)\) WHERE id = \?/.test(sql)) {
            const f = JSON.parse(channel.features_enabled); f.reward_commands = JSON.parse(p[0]); channel.features_enabled = JSON.stringify(f); return [{ affectedRows: 1 }];
        }
        return inner.execute(sql, p);
    };
    return { execute, query: async () => [[]], channel };
}
function routeApp({ user = { id: OWNER, username: 'crispy' }, allRewards = async () => [{ id: 'r1', title: '🍊: Koolaid Man' }, { id: 'r2', title: 'Discord' }, { id: 'r3', title: '🍊🍊' }] } = {}) {
    forgetRewards();
    const db = routeDb();
    const profile = { id: 7, settings: {} };
    const store = {
        prefix: 'stream_bot_', ensureProfile: async () => profile, getProfileByOwner: async () => profile,
        listChannels: async () => [{ platform: 'twitch', platform_user_id: '900000001', login: 'crispy' }],
        profilesForChannel: async () => [{ profileId: 7 }],
        getTwitchGrant: async () => ({ twitch_user_id: '900000001', status: 'active', scopes: [] }),
    };
    const sb = { store, control: { twitch: { allRewards } }, helix: {}, basics: null };
    const a = express();
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; next(); });
    a.use('/', createBasicsRouter({ getSb: async () => sb, db, bots: createBotAccounts({ db: { query: async () => { throw new Error('no table'); } } }) }));
    return { a, db };
}
function req(a, method, url, body) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const data = body === undefined ? null : JSON.stringify(body);
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
                let s = '';
                res.on('data', (c) => { s += c; });
                res.on('end', () => { srv.close(); let j = null; try { j = JSON.parse(s); } catch { /* HTML */ } resolve({ status: res.statusCode, body: j, text: s }); });
            });
            r.on('error', (e) => { srv.close(); reject(e); });
            if (data) r.write(data);
            r.end();
        });
    });
}
const URL = '/stream/bot/api/basics/reward-commands/twitch/900000001';

test('routes: signed in only; another channel is a 404', async () => {
    const { a } = routeApp({ user: null });
    for (const [m, u] of [['GET', URL], ['PUT', URL], ['PUT', `${URL}/r1`]]) assert.equal((await req(a, m, u, m === 'GET' ? undefined : {})).status, 401, `${m} ${u}`);
    const { a: b } = routeApp();
    assert.equal((await req(b, 'GET', '/stream/bot/api/basics/reward-commands/twitch/123')).status, 404);
});

test('routes: the list comes from Twitch (allRewards), off by default; switching on saves features_enabled.reward_commands', async () => {
    const { a, db } = routeApp();
    let r = await req(a, 'GET', URL);
    assert.equal(r.status, 200);
    assert.equal(r.body.on, false); assert.equal(r.body.source, 'twitch'); assert.equal(r.body.commandsOn, true);
    const by = Object.fromEntries(r.body.rewards.map((e) => [e.id, e]));
    assert.equal(by.r1.status, 'ok'); assert.equal(by.r1.name, 'koolaidman');
    assert.equal(by.r2.status, 'taken'); assert.equal(by.r2.takenBy, 'your command !discord');
    assert.equal(by.r3.status, 'empty');
    assert.equal(by.old, undefined, 'the saved table is only the fallback');
    r = await req(a, 'PUT', URL, { on: true });
    assert.equal(r.status, 200); assert.equal(r.body.on, true);
    assert.equal(JSON.parse(db.channel.features_enabled).reward_commands.on, true);
    assert.equal(JSON.parse(db.channel.features_enabled).commands, true, 'other switches stay');
});

test('routes: rename, clash (409), bad name (400), switch one off, empty name goes back to the derived one', async () => {
    const { a, db } = routeApp();
    await req(a, 'GET', URL);
    let r = await req(a, 'PUT', `${URL}/r2`, { enabled: true, name: 'uptime' });
    assert.equal(r.status, 409); assert.match(r.body.message, /!uptime is taken by the ready-made command !uptime/);
    r = await req(a, 'PUT', `${URL}/r2`, { enabled: true, name: 'koolaidman' });
    assert.equal(r.status, 409); assert.match(r.body.message, /the reward "🍊: Koolaid Man"/);
    r = await req(a, 'PUT', `${URL}/r2`, { enabled: true, name: 'has space' });
    assert.equal(r.status, 400);
    r = await req(a, 'PUT', `${URL}/r2`, { enabled: true, name: 'x'.repeat(26) });
    assert.equal(r.status, 400);
    r = await req(a, 'PUT', `${URL}/r2`, { enabled: true, name: '!Discord_Link' });
    assert.equal(r.status, 200);
    assert.equal(r.body.rewards.find((e) => e.id === 'r2').status, 'ok');
    assert.deepEqual(JSON.parse(db.channel.features_enabled).reward_commands.names, { r2: 'discord_link' });
    r = await req(a, 'PUT', `${URL}/r1`, { enabled: false, name: '' });
    assert.equal(r.body.rewards.find((e) => e.id === 'r1').status, 'off');
    assert.deepEqual(JSON.parse(db.channel.features_enabled).reward_commands.off, ['r1']);
    r = await req(a, 'PUT', `${URL}/r2`, { enabled: true, name: '' });
    assert.deepEqual(JSON.parse(db.channel.features_enabled).reward_commands.names, {});
    assert.equal((await req(a, 'PUT', `${URL}/gone`, { enabled: true })).status, 404);
});

test('routes: a grant that cannot list rewards falls back to the saved table and says so', async () => {
    const { a } = routeApp({ allRewards: async () => { throw Object.assign(new Error('x'), { code: 'missing_scope' }); } });
    const r = await req(a, 'GET', URL);
    assert.equal(r.body.source, 'saved'); assert.match(r.body.notice, /Reconnect Twitch/);
    assert.deepEqual(r.body.rewards.map((e) => e.id), ['old']);
});

test('the Commands page has the switch near the ready-made commands, and its script draws the rewards', async () => {
    const { a } = routeApp();
    const r = await req(a, 'GET', '/studio/web/commands');
    assert.equal(r.status, 200);
    assert.match(r.text, /id="swc-rw-on"/);
    assert.match(r.text, /Make a command for each channel point reward/);
    assert.ok(r.text.indexOf('id="swc-defaults"') < r.text.indexOf('id="swc-rw"'));
    assert.ok(r.text.indexOf('id="swc-rw"') < r.text.indexOf('id="swc-page-form"'));
    const js = read('dashboard/public/js/studio-web/commands.js');
    assert.match(js, /\/stream\/bot\/api\/basics\/reward-commands\//);
    assert.doesNotMatch(js, /innerHTML/);
});
