/*
 * Stream XP (core/stream-xp, migration 561): the rules, the live service with fakes (no DB, no Twitch, no Discord),
 * and the wiring of the Leveling page, its save and the /link/twitch fixes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    streamXpConfig, streamXpColumnsFromForm, underCap, countsAsMessage, watchCredits, raidPays, trustedLinks,
    STREAM_XP_DEFAULTS, RAID_REPEAT_MS, dayKey, nameMatch,
} from '../core/stream-xp/rules.js';
import { createStreamXp } from '../core/stream-xp/service.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

// ── rules ───────────────────────────────────────────────────────────────────────────────────────────────────────────
test('settings: off by default, defaults for missing columns, values kept inside the ranges', () => {
    assert.deepEqual(streamXpConfig({}), STREAM_XP_DEFAULTS);
    const c = streamXpConfig({ stream_xp_enabled: 1, stream_xp_watch: 500, stream_xp_chat: -3, stream_xp_chat_cooldown_seconds: 1, stream_xp_raid: '250', stream_xp_daily_cap: 0 });
    assert.deepEqual(c, { enabled: true, watch: 100, chat: 0, chatCooldown: 10, raid: 250, dailyCap: 0, matchNames: true });
    assert.equal(streamXpConfig({ stream_xp_match_names: 0 }).matchNames, false);
    const f = streamXpColumnsFromForm({ stream_xp_enabled: 'on', stream_xp_watch: '12', stream_xp_chat: 'x', stream_xp_raid: '5000', stream_xp_daily_cap: '', stream_xp_match_names: 'on' });
    assert.deepEqual(f, { stream_xp_enabled: 1, stream_xp_watch: 12, stream_xp_chat: 5, stream_xp_chat_cooldown_seconds: 60, stream_xp_raid: 1000, stream_xp_daily_cap: 500, stream_xp_match_names: 1 });
    assert.equal(streamXpColumnsFromForm({}).stream_xp_enabled, 0, 'an unticked switch saves off');
    assert.equal(streamXpColumnsFromForm({}).stream_xp_match_names, 0);
});

test('daily cap: what still fits; 0 = no cap', () => {
    assert.equal(underCap(10, 0, 500), 10);
    assert.equal(underCap(10, 495, 500), 5);
    assert.equal(underCap(10, 500, 500), 0);
    assert.equal(underCap(10, 900, 500), 0);
    assert.equal(underCap(10, 900, 0), 10);
});

test('chat: 3 characters or less, and the same message again, do not count', () => {
    assert.equal(countsAsMessage('gg'), false);
    assert.equal(countsAsMessage('  lol '), false);
    assert.equal(countsAsMessage('hello there'), true);
    assert.equal(countsAsMessage('Hello  There', 'hello there'), false, 'a repeat, case and spacing aside');
    assert.equal(countsAsMessage('hello again', 'hello there'), true);
});

test('watch: one stream per member per check, never their own, spread to the smaller audience', () => {
    const members = new Map([['1', 'd1'], ['2', 'd2'], ['3', 'd3'], ['4', 'd4']]);
    const credits = watchCredits([
        { channelId: '1', streamerTwitchId: '1', present: new Set(['1', '3', '4']) },
        { channelId: '2', streamerTwitchId: '2', present: new Set(['2', '3', '9']) },
    ], members);
    assert.equal(credits.has('d1'), false, 'the streamer in their own chat earns nothing');
    assert.equal(credits.has('d2'), false);
    assert.equal(credits.size, 2, 'd3 counted once although in both streams; 9 is not a linked member');
    assert.equal(credits.get('d4'), '1');
    assert.equal(credits.get('d3'), '2', 'd3 goes to the stream nobody else was credited in');
    // the result does not depend on the order streams are listed in
    const again = watchCredits([
        { channelId: '2', streamerTwitchId: '2', present: new Set(['3', '2', '9']) },
        { channelId: '1', streamerTwitchId: '1', present: new Set(['4', '3', '1']) },
    ], members);
    assert.deepEqual([...again].sort(), [...credits].sort());
});

test('raids: between two linked members, not the same pair twice within 30 minutes', () => {
    const members = new Map([['1', 'd1'], ['2', 'd2']]);
    const now = 10_000_000;
    assert.equal(raidPays({ raiderTwitchId: '1', targetTwitchId: '2', members, now }), true);
    assert.equal(raidPays({ raiderTwitchId: '1', targetTwitchId: '1', members, now }), false);
    assert.equal(raidPays({ raiderTwitchId: '7', targetTwitchId: '2', members, now }), false, 'raider not linked');
    assert.equal(raidPays({ raiderTwitchId: '1', targetTwitchId: '7', members, now }), false, 'target not a member');
    assert.equal(raidPays({ raiderTwitchId: '1', targetTwitchId: '2', members, now, lastRaidAt: now - 60_000 }), false);
    assert.equal(raidPays({ raiderTwitchId: '1', targetTwitchId: '2', members, now, lastRaidAt: now - RAID_REPEAT_MS }), true);
});

test('links: guesses never count; one Twitch account per member and per Twitch account, the newest link wins', () => {
    const D = (n) => String(100000000000000000n + BigInt(n));
    const { byTwitch, byDiscord } = trustedLinks([
        { discord_user_id: D(1), twitch_user_id: '11', twitch_username: 'Alpha', link_source: 'oauth', last_checked: '2026-12-01' },
        { discord_user_id: D(2), twitch_user_id: '22', twitch_username: 'beta', link_source: 'guess', last_checked: '2026-12-20' },
        { discord_user_id: D(3), twitch_user_id: '11', twitch_username: 'alpha', link_source: 'oauth', last_checked: '2026-12-10' },
        { discord_user_id: D(4), twitch_user_id: '44', twitch_username: 'delta', link_source: 'confirmed', last_checked: '2026-11-01' },
        { discord_user_id: 'riverstone242', twitch_user_id: '55', twitch_username: 'x', link_source: 'oauth', last_checked: '2026-12-01' },
    ]);
    assert.equal(byTwitch.get('11'), D(3), 'the newer sign-in to the same Twitch account wins');
    assert.equal(byDiscord.has(D(1)), false);
    assert.equal(byTwitch.has('22'), false, 'a name guess is not an identity');
    assert.equal(byTwitch.get('44'), D(4));
    assert.equal(byDiscord.get(D(3)).login, 'alpha');
    assert.equal(byTwitch.has('55'), false, 'not a Discord id');
});

test('links: Discord\'s streaming status and admin links count; a sign-in outranks a newer one of those', () => {
    const D = (n) => String(100000000000000000n + BigInt(n));
    const { byTwitch, byDiscord, byLogin } = trustedLinks([
        { discord_user_id: D(1), twitch_user_id: '11', twitch_username: 'alpha', link_source: 'oauth', last_checked: '2026-12-01' },
        { discord_user_id: D(2), twitch_user_id: '11', twitch_username: 'alpha', link_source: 'presence', last_checked: '2026-12-25' },
        { discord_user_id: D(3), twitch_user_id: '33', twitch_username: 'Gamma', link_source: 'presence', last_checked: '2026-12-02' },
        { discord_user_id: D(4), twitch_user_id: '44', twitch_username: 'delta', link_source: 'admin', last_checked: '2026-12-03' },
    ]);
    assert.equal(byTwitch.get('11'), D(1), 'the sign-in wins over a later streaming status');
    assert.equal(byDiscord.has(D(2)), false);
    assert.equal(byTwitch.get('33'), D(3));
    assert.equal(byTwitch.get('44'), D(4));
    assert.equal(byLogin.get('gamma'), D(3));
});

test('name match: exact Discord username, never over a real link, never a non-Twitch name', () => {
    const D = (n) => String(100000000000000000n + BigInt(n));
    const links = trustedLinks([
        { discord_user_id: D(1), twitch_user_id: '11', twitch_username: 'alpha', link_source: 'oauth', last_checked: '2026-12-01' },
    ]);
    const usernames = new Map([['zoe_plays', D(7)], ['alpha', D(8)], ['alphaalt', D(1)], ['dot.name', D(9)]]);
    assert.equal(nameMatch({ login: 'Zoe_Plays', usernames, links }), D(7));
    assert.equal(nameMatch({ login: 'zoe_plays', twitchId: '70', usernames, links }), D(7));
    assert.equal(nameMatch({ login: 'alpha', usernames, links }), null, 'a Twitch login someone linked');
    assert.equal(nameMatch({ login: 'alpha', twitchId: '11', usernames, links }), null);
    assert.equal(nameMatch({ login: 'alphaalt', twitchId: '12', usernames, links }), null, 'a member linked to a different account');
    assert.equal(nameMatch({ login: 'dot.name', usernames, links }), null, 'not a Twitch login');
    assert.equal(nameMatch({ login: 'nobody', usernames, links }), null);
    assert.equal(nameMatch({ login: 'zoe_plays', usernames: new Map(), links }), null);
});

// ── the service, with fakes ─────────────────────────────────────────────────────────────────────────────────────────
const G = '900000000000000001';
const G2 = '900000000000000002';
const id = (n) => String(200000000000000000n + BigInt(n));
// Twitch ids: 1 alice (streams), 2 bob (lurks), 3 cara (chats), 4 dan (raids, streams), 5 eve (opted out)
const LINKS = [
    { discord_user_id: id(1), twitch_user_id: '1', twitch_username: 'alice', link_source: 'oauth', last_checked: '2026-12-27' },
    { discord_user_id: id(2), twitch_user_id: '2', twitch_username: 'bob', link_source: 'oauth', last_checked: '2026-12-27' },
    { discord_user_id: id(3), twitch_user_id: '3', twitch_username: 'cara', link_source: 'confirmed', last_checked: '2026-12-27' },
    { discord_user_id: id(4), twitch_user_id: '4', twitch_username: 'dan', link_source: 'oauth', last_checked: '2026-12-27' },
    { discord_user_id: id(5), twitch_user_id: '5', twitch_username: 'eve', link_source: 'oauth', last_checked: '2026-12-27' },
    { discord_user_id: id(6), twitch_user_id: '6', twitch_username: 'gus', link_source: 'guess', last_checked: '2026-12-27' },
];

function harness({ config = {}, live = ['1'], owned = [G], noLeveling = [], optOut = {}, optOutLogin = {}, members = null, missingColumns = false, daily = {}, usernames = {} } = {}) {
    let t = Date.UTC(2026, 11, 27, 12, 0, 0);
    const added = [];
    const dailyRows = new Map(Object.entries(daily));
    const chats = [];
    const liveNow = { ids: new Set(live) };
    const rows = [G, G2].map((g) => ({ guild_id: g, enabled: 1, stream_xp_enabled: 1, ignored_roles: '[]', ...config }));
    const db = {
        async query(sql, params) {
            if (/FROM level_config/.test(sql)) {
                if (missingColumns) { const e = new Error('Unknown column'); e.code = 'ER_BAD_FIELD_ERROR'; throw e; }
                return [rows];
            }
            if (/FROM community_twitch_links/.test(sql)) return [LINKS];
            if (/SELECT capped_xp FROM stream_xp_daily/.test(sql)) {
                const r = dailyRows.get(params.join('|'));
                return [r ? [{ capped_xp: r.capped_xp }] : []];
            }
            if (/INSERT INTO stream_xp_daily/.test(sql)) {
                const [g, d, day, w, m, r, xp, capped] = params;
                const k = [g, d, day].join('|');
                const prev = dailyRows.get(k) || { watch_minutes: 0, messages: 0, raids: 0, xp: 0, capped_xp: 0 };
                dailyRows.set(k, { watch_minutes: prev.watch_minutes + w, messages: prev.messages + m, raids: prev.raids + r, xp: prev.xp + xp, capped_xp: prev.capped_xp + capped });
                return [{}];
            }
            throw new Error(`unexpected SQL ${sql}`);
        },
    };
    const logins = { 1: 'alice', 2: 'bob', 3: 'cara', 4: 'dan', 5: 'eve', 6: 'gus' };
    const helix = {
        liveStreams: async (ids) => new Map(ids.filter((x) => liveNow.ids.has(x)).map((x) => [x, logins[x]])),
        usersByIds: async (ids) => ids.map((x) => ({ id: x, login: logins[x] })),
    };
    const makeChat = () => {
        const c = { joined: [], parted: [], handlers: {}, connected: true, on(ev, fn) { this.handlers[ev] = fn; }, connect() {}, disconnect() { this.connected = false; }, join(l) { this.joined.push(l); }, part(l) { this.parted.push(l); } };
        chats.push(c);
        return c;
    };
    const memberSet = members || { [G]: [1, 2, 3, 4, 5].map(id), [G2]: [1, 2].map(id) };
    const svc = createStreamXp({
        db, helix, makeChat,
        ownsGuild: (g) => owned.includes(g),
        levelingFor: (g) => (noLeveling.includes(g) ? null : { addXP: async (guildId, userId, xp, announce) => { added.push({ guildId, userId, xp, announce }); return 0; } }),
        memberOf: async (g, d) => ((memberSet[g] || []).includes(d) ? { roleIds: [] } : null),
        optOutLevel: (p, tw) => optOut[tw] || null,
        optOutLevelLogin: (p, l) => optOutLogin[l] || null,
        usernamesOf: async (g) => new Map(Object.entries(usernames[g] || {})),
        now: () => t,
        sleep: async () => {},
    });
    return { svc, added, dailyRows, chats, liveNow, advance: (ms) => { t += ms; }, now: () => t };
}

test('nothing connects to Twitch while no linked member of a Stream XP server is live', async () => {
    const h = harness({ live: [] });
    await h.svc.refresh();
    assert.equal(h.chats.length, 0);
    assert.deepEqual(h.svc.state().guilds, [G]);
    assert.equal(h.svc.state().linked, 5, 'the guessed link is not used');
});

test('a server served by another process, a server with no leveling manager here, or migration 561 missing: nothing', async () => {
    for (const opts of [{ owned: [] }, { noLeveling: [G] }, { missingColumns: true }]) {
        const h = harness(opts);
        await h.svc.refresh();
        assert.deepEqual(h.svc.state().guilds, [], JSON.stringify(opts));
        assert.equal(h.chats.length, 0);
    }
});

test('watch XP: lurkers in the chat list earn it every 5 minutes, the streamer and outsiders do not; level-ups announced', async () => {
    const h = harness({ live: ['1'] });
    await h.svc.refresh();
    const chat = h.chats[0];
    assert.deepEqual(chat.joined, ['alice']);
    h.svc.onNames('#alice', ['alice', 'bob', 'randomviewer', 'gus']);
    h.svc.onJoin('#alice', 'cara');
    const paid = await h.svc.sample();
    assert.deepEqual(paid.map((p) => p.discordId).sort(), [id(2), id(3)]);
    assert.ok(h.added.every((a) => a.xp === 10 && a.announce === true && a.guildId === G), 'XP through addXP(..., true): the level-up post');
    const row = h.dailyRows.get([G, id(2), dayKey(h.now())].join('|'));
    assert.deepEqual(row, { watch_minutes: 5, messages: 0, raids: 0, xp: 10, capped_xp: 10 });
    h.svc.onPart('#alice', 'cara');
    const paid2 = await h.svc.sample();
    assert.deepEqual(paid2.map((p) => p.discordId), [id(2)], 'cara left');
});

test('daily limit stops watch and chat XP; a stored total from earlier in the day counts', async () => {
    const day = dayKey(Date.UTC(2026, 11, 27, 12));
    const h = harness({ config: { stream_xp_daily_cap: 25 }, daily: { [[G, id(2), day].join('|')]: { capped_xp: 18 } } });
    await h.svc.refresh();
    h.svc.onNames('#alice', ['bob']);
    await h.svc.sample();
    await h.svc.sample();
    assert.deepEqual(h.added.map((a) => a.xp), [7], '18 + 7 = the limit of 25, then nothing');
});

test('chat XP: in another member\'s live stream, once per cooldown, not for short or repeated messages, not in their own', async () => {
    const h = harness({ live: ['1'] });
    await h.svc.refresh();
    const msg = (from, text, room = '1', user = 'cara') => h.svc.onMessage('#alice', { 'room-id': room, 'user-id': from, username: user }, text);
    assert.equal((await msg('3', 'hey alice, great run')).length, 1);
    assert.equal((await msg('3', 'another one right away')).length, 0, 'cooldown');
    h.advance(61_000);
    assert.equal((await msg('3', 'gg')).length, 0, 'too short');
    assert.equal((await msg('3', 'hey alice, great run')).length, 0, 'the same message again');
    assert.equal((await msg('3', 'that boss was close')).length, 1);
    assert.equal((await msg('1', 'thanks for watching', '1', 'alice')).length, 0, 'the streamer in their own chat');
    assert.equal((await msg('9', 'hello from a stranger', '1', 'stranger')).length, 0, 'not linked');
    assert.equal((await h.svc.onMessage('#zed', { 'room-id': '77', 'user-id': '3' }, 'not a stream we watch')).length, 0);
    assert.deepEqual(h.added.map((a) => a.xp), [5, 5]);
    // a chatter counts as watching even if Twitch's chat list had not shown them yet
    const watch = await h.svc.sample();
    assert.deepEqual(watch.map((p) => p.discordId), [id(3)]);
});

test('raid XP: to the raiding member, once per pair per 30 minutes, not capped', async () => {
    const h = harness({ live: ['1', '4'], config: { stream_xp_daily_cap: 1 } });
    await h.svc.refresh();
    const raid = (from, to) => h.svc.onRaid('#x', { 'user-id': from, 'room-id': to, 'msg-param-viewerCount': '12' });
    assert.deepEqual((await raid('4', '1')).map((p) => [p.discordId, p.xp]), [[id(4), 100]]);
    assert.equal((await raid('4', '1')).length, 0, 'the same raid again');
    assert.equal((await raid('8', '1')).length, 0, 'raider not linked');
    h.advance(RAID_REPEAT_MS);
    assert.equal((await raid('4', '1')).length, 1);
    assert.equal(h.dailyRows.get([G, id(4), dayKey(h.now())].join('|')).raids, 2);
});

test('viewer opt-out: "all" earns nothing and leaves no row, "chat" earns watch XP but no chat XP', async () => {
    const h = harness({ optOut: { 5: 'all', 3: 'chat' } });
    await h.svc.refresh();
    h.svc.onNames('#alice', ['eve', 'cara']);
    const watch = await h.svc.sample();
    assert.deepEqual(watch.map((p) => p.discordId), [id(3)]);
    assert.equal((await h.svc.onMessage('#alice', { 'room-id': '1', 'user-id': '3', username: 'cara' }, 'chat without storing')).length, 0);
    assert.equal((await h.svc.onMessage('#alice', { 'room-id': '1', 'user-id': '5', username: 'eve' }, 'hello hello there')).length, 0);
    assert.equal([...h.dailyRows.keys()].some((k) => k.includes(id(5))), false);
});

test('only members of the server: a linked account that is not in it earns nothing there', async () => {
    const h = harness({ members: { [G]: [1, 2].map(id) } });
    await h.svc.refresh();
    h.svc.onNames('#alice', ['bob', 'cara']);
    const paid = await h.svc.sample();
    assert.deepEqual(paid.map((p) => p.discordId), [id(2)]);
});

test('a stream that ends is left and forgotten; the connection closes when none are live', async () => {
    const h = harness({ live: ['1', '4'] });
    await h.svc.refresh();
    const chat = h.chats[0];
    assert.deepEqual(chat.joined.sort(), ['alice', 'dan']);
    h.liveNow.ids = new Set(['4']);
    await h.svc.refresh();
    assert.deepEqual(chat.parted, ['alice']);
    h.svc.onNames('#alice', ['bob']);
    assert.equal((await h.svc.sample()).length, 0, 'presence in a stream that ended is ignored');
    h.liveNow.ids = new Set();
    await h.svc.refresh();
    assert.equal(chat.connected, false);
    assert.equal(h.svc.state().chat, false);
});

test('two servers in this process: each pays its own members', async () => {
    const h = harness({ owned: [G, G2] });
    await h.svc.refresh();
    h.svc.onNames('#alice', ['bob', 'cara']);
    const paid = await h.svc.sample();
    assert.deepEqual(paid.map((p) => `${p.guildId}:${p.discordId}`).sort(), [`${G}:${id(2)}`, `${G}:${id(3)}`, `${G2}:${id(2)}`].sort());
});

// ── counting viewers by name ────────────────────────────────────────────────────────────────────────────────────────
const NAMED = { [G]: { zoe: id(7), gus: id(6), cara: id(8), bobby: id(2) } };
const NAMED_MEMBERS = { [G]: [1, 2, 3, 4, 5, 6, 7, 8].map(id) };

test('by name: a lurker whose Twitch name is a member\'s Discord username earns watch XP without linking', async () => {
    const h = harness({ usernames: NAMED, members: NAMED_MEMBERS });
    await h.svc.refresh();
    h.svc.onNames('#alice', ['zoe', 'gus', 'stranger']);
    const paid = await h.svc.sample();
    assert.deepEqual(paid.map((p) => p.discordId).sort(), [id(6), id(7)].sort(), 'gus\'s guessed link plays no part; his name does');
});

test('by name: switched off, nobody is matched', async () => {
    const h = harness({ usernames: NAMED, members: NAMED_MEMBERS, config: { stream_xp_match_names: 0 } });
    await h.svc.refresh();
    h.svc.onNames('#alice', ['zoe', 'gus']);
    assert.equal((await h.svc.sample()).length, 0);
});

test('by name: a real link always comes first', async () => {
    const h = harness({ usernames: NAMED, members: NAMED_MEMBERS });
    await h.svc.refresh();
    // "cara" is cara's own linked Twitch account: id(8), whose Discord username is "cara", gets nothing from it.
    // "bobby" names id(2), who is linked to the Twitch account "bob": the link decides, not the name.
    h.svc.onNames('#alice', ['cara', 'bobby']);
    const paid = await h.svc.sample();
    assert.deepEqual(paid.map((p) => p.discordId), [id(3)]);
});

test('by name: chat and raid XP, with the Twitch id known', async () => {
    const h = harness({ usernames: NAMED, members: NAMED_MEMBERS });
    await h.svc.refresh();
    const chat = await h.svc.onMessage('#alice', { 'room-id': '1', 'user-id': '70', username: 'zoe' }, 'name matched hello');
    assert.deepEqual(chat.map((p) => p.discordId), [id(7)]);
    const raid = await h.svc.onRaid('#alice', { 'room-id': '1', 'user-id': '70', login: 'zoe' });
    assert.deepEqual(raid.map((p) => [p.discordId, p.xp]), [[id(7), 100]]);
    // after chatting, zoe is known by id too, and still counted once
    h.svc.onNames('#alice', ['zoe']);
    assert.deepEqual((await h.svc.sample()).map((p) => p.discordId), [id(7)]);
});

test('by name: the viewer opt-out by login is respected', async () => {
    const h = harness({ usernames: NAMED, members: NAMED_MEMBERS, optOutLogin: { zoe: 'all' } });
    await h.svc.refresh();
    h.svc.onNames('#alice', ['zoe']);
    assert.equal((await h.svc.sample()).length, 0);
    assert.equal([...h.dailyRows.keys()].some((k) => k.includes(id(7))), false);
});

test('by name: never decides which streams count', async () => {
    // Twitch account 70 ("zoe") is live, and zoe is a member by name, but her stream is not joined: only linked streams are.
    const h = harness({ usernames: NAMED, members: NAMED_MEMBERS, live: ['1', '70'] });
    await h.svc.refresh();
    assert.deepEqual(h.chats[0].joined, ['alice']);
});

// ── wiring ──────────────────────────────────────────────────────────────────────────────────────────────────────────
test('wiring: the Leveling page, its save, the migration, privacy and the scheduler', () => {
    const page = read('dashboard/views/partials/manage/leveling.ejs');
    for (const n of ['leveling_form_v4', 'stream_xp_enabled', 'stream_xp_watch', 'stream_xp_chat', 'stream_xp_chat_cooldown_seconds', 'stream_xp_raid', 'stream_xp_daily_cap']) {
        assert.ok(page.includes(`name="${n}"`), `page field ${n}`);
    }
    assert.ok(page.includes('certifriedmultitool.com/link/twitch'), 'the page says where members link');
    const save = read('core/leveling-settings.js');
    assert.ok(save.includes('on(body.leveling_form_v4)') && save.includes('streamXpColumnsFromForm(body)'));
    const mig = read('migrations/561_stream_xp.js');
    assert.ok(mig.includes("['stream_xp_enabled', 'TINYINT(1) NOT NULL DEFAULT 0']"), 'off for every server');
    assert.ok(mig.includes('CREATE TABLE IF NOT EXISTS stream_xp_daily'));
    assert.ok(read('core/privacy-map.js').includes("stream_xp_daily: D(['discord_user_id']"));
    const index = read('index.js');
    assert.equal((index.match(/m\.startStreamXp\(\)/g) || []).length, 2, 'the bot process and each worker');
    const sched = read('jobs/stream-xp-scheduler.js');
    assert.ok(sched.includes('processOwnsGuild(guildId)') && sched.includes('getLocalClientForGuild'), 'pays only servers whose session is here');
    assert.ok(!/identity\s*:/.test(sched), 'the chat connection is anonymous: no account, nothing sent');
    assert.ok(page.includes('name="stream_xp_match_names"'), 'the by-name switch');
    assert.ok(read('migrations/562_stream_xp_match_names.js').includes('stream_xp_match_names TINYINT(1) NOT NULL DEFAULT 1'));
    assert.ok(sched.includes('usernamesOf,') && sched.includes('if (m.user?.bot) continue;'), 'usernames of members, bots left out');
});

test('wiring: Discord\'s streaming status and admin links are recorded as such, not as guesses', () => {
    const presence = read('events/presenceUpdate.js');
    assert.ok(presence.includes("VALUES (?, ?, ?, ?, 'presence', NOW())"));
    assert.ok(presence.indexOf('ON DUPLICATE KEY UPDATE link_source = IF(') > -1, 'link_source assigned before twitch_user_id');
    const server = read('dashboard/server.js');
    assert.ok(server.includes("VALUES (?, ?, ?, ?, 'admin', NOW())"));
});

test('wiring: /link/twitch records the sign-in as oauth, sees every bot\'s servers, and can unlink', () => {
    const r = read('dashboard/routes/link-twitch.js');
    assert.ok(r.includes("VALUES (?, ?, ?, ?, 'oauth', NOW())") && r.includes("link_source = 'oauth'"));
    assert.ok(r.includes('allClientValues()'), 'cf-dashboard holds only REST clients');
    assert.ok(r.includes("router.post('/link/twitch/unlink'") && r.includes('DELETE FROM community_twitch_links WHERE discord_user_id = ?'));
    const v = read('dashboard/views/link-twitch.ejs');
    assert.ok(v.includes('action="/link/twitch/unlink"') && v.includes('never what you say'));
});
