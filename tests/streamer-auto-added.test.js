import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * A member put on a server's list the first time Discord shows them streaming (events/presenceUpdate.js, "Add members who stream" on
 * the Streamers page): who is added and who never is, and that staff can see it afterwards (core/auto-track-note.js, migration 795).
 * Stubbed pool: no query reaches MariaDB, nothing reaches Discord or a platform.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const presence = (await import('../events/presenceUpdate.js')).default;
const announce = await import('../core/feeds/announce-now.js');
const { noteAutoAdded, autoAddedSummary } = await import('../core/auto-track-note.js');
const { isTwitchChannelUrl, twitchLoginFromUrl } = await import('../core/auto-track-rules.js');
const { ActivityType } = await import('discord.js');

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const flat = (q) => String(q).replace(/\s+/g, ' ').trim();

// ── a tiny database: what automatic tracking reads and writes ──
const G_ON = '100000000000000101', G_OFF = '100000000000000102', G_NONE = '100000000000000103', G_BLOCK = '100000000000000104', G_ROLE = '100000000000000105';
const CH = '100000000000000201', ROLE = '100000000000000301';
const U = (n) => `1000000000000004${String(n).padStart(2, '0')}`;
const db = {
    streamers: [],
    subs: [],
    changes: [],
    stamped: [],
    autoTrack: [
        { auto_id: 1, guild_id: G_ON, role_id: null, announcement_channel_id: CH, live_role_id: null, min_level: 0, enabled: 1, delete_on_end: 1, edit_on_end: 0, grant_streamer_role: 0, track_youtube: 0, track_kick: 0 },
        { auto_id: 2, guild_id: G_OFF, role_id: null, announcement_channel_id: CH, live_role_id: null, min_level: 0, enabled: 0, delete_on_end: 1, edit_on_end: 0, grant_streamer_role: 0, track_youtube: 0, track_kick: 0 },
        { auto_id: 4, guild_id: G_BLOCK, role_id: null, announcement_channel_id: CH, live_role_id: null, min_level: 0, enabled: 1, delete_on_end: 1, edit_on_end: 0, grant_streamer_role: 0, track_youtube: 0, track_kick: 0 },
        { auto_id: 5, guild_id: G_ROLE, role_id: ROLE, announcement_channel_id: CH, live_role_id: null, min_level: 0, enabled: 1, delete_on_end: 1, edit_on_end: 0, grant_streamer_role: 0, track_youtube: 0, track_kick: 0 },
    ],
    blocklist: [
        { id: 1, guild_id: G_BLOCK, platform: 'twitch', platform_user_id: null, username: 'blocked_channel', streamer_discord_id: null },
        { id: 2, guild_id: G_BLOCK, platform: 'twitch', platform_user_id: null, username: 'other_channel', streamer_discord_id: U(40) },
    ],
};
let nextId = 9000;
const streamerById = (id) => db.streamers.find((s) => s.streamer_id === id) || {};
function seedStreamer(login, discordUserId = null) {
    const row = { streamer_id: nextId++, platform: 'twitch', platform_user_id: String(nextId), username: login, discord_user_id: discordUserId };
    db.streamers.push(row);
    return row;
}
function answer(q, p = []) {
    const s = flat(q);
    if (/^SELECT \* FROM guild_streamer_auto_track WHERE guild_id = \? AND enabled = 1/.test(s)) return [db.autoTrack.filter((c) => c.guild_id === p[0] && c.enabled)];
    if (/FROM guild_streamer_blocklist$/.test(s)) return [db.blocklist];
    if (/^SELECT (platform_user_id|streamer_id) FROM streamers WHERE platform = \? AND LOWER\(username\) = \?/.test(s)) {
        return [db.streamers.filter((r) => r.platform === p[0] && r.username.toLowerCase() === p[1])];
    }
    // "has this member a stream on this server's list already": by the member, before the query by the channel's name
    if (/^SELECT sub\.subscription_id FROM subscriptions sub JOIN streamers s .*LOWER\(s\.username\) = \?/.test(s)) {
        return [db.subs.filter((x) => x.guild_id === p[0] && streamerById(x.streamer_id).username?.toLowerCase() === p[1])];
    }
    if (/^SELECT sub\.subscription_id FROM subscriptions sub JOIN streamers s .*discord_user_id/.test(s)) {
        return [db.subs.filter((x) => x.guild_id === p[0] && streamerById(x.streamer_id).discord_user_id === p[1] && !(/tracking_origin <> 'member'/.test(s) && x.origin === 'member'))];
    }
    if (/^INSERT INTO subscriptions \(guild_id, streamer_id, announcement_channel_id/.test(s)) {
        db.subs.push({ subscription_id: nextId++, guild_id: p[0], streamer_id: p[1], announcement_channel_id: p[2], origin: /'member'\)$/.test(s) ? 'member' : null });
        return [{ insertId: nextId, affectedRows: 1 }];
    }
    if (/^UPDATE streamers SET discord_user_id = \? WHERE streamer_id = \?/.test(s)) { streamerById(p[1]).discord_user_id = p[0]; return [{ affectedRows: 1 }]; }
    if (/^UPDATE subscriptions SET auto_added_at = NOW\(\) WHERE guild_id = \? AND streamer_id = \? AND auto_added_at IS NULL$/.test(s)) { db.stamped.push(p); return [{ affectedRows: 1 }]; }
    if (/^INSERT INTO dashboard_changes \(guild_id, user_id, user_name, page, method, route, summary/.test(s)) {
        db.changes.push({ guild_id: p[0], user_id: p[1], user_name: p[2], page: p[3], method: p[4], route: p[5], summary: p[6], revertable: p[8] });
        return [{ insertId: nextId++, affectedRows: 1 }];
    }
    if (/^(INSERT|UPDATE|DELETE)/.test(s)) return [{ affectedRows: 1 }];
    return [[]];
}
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
pool.execute = async (q, p) => answer(q, p);
pool.query = async (q, p) => answer(q, p);
pool.getConnection = async () => ({ query: async (q, p) => answer(q, p), execute: async (q, p) => answer(q, p), release() {} });
announce._resetForTest();
announce._setPublishForTest(() => false);   // no bus and no handler here: a request for a check now is dropped
after(async () => { announce._resetForTest(); Object.assign(pool, real); await pool.end().catch(() => {}); });

function member(id, { bot = false, roles = [] } = {}) {
    return { id, user: { id, tag: `member-${id.slice(-2)}`, bot }, roles: { cache: { has: (r) => roles.includes(r) }, add: async () => {} } };
}
function guild(id, members) {
    return {
        id, memberCount: members.length,
        members: { cache: new Map(members.map((m) => [m.id, m])), fetch: async (u) => members.find((m) => m.id === u) || null },
        roles: { cache: new Map() },
    };
}
async function shows(guildId, m, url, { type = ActivityType.Streaming, before = null } = {}) {
    const g = guild(guildId, [m]);
    const client = { guilds: { cache: new Map([[g.id, g]]) }, isDefaultBot: false };
    const old = before ? { activities: [{ type: ActivityType.Streaming, name: 'Twitch', url: before }] } : null;
    await presence.execute(old, { guild: g, client, member: m, user: m.user, status: 'online', activities: [{ type, name: 'Twitch', url }] });
}
const subsIn = (guildId) => db.subs.filter((s) => s.guild_id === guildId);

test('the first time a member is seen streaming, their channel is added once, marked, and written to the history', async () => {
    const channel = seedStreamer('first_channel');
    const m = member(U(1));
    await shows(G_ON, m, 'https://www.twitch.tv/First_Channel');

    assert.equal(subsIn(G_ON).length, 1);
    assert.deepEqual([subsIn(G_ON)[0].streamer_id, subsIn(G_ON)[0].announcement_channel_id, subsIn(G_ON)[0].origin], [channel.streamer_id, CH, 'member']);
    assert.equal(channel.discord_user_id, U(1), 'linked to the member, as the rows of automatic tracking are');
    assert.deepEqual(db.stamped, [[G_ON, channel.streamer_id]], 'marked as added automatically');
    assert.equal(db.changes.length, 1);
    const [line] = db.changes;
    assert.deepEqual([line.guild_id, line.user_id, line.user_name, line.page, line.method, line.revertable], [G_ON, null, 'Auto-track', 'streamers', 'AUTO', 0]);
    assert.equal(line.summary, 'Added automatically: first_channel on Twitch, the first time Discord showed a member streaming there.');
    assert.ok(!line.summary.includes(U(1)), 'the line names the channel, not the member');

    // Their status coming and going adds nothing more: within the half hour nothing is looked at, and after it they are on the list.
    await shows(G_ON, m, 'https://www.twitch.tv/first_channel');
    await shows(G_ON, member(U(2)), 'https://www.twitch.tv/first_channel');
    assert.equal(subsIn(G_ON).length, 1, 'a channel is on a list once, whoever streams on it');
    assert.equal(db.changes.length, 1);
});

test('one add for each member: somebody who has a stream on the list gets no second one', async () => {
    const theirs = seedStreamer('their_channel', U(3));
    db.subs.push({ subscription_id: nextId++, guild_id: G_ON, streamer_id: theirs.streamer_id, origin: 'member' });
    seedStreamer('second_channel');
    const before = db.changes.length;
    await shows(G_ON, member(U(3)), 'https://www.twitch.tv/second_channel');
    assert.deepEqual(subsIn(G_ON).filter((s) => streamerById(s.streamer_id).username === 'second_channel'), []);
    assert.equal(db.changes.length, before);
});

test('a status that only goes on is not a start: somebody already streaming before is left alone', async () => {
    seedStreamer('long_running');
    await shows(G_ON, member(U(4)), 'https://www.twitch.tv/long_running', { before: 'https://www.twitch.tv/long_running' });
    assert.deepEqual(subsIn(G_ON).filter((s) => streamerById(s.streamer_id).username === 'long_running'), []);
});

test('bots are never added', async () => {
    seedStreamer('bot_channel');
    await shows(G_ON, member(U(5), { bot: true }), 'https://www.twitch.tv/bot_channel');
    assert.deepEqual(subsIn(G_ON).filter((s) => streamerById(s.streamer_id).username === 'bot_channel'), []);
});

test('switched off, or never switched on: nobody is added', async () => {
    seedStreamer('quiet_channel');
    await shows(G_OFF, member(U(6)), 'https://www.twitch.tv/quiet_channel');
    await shows(G_NONE, member(U(7)), 'https://www.twitch.tv/quiet_channel');
    assert.deepEqual([subsIn(G_OFF), subsIn(G_NONE)], [[], []]);
    assert.ok(db.changes.every((c) => c.guild_id === G_ON));
});

test('a rule for one role adds only members with that role', async () => {
    seedStreamer('role_channel');
    seedStreamer('norole_channel');
    await shows(G_ROLE, member(U(8)), 'https://www.twitch.tv/norole_channel');
    assert.deepEqual(subsIn(G_ROLE), []);
    await shows(G_ROLE, member(U(9), { roles: [ROLE] }), 'https://www.twitch.tv/role_channel');
    assert.deepEqual(subsIn(G_ROLE).map((s) => streamerById(s.streamer_id).username), ['role_channel']);
});

test('the blocked streamers list is kept: by channel, and by Discord member', async () => {
    seedStreamer('blocked_channel');
    seedStreamer('fine_channel');
    seedStreamer('open_channel');
    await shows(G_BLOCK, member(U(41)), 'https://www.twitch.tv/blocked_channel');
    await shows(G_BLOCK, member(U(40)), 'https://www.twitch.tv/fine_channel');
    assert.deepEqual(subsIn(G_BLOCK), [], 'neither the blocked channel nor the blocked member');
    await shows(G_BLOCK, member(U(42)), 'https://www.twitch.tv/open_channel');
    assert.deepEqual(subsIn(G_BLOCK).map((s) => streamerById(s.streamer_id).username), ['open_channel'], 'everybody else is added there');
});

test('only an address on the platform itself counts', async () => {
    seedStreamer('real_channel');
    const fake = [
        'https://example.org/twitch.tv/real_channel', 'https://twitch.tv.example.org/real_channel', 'https://example.org/?to=twitch.tv/real_channel',
        'https://twitch.tv@example.org/real_channel', 'https://nottwitch.tv/real_channel', 'twitch.tv/real_channel', 'javascript:twitch.tv/real_channel',
    ];
    let n = 50;
    for (const url of fake) {
        assert.equal(isTwitchChannelUrl(url), false, url);
        await shows(G_ON, member(U(n++)), url);
    }
    assert.deepEqual(subsIn(G_ON).filter((s) => streamerById(s.streamer_id).username === 'real_channel'), []);
    await shows(G_ON, member(U(n++)), 'https://www.twitch.tv/real_channel', { type: ActivityType.Playing });
    assert.deepEqual(subsIn(G_ON).filter((s) => streamerById(s.streamer_id).username === 'real_channel'), [], 'a game with a link is not a stream');

    for (const url of ['https://www.twitch.tv/real_channel', 'https://twitch.tv/Real_Channel/', 'http://m.twitch.tv/real_channel?x=1', 'https://www.twitch.tv/ab']) assert.equal(isTwitchChannelUrl(url), true, url);
    for (const url of ['https://www.twitch.tv/', 'https://www.twitch.tv/a', 'https://www.twitch.tv/has-dash', undefined, null, 42, '']) assert.equal(isTwitchChannelUrl(url), false, String(url));
    await shows(G_ON, member(U(n++)), 'https://www.twitch.tv/real_channel');
    assert.equal(subsIn(G_ON).filter((s) => streamerById(s.streamer_id).username === 'real_channel').length, 1);
});

test('the mobile address of Twitch names the same channel as the others', async () => {
    for (const url of ['https://m.twitch.tv/Mobile_Channel', 'http://m.twitch.tv/mobile_channel/home?x=1#top', 'https://www.twitch.tv/MOBILE_channel/', 'https://twitch.tv/mobile_channel']) {
        assert.equal(twitchLoginFromUrl(url), 'mobile_channel', url);
    }
    for (const url of ['https://m.twitch.tv/', 'https://m.twitch.tv/a', 'https://m.nottwitch.tv/mobile_channel', 'm.twitch.tv/mobile_channel', undefined, null]) assert.equal(twitchLoginFromUrl(url), null, String(url));
    const event = read('events/presenceUpdate.js');
    assert.match(event, /const twitchUsername = twitchLoginFromUrl\(twitchUrl\);/);
    assert.doesNotMatch(event, /twitchUrl\.replace\(/, 'the login is not cut out of the text of the address any more');

    seedStreamer('mobile_channel');
    await shows(G_ON, member(U(70)), 'https://m.twitch.tv/Mobile_Channel');
    const made = subsIn(G_ON).filter((s) => streamerById(s.streamer_id).username === 'mobile_channel');
    assert.equal(made.length, 1, 'somebody streaming from the phone is added like anybody else');
    assert.match(db.changes.at(-1).summary, /mobile_channel/, 'and the history says so');
});

test('the switch says the state it wants: two people saving "on" leave it on', async () => {
    const { default: router } = await import('../dashboard/routes/features/auto-track.js');
    const toggle = router.stack.find((l) => l.route?.path === '/:guildId/auto-track/configs/:autoId/toggle').route.stack.at(-1).handle;
    const rule = { auto_id: 1, guild_id: G_ON, role_id: null, live_role_id: null, min_level: 0, enabled: 1 };
    const writes = [];
    const was = pool.execute;
    pool.execute = async (q, p) => {
        const s = flat(q);
        if (/^SELECT \* FROM guild_streamer_auto_track WHERE auto_id = \? AND guild_id = \?$/.test(s)) return [[{ ...rule }]];
        if (/^SELECT enabled FROM guild_streamer_auto_track/.test(s)) return [[{ enabled: rule.enabled }]];
        if (/^UPDATE guild_streamer_auto_track SET enabled = \? WHERE auto_id = \? AND guild_id = \?$/.test(s)) { writes.push(p[0]); rule.enabled = p[0]; return [{ affectedRows: 1 }]; }
        return answer(q, p);
    };
    const save = async (body) => {
        const out = { status: 200, body: null, locals: {} };
        await toggle({ body, guildId: G_ON, params: { guildId: G_ON, autoId: '1' }, user: { id: U(1) }, guildObject: guild(G_ON, []) },
            { locals: out.locals, status(s) { out.status = s; return this; }, json(b) { out.body = b; } });
        return out;
    };
    try {
        const first = await save({ enabled: true });
        const second = await save({ enabled: true });
        assert.deepEqual([first.status, second.status, rule.enabled, writes], [200, 200, 1, []], 'on and on: still on, nothing written');
        assert.deepEqual([second.body.enabled, second.locals.changeLogged], [true, true], 'and no line in the history for no change');
        await save({ enabled: false });
        await save({ enabled: false });
        assert.deepEqual([rule.enabled, writes], [0, [0]], 'off and off: off, written once');
        await save({ enabled: true });
        assert.deepEqual([rule.enabled, writes], [1, [0, 1]]);
        // The Auto-track tab's own switch sends no body: the other way round, as before.
        await save(undefined);
        await save({});
        await save({ enabled: 'true' });
        assert.deepEqual([rule.enabled, writes], [0, [0, 1, 0, 1, 0]], 'only true or false is taken as the state that is wanted');
    } finally {
        pool.execute = was;
    }
    const page = read('dashboard/views/partials/manage/streaming.ejs');
    assert.match(page, /await call\('PATCH', '\/' \+ rule\.id \+ '\/toggle', \{ enabled: on \}\);/);
    assert.doesNotMatch(page, /if \(on !== rule\.on\) await call/);
});

test('the note: the mark, then one line of history; neither can stop the tracking', async () => {
    const calls = [];
    const fake = { execute: async (sql, p) => { calls.push([flat(sql), p]); return [{ affectedRows: 1 }]; } };
    const lines = [];
    const record = async (line) => { lines.push(line); return 77; };
    assert.equal(await noteAutoAdded({ guildId: G_ON, streamerId: 12, platform: 'youtube', name: 'SomeHandle' }, { db: fake, record }), true);
    assert.deepEqual(calls, [['UPDATE subscriptions SET auto_added_at = NOW() WHERE guild_id = ? AND streamer_id = ? AND auto_added_at IS NULL', [G_ON, 12]]]);
    assert.deepEqual(lines, [{ guildId: G_ON, user: { id: null, username: 'Auto-track' }, page: 'streamers', method: 'AUTO', route: 'auto-track',
        summary: 'Added automatically: SomeHandle on YouTube, the first time Discord showed a member streaming there.' }]);

    // An account that came along with another one of the same member is known by the platform's id.
    calls.length = 0;
    await noteAutoAdded({ guildId: G_ON, platform: 'kick', platformUserId: 555, name: 'kick_name', how: 'linked' }, { db: fake, record });
    assert.match(calls[0][0], /^UPDATE subscriptions sub JOIN streamers s ON s\.streamer_id = sub\.streamer_id SET sub\.auto_added_at = NOW\(\) WHERE sub\.guild_id = \? AND s\.platform = \? AND s\.platform_user_id = \? AND sub\.auto_added_at IS NULL$/);
    assert.deepEqual(calls[0][1], [G_ON, 'kick', '555']);
    assert.match(lines.at(-1).summary, /kick_name on Kick, with another account of the same member\.$/);
    assert.match(autoAddedSummary({ platform: 'kick', name: 'kick_name', how: 'signin' }), /for a member who signed in to that account\.$/);
    assert.ok(autoAddedSummary({ platform: 'twitch', name: 'x'.repeat(500) }).length < 220);

    // Before migration 795 there is no column: nothing is marked, the line is still written, nothing is thrown.
    const old = { execute: async () => { throw Object.assign(new Error("Unknown column 'auto_added_at'"), { code: 'ER_BAD_FIELD_ERROR' }); } };
    assert.equal(await noteAutoAdded({ guildId: G_ON, streamerId: 12, platform: 'twitch', name: 'some_name' }, { db: old, record }), true);
    const down = { execute: async () => { throw new Error('the database is away'); } };
    assert.equal(await noteAutoAdded({ guildId: G_ON, streamerId: 12, platform: 'twitch', name: 'some_name' }, { db: down, record: async () => { throw new Error('away'); } }), false);
    assert.equal(await noteAutoAdded({ guildId: G_ON, streamerId: 12, platform: 'twitch', name: 'some_name' }, { db: fake, record: async () => null }), false);
});

test('every way automatic tracking adds somebody leaves the note', () => {
    const presenceSrc = read('events/presenceUpdate.js');
    const twitch = presenceSrc.split('async function autoRegisterTwitch')[1];
    assert.ok(twitch.indexOf("'member')\"") < twitch.indexOf("noteAutoAdded({ guildId, streamerId, platform: 'twitch'"), 'after the row is made');
    assert.match(twitch, /noteAutoAdded\(\{ guildId, platform: s\.platform, platformUserId: s\.platformUserId, name: s\.username, how: 'linked' \}\)/);
    assert.match(twitch, /if \(!isTwitchChannelUrl\(newStreaming\.url\)\) return;/);
    const platforms = read('core/auto-track-platforms.js');
    assert.match(platforms, /noteAutoAdded\(\{ guildId, streamerId, platform: 'youtube', name \}\)/);
    assert.match(platforms, /noteAutoAdded\(\{ guildId, streamerId: c\.streamer_id, platform: 'kick', name: c\.username, how: 'signin' \}\)/);
    assert.match(read('core/bot-manager.js'), /GatewayIntentBits\.GuildPresences/, 'the status of members is something the bot is given already');
});

test('migration 795: one column, and no row from before is given a label nobody can vouch for', async () => {
    const mig = await import('../migrations/795_auto_added.js');
    const ran = [];
    const fresh = { query: async (sql) => { ran.push(flat(sql)); return [{}]; } };
    await mig.up(fresh);
    await mig.up(fresh);
    assert.deepEqual(ran, Array(2).fill('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS auto_added_at DATETIME DEFAULT NULL'), 'a second run, or one after a failed first, does the same harmless thing');
    const src = read('migrations/795_auto_added.js');
    assert.doesNotMatch(src.replace(/\/\*[\s\S]*?\*\//g, ''), /UPDATE|tracking_origin|link_source/, 'old rows are left empty: the origin and the link are written by other ways onto the list too');
    assert.doesNotMatch(src, /\d{17,20}|@[a-z]/i, 'no ids and no names in a migration');
    assert.equal(mig.default.up, mig.up);
    assert.equal(typeof mig.down, 'function');
});

test('the page: who was added automatically is said by the name, and the switch sits on the Streamers tab', () => {
    const page = read('dashboard/views/partials/manage/streaming.ejs');
    assert.match(page, /<% if \(streamer\.auto_added_at\) \{ %><span class="st-meta">Added automatically on <%= cfTime\.date\(streamer\.auto_added_at\) %><\/span><% \} %>/);
    const section = page.split('<section class="cf-section" id="cfk-auto-add"')[1].split('<section class="cf-section" id="cfk-live-members"')[0];
    const ids = [...section.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(ids.length >= 6 && ids.every((id) => id.startsWith('cfk-auto-add-')), ids.join(' '));
    assert.match(section, /class="cf-switch" role="switch" id="cfk-auto-add-on"[^>]*<%= atAnyOn \? ' checked' : '' %>>/, 'off until somebody switches it on');
    assert.match(section, /empty: 'Choose a channel'/);
    // It is the rule for any member of automatic tracking, not a second rule beside it.
    assert.match(page, /const atAny = atConfigs\.find\(c => !c\.role_id\) \|\| null;/);
    assert.match(section, /\/api\/guilds\/<%= guild\.id %>\/auto-track\/configs/);
    assert.match(section, /role_id: null, announcement_channel_id: channel/);
    assert.match(section, /call\('PATCH', '\/' \+ rule\.id \+ '\/toggle', \{ enabled: on \}\)/);
    assert.doesNotMatch(section, /live_role_id: [^n]|min_level: [^0]/, 'made here, it gives no role and asks no level');
    const words = section.split('<script>')[0].replace(/<%[\s\S]*?%>/g, '').replace(/<[^>]+>/g, ' ');
    assert.doesNotMatch(words, /!/);
    const list = read('dashboard/server.js');
    assert.match(list, /SELECT subscription_id, auto_added_at FROM subscriptions WHERE guild_id = \? AND auto_added_at IS NOT NULL/);
    assert.match(list, /if \(autoErr\.code !== 'ER_BAD_FIELD_ERROR'\)/, 'the list loads before the column is there');
});

async function renderPage(locals) {
    const { createViewEngine } = await import('../dashboard/services/view-engine.js');
    const { pauseState } = await import('../core/streamer-departure.js');
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, cache: false });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-added-'));
    const streamer = (name, autoAddedAt) => ({
        id: name, name, platforms: ['twitch'], is_live: false, discord_user_id: U(1), link_source: 'seen', auto_added_at: autoAddedAt,
        subscriptions: [{ subscription_id: name.length, platform: 'twitch', platform_username: name, pause: pauseState({ platform: 'twitch', paused: 0 }) }],
    });
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/streaming'))}) %>`);
        return await engine.renderFile(file, {
            guild: { id: G_ON, name: 'A server' }, roles: [{ id: ROLE, name: 'Streamers', hexColor: '#000000' }], channels: [{ id: CH, name: 'live', type: 0 }],
            voiceChannels: [], teamSubscriptions: [], twitchScheduleSyncs: [], scheduleTemplates: [], autoTrackConfigs: [], streamEndedSubs: [],
            settings: { default_edit_on_end: 0, default_delete_on_end: 1 }, twitchRoleSyncConfig: null, twitchRoleSyncMembers: [], twitchAnalyticsData: null,
            consolidatedStreamers: [streamer('seen_channel', new Date('2026-12-30T10:00:00Z')), streamer('hand_channel', null)], ...locals,
        });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const sectionOf = (html) => html.split('id="cfk-auto-add"')[1].split('id="cfk-live-members"')[0];

test('the page as it is drawn: off for a server that never switched it on, and the marked streamer says so', async () => {
    const html = await renderPage({});
    const section = sectionOf(html);
    assert.match(section, /id="cfk-auto-add-on"[^>]*data-no-savebar>/);
    assert.doesNotMatch(section, /id="cfk-auto-add-on"[^>]* checked/);
    assert.match(section, /const rule = \{ id: null, on: false \};/);
    assert.equal((html.match(/Added automatically on /g) || []).length, 1, 'only the one automatic tracking added');
    assert.match(html, /seen_channel<\/span>[\s\S]{0,400}?Added automatically on [^<]*2026/);
    assert.match(html, /id="cfk-paste-modal"/);
    assert.match(html, /<select id="cfk-paste-channel" class="form-select">\s*<option value="">Choose a channel<\/option>\s*<option value="100000000000000201"[^>]*>#live/);
    // The scripts of the page are scripts: a slip in one would stop every button under it.
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.ok(scripts.some((js) => js.includes("'cfk-paste-'")) && scripts.some((js) => js.includes("'cfk-auto-add-'")));
    for (const js of scripts) assert.doesNotThrow(() => new vm.Script(js), js.slice(0, 80));
    for (const text of [...section.matchAll(/<p class="cf-(?:section|row)-desc"[^>]*>([\s\S]*?)<\/p>/g)].map((m) => m[1].replace(/<[^>]+>/g, '').trim())) {
        assert.ok(text.length >= 30 && text.length <= 260, `${text.length}: ${text}`);
    }
});

test('the page as it is drawn: the rule for any member is the switch, with its channel and ping role', async () => {
    const rule = { guild_id: G_ON, announcement_channel_id: CH, live_role_id: null, min_level: 0, delete_on_end: 1, edit_on_end: 0, grant_streamer_role: 0, track_kick: 0 };
    const section = sectionOf(await renderPage({ autoTrackConfigs: [
        { ...rule, auto_id: 7, role_id: null, enabled: 1, ping_role_id: 'everyone', track_youtube: 0 },
        { ...rule, auto_id: 8, role_id: ROLE, enabled: 1, ping_role_id: null, track_youtube: 1 },
    ] }));
    assert.match(section, /id="cfk-auto-add-on"[^>]* checked>/);
    assert.match(section, /const rule = \{ id: 7, on: true \};/);
    assert.match(section, /<option value="100000000000000201"[^>]* selected>#live/);
    assert.match(section, /<option value="everyone" selected>@everyone/);
    assert.match(section, /YouTube is switched off in this rule/);
    assert.match(section, /One rule for a role is switched on under Auto-track\. Members with such a role are added whatever this switch says\./);

    const off = sectionOf(await renderPage({ autoTrackConfigs: [{ ...rule, auto_id: 7, role_id: null, enabled: 0, ping_role_id: ROLE, track_youtube: 1 }] }));
    assert.doesNotMatch(off, /id="cfk-auto-add-on"[^>]* checked/);
    assert.match(off, /const rule = \{ id: 7, on: false \};/, 'switched off, the rule is kept for the next time');
    assert.match(off, new RegExp(`<option value="${ROLE}"[^>]* selected[^>]*>Streamers`));
    assert.doesNotMatch(off, /YouTube is switched off|switched on under Auto-track/);
});
