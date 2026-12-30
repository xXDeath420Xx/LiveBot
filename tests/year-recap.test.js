import './fixtures/test-log-dir.js';
/*
 * "Your year in a picture" on Server insights (core/year-recap.js, utils/recap-card.js, dashboard/routes/features/insights.js): what is
 * worth showing, since when each number counts, which channels and members may be named, and that nothing is posted before somebody
 * presses Post. No database, no Discord: rows are made up, the server is a real discord.js one built from a made-up payload.
 */
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { PermissionFlagsBits as P } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { createRestClient, hydrateGuild } = await import('../core/bot-bridge/raw.js');
const { loadYearRecap, recapPeriod, sinceWords, openToReaders, recapPicture, without, inText, MIN_FACTS } = await import('../core/year-recap.js');
const { renderRecapCard, tileRows } = await import('../utils/recap-card.js');
const { default: insights } = await import('../dashboard/routes/features/insights.js');
const { default: pool } = await import('../utils/db.js');

const id = (n) => `1000000000000000${String(n).padStart(2, '0')}`;
const G = id(1), BOT = id(2), OWNER = id(3), ADMIN = id(4), HELPER = id(5), GONE = id(6);
const MEMBER_ROLE = id(20), STAFF_ROLE = id(21), BOT_ROLE = id(22);
const GENERAL = id(30), STAFF = id(31), LOUNGE = id(32), ADULT = id(33), NEWS = id(34), VOICE = id(35), CLUB = id(36), THREAD = id(37);
const VIEW = P.ViewChannel, TALK = P.ViewChannel | P.SendMessages;
const bits = (n) => n.toString();
const role = (rid, position, permissions, name = 'role') => ({ id: rid, name, position, permissions: bits(permissions), color: 0, hoist: false, managed: false, mentionable: false });
const channel = (cid, name, overwrites = [], extra = {}) => ({ id: cid, name, type: 0, guild_id: G, position: Number(cid.slice(-2)), parent_id: null, permission_overwrites: overwrites, ...extra });
const deny = (who, n = VIEW) => ({ id: who, type: 0, allow: '0', deny: bits(n) });
const allow = (who, n = VIEW, type = 0) => ({ id: who, type, allow: bits(n), deny: '0' });
const member = (uid, username, roles = [], extra = {}) => ({ user: { id: uid, username, discriminator: '0', global_name: null, avatar: null, ...extra }, nick: null, avatar: null, roles, joined_at: '2026-01-01T00:00:00.000Z', flags: 0 });

/** `gated`: like a server behind verification, where only the Member role sees the channels. */
function server({ gated = false, memberCount = 250 } = {}) {
    const client = createRestClient({ token: null, user: { id: BOT, username: 'bot', discriminator: '0', avatar: null, bot: true }, botId: '1', botName: 'bot' });
    const open = gated ? [deny(G), allow(MEMBER_ROLE)] : [];
    const guild = hydrateGuild(client, {
        id: G, name: '꧁༺ The Night Owls ༻꧂', icon: null, owner_id: OWNER, member_count: memberCount, emojis: [], stickers: [], threads: [], features: [], premium_tier: 0,
        roles: [role(G, 0, TALK, '@everyone'), role(MEMBER_ROLE, 1, 0n), role(STAFF_ROLE, 2, 0n), role(BOT_ROLE, 3, P.Administrator)],
        channels: [
            channel(GENERAL, 'general', open), channel(STAFF, 'staff-room', [deny(G), allow(STAFF_ROLE)]), channel(LOUNGE, '『💬』𝓵𝓸𝓾𝓷𝓰𝓮', open),
            channel(ADULT, 'after-dark', open, { nsfw: true }), channel(NEWS, 'news', [...open, deny(G, P.SendMessages)], { type: 5 }),
            channel(VOICE, 'Talk', open, { type: 2, bitrate: 64000 }), channel(CLUB, 'club', [deny(G), allow(HELPER, VIEW, 1)]),
        ],
        me: member(BOT, 'bot', [BOT_ROLE], { bot: true }), owner: member(OWNER, 'owner'),
    });
    client.channels._add({ id: THREAD, name: 'a thread', type: 11, guild_id: G, parent_id: GENERAL, thread_metadata: { archived: false, auto_archive_duration: 60, archive_timestamp: '2026-12-01T00:00:00.000Z' } }, guild);
    const people = new Map([[ADMIN, member(ADMIN, 'admin', [STAFF_ROLE])], [HELPER, member(HELPER, 'helper')]].map(([uid, raw]) => [uid, guild.members._add(raw)]));
    guild.members.fetch = async (query) => {
        if (typeof query === 'string') { const m = guild.members.cache.get(query); if (!m) throw new Error('Unknown Member'); return m; }
        return new Map(query.user.map((u) => [u, people.get(u) ?? (Number(u.slice(-2)) >= 50 ? guild.members._add(member(u, `person${u.slice(-2)}`)) : null)]).filter(([, m]) => m));
    };
    return guild;
}

/** The database, by table: what each query of the recap gets. */
const RICH = {
    first: { server: '2025-11-21', messages: '2026-07-03', channels: '2026-08-24', voice: '2025-12-29', streams: '2026-10-03' },
    days: [{ day: '2026-03-14', messages: 1204, joined: 3 }, { day: '2026-07-01', messages: 800, joined: 40 }, { day: '2026-12-01', messages: '4', joined: 0 }],
    writers: 87, channels: [[GENERAL, 900], [STAFF, 800], [THREAD, 50], [LOUNGE, 400], [ADULT, 300], [CLUB, 200], [VOICE, 30], [NEWS, 9], [id(99), 5000]],
    emoji: [{ id: '😂', name: '😂', custom: 0, n: '300' }, { id: id(40), name: 'owl', custom: 1, n: '120' }, { id: '🔥', name: '🔥', custom: 0, n: '7' }],
    names: [GONE, id(50), id(51), id(52), id(53), id(54), id(55)], voice: { seconds: '180000', n: 12 }, streams: { n: 40, streamers: 3 }, then: { day: '2026-01-02', n: 128 },
};
const EMPTY = { first: { server: null }, days: [], writers: 0, channels: [], emoji: [], names: [], voice: { seconds: 0, n: 0 }, streams: { n: 0, streamers: 0 }, then: null };
const asked = [];
const database = (d) => ({ query: async (sql, params) => {
    asked.push([sql, params]);
    if (/AS server,/.test(sql)) return [[d.first]];
    if (/members_joined/.test(sql)) return [d.days];
    if (/^SELECT COUNT\(DISTINCT user_id\)/.test(sql)) return [[{ n: d.writers }]];
    if (/SELECT channel_id/.test(sql)) return [d.channels.map(([channel_id, n]) => ({ channel_id, n: String(n) }))];
    if (/FROM emoji_usage/.test(sql)) return [d.emoji];
    if (/^SELECT user_id/.test(sql)) return [d.names.map((user_id, i) => ({ user_id, n: 500 - i }))];
    if (/FROM voice_activity/.test(sql)) return [[d.voice]];
    if (/FROM stream_uptime|stream_uptime u/.test(sql)) return [[d.streams]];
    if (/server_stats_snapshots/.test(sql)) return [d.then ? [d.then] : []];
    throw new Error(`unexpected: ${sql}`);
} });
const NOW = Date.parse('2026-12-29T12:00:00Z');
const texts = (recap) => Object.fromEntries(recap.facts.map((f) => [f.key, f.text]));
beforeEach(() => { asked.length = 0; });

test('December and January are about the whole year, the months between about the year so far', () => {
    assert.deepEqual(recapPeriod(NOW), { year: 2026, soFar: false, from: '2026-01-01', to: '2026-12-29' });
    assert.deepEqual(recapPeriod(Date.parse('2027-01-05T12:00:00Z')), { year: 2026, soFar: false, from: '2026-01-01', to: '2026-12-31' });
    assert.deepEqual(recapPeriod(Date.parse('2027-03-05T12:00:00Z')), { year: 2027, soFar: true, from: '2027-01-01', to: '2027-03-05' });
});

test('since when a number counts, in words', () => {
    assert.equal(sinceWords('2026-07-03', '2026-01-01'), 'since July');
    assert.equal(sinceWords('2026-10-07', '2026-01-01'), 'since October');
    assert.equal(sinceWords('2026-07-14', '2026-01-01'), 'since 14 July');
    assert.equal(sinceWords('2026-01-06', '2026-01-01'), '');
    assert.equal(sinceWords(null, '2026-01-01'), '');
});

test('a busy server: every number with its own start, whatever month it is read in', async () => {
    const recap = await loadYearRecap(database(RICH), server(), { now: NOW });
    assert.equal(recap.title, 'Our year in numbers');
    assert.deepEqual(texts(recap), {
        messages: '2,008 messages', day: 'busiest day Saturday 14 March with 1,204 messages', joined: '43 joined', people: '87 people wrote since July',
        voice: '50 hours in voice by 12 people', streams: '40 streams by 3 streamers since October', members: '250 members, 122 more than in January',
        channels: 'busiest channels since July: #general, #💬 lounge, Talk', emoji: 'most used emoji since September: 😂, :owl:, 🔥',
        names: 'most active members since July: person50, person51, person52, person53, person54',
    });
    assert.equal(recap.facts.find((f) => f.key === 'channels').list.rows[0].n, 950, 'a thread counts for its channel');
    const january = await loadYearRecap(database({ ...RICH, first: { ...RICH.first, messages: '2026-07-14', voice: '2026-01-12' } }), server(), { now: Date.parse('2027-01-10T12:00:00Z') });
    assert.match(texts(january).people, /since 14 July$/);
    assert.match(texts(january).voice, /since 12 January$/);
});

test('a server the bot joined later says so once, not at every number', async () => {
    const recap = await loadYearRecap(database({ ...RICH, first: { ...RICH.first, server: '2026-10-14' } }), server(), { now: NOW });
    assert.equal(recap.title, 'Our year in numbers, since 14 October');
    assert.equal(texts(recap).people, '87 people wrote');
    assert.equal(texts(recap).streams, '40 streams by 3 streamers');
});

test('next year the channels come from the counts that are kept longer', async () => {
    await loadYearRecap(database({ ...RICH, first: { ...RICH.first, server: '2025-11-21', messages: '2027-06-20', channels: '2026-11-15' } }), server(), { now: Date.parse('2027-12-17T12:00:00Z') });
    assert.match(asked.find(([sql]) => /SELECT channel_id/.test(sql))[0], /FROM guild_channel_daily/);
});

test('a quiet server gets a small picture, and one where nothing happened none', async () => {
    const quiet = await loadYearRecap(database({ ...EMPTY, first: { ...RICH.first, server: '2026-10-14' }, days: [{ day: '2026-11-02', messages: 33, joined: 12 }], writers: 7, channels: [[GENERAL, 33]], voice: { seconds: 7200, n: 2 } }), server({ memberCount: 35 }), { now: NOW });
    assert.deepEqual(Object.keys(texts(quiet)), ['joined', 'people', 'members'], '33 messages, 2 hours and one channel are not worth a line');
    assert.equal(quiet.enough, true);
    const nothing = await loadYearRecap(database(EMPTY), server({ memberCount: 4 }), { now: NOW });
    assert.deepEqual([nothing.enough, nothing.facts.length], [false, 0]);
    const little = await loadYearRecap(database({ ...EMPTY, writers: 6 }), server({ memberCount: 40 }), { now: NOW });
    assert.deepEqual([little.enough, little.facts.length < MIN_FACTS], [false, true]);
});

test('members: only who may be named, and who is still here', async () => {
    const recap = await loadYearRecap(database(RICH), server(), { now: NOW });
    assert.doesNotMatch(texts(recap).names, new RegExp(GONE));
    const [sql] = asked.find(([q]) => /^SELECT user_id/.test(q));
    assert.match(sql, /NOT IN \(SELECT user_id FROM user_privacy_settings WHERE opt_out_message_logging = 1 OR opt_out_leaderboards = 1\)/);
    const guild = server();
    guild.members.fetch = async () => { throw new Error('Discord is busy'); };
    assert.equal(texts(await loadYearRecap(database(RICH), guild, { now: NOW })).names, undefined, 'no answer, no names');
});

test('a channel is named only when everybody who reads the post can open it', () => {
    const guild = server(), gated = server({ gated: true });
    const c = (g, cid) => g.channels.cache.get(cid);
    assert.deepEqual([GENERAL, LOUNGE, STAFF, ADULT, CLUB].map((x) => openToReaders(c(guild, x))), [true, true, false, false, false]);
    assert.equal(openToReaders(c(guild, GENERAL), c(guild, STAFF)), true, 'staff can open the public ones');
    assert.equal(openToReaders(c(guild, STAFF), c(guild, STAFF)), true);
    assert.equal(openToReaders(c(guild, STAFF), c(guild, GENERAL)), false);
    assert.equal(openToReaders(c(gated, LOUNGE)), false, 'behind verification not every member can');
    assert.equal(openToReaders(c(gated, LOUNGE), c(gated, GENERAL)), true, 'but everybody who sees #general can');
    assert.equal(openToReaders(c(gated, STAFF), c(gated, GENERAL)), false);
    assert.equal(openToReaders(c(gated, STAFF), c(gated, CLUB)), false, 'somebody let in by name may have no role at all');
});

test('the picture is drawn with what there is, also when Discord has the icon or an emoji no more', async () => {
    const guild = server(), recap = await loadYearRecap(database(RICH), guild, { now: NOW });
    const png = await recapPicture(guild, recap, { load: async () => { throw new Error('404'); } });
    const size = (b) => [b.readUInt32BE(16), b.readUInt32BE(20)];
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.equal(size(png)[0], 1200);
    const small = await recapPicture(guild, without(recap, ['channels', 'emoji', 'names', 'people', 'voice', 'streams', 'members']));
    assert.ok(size(small)[1] < size(png)[1] / 2, 'fewer facts, smaller picture');
    assert.equal(size(await renderRecapCard({ name: '', year: 2026, title: '', accent: 'nonsense', tiles: [], lists: [] }))[0], 1200);
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map(tileRows), [[], [1], [2], [3], [2, 2], [3, 2], [3, 3], [3, 4]]);
    const said = inText(guild, recap);
    assert.match(said, /2026\. Our year in numbers: 2,008 messages; busiest day/);
    assert.ok(inText({ name: 'x'.repeat(2000) }, recap).length <= 1024);
});

// ── the page's requests ──
const real = { query: pool.query, execute: pool.execute };
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
async function page(guild, userId, work) {
    const app = express();
    app.use((req, res, next) => { req.user = { id: userId }; req.guildObject = guild; next(); });
    app.use(insights);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const at = `http://127.0.0.1:${srv.address().port}/manage/${G}/insights/recap`;
    try { return await work((path = '', body) => fetch(at + path, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })); } finally { srv.close(); }
}
/** Collects what would be posted. */
function watch(guild) {
    const sent = [];
    for (const c of guild.channels.cache.values()) c.send = async (m) => { sent.push([c.id, m]); return { url: `https://discord.com/channels/${G}/${c.id}/1` }; };
    return sent;
}

test('asking for the numbers and the picture posts nothing; Post does, once, and pings nobody', async () => {
    const guild = server(), sent = watch(guild);
    Object.assign(pool, database(RICH));
    await page(guild, OWNER, async (ask) => {
        const d = await (await ask()).json();
        assert.equal(d.enough, true);
        assert.ok(d.facts.length > MIN_FACTS && d.facts.every((f) => f.label && f.text && !('tile' in f)));
        assert.deepEqual(d.channels.map((c) => c.name), ['general', 'staff-room', '『💬』𝓵𝓸𝓾𝓷𝓰𝓮', 'after-dark', 'news', 'club']);
        const picture = await ask('/picture?leave=names');
        assert.equal(picture.headers.get('content-type'), 'image/png');
        assert.match(picture.headers.get('cache-control'), /no-store/);
        assert.equal((await ask('/picture?leave=messages,day,joined,people,voice,streams,members,channels,emoji,names')).status, 404);
        assert.equal(sent.length, 0);

        const posted = await (await ask('', { channel: GENERAL, leave: ['names'], text: ' Thank you @everyone ' })).json();
        assert.deepEqual(posted, { channel: 'general', url: `https://discord.com/channels/${G}/${GENERAL}/1` });
        const [[where, message]] = sent;
        assert.deepEqual([where, message.content, message.allowedMentions, message.files.length, message.files[0].name], [GENERAL, 'Thank you @everyone', { parse: [] }, 1, 'our-2026.png']);
        assert.match(message.files[0].description, /2,008 messages/);
        assert.doesNotMatch(message.files[0].description, /most active members/);
        assert.equal(sent.length, 1);

        assert.equal((await ask('', { channel: VOICE })).status, 400);
        assert.equal((await ask('', { channel: id(98) })).status, 400);
        assert.equal((await ask('', { channel: GENERAL, text: 'x'.repeat(2001) })).status, 400);
        assert.equal(sent.length, 1);
    });
});

test('the bot posts only where this person could write themselves', async () => {
    const guild = server(), sent = watch(guild);
    Object.assign(pool, database(RICH));
    await page(guild, HELPER, async (ask) => {
        const { channels } = await (await ask()).json();
        assert.deepEqual(channels.map((c) => c.name), ['general', '『💬』𝓵𝓸𝓾𝓷𝓰𝓮', 'after-dark', 'club'], 'not in the staff room, not in the news');
        const res = await ask('', { channel: NEWS });
        assert.equal(res.status, 400);
        assert.match((await res.json()).error, /where both you and the bot can write/);
    });
    assert.equal(sent.length, 0);
});

test('a server the bot has lost gets a sentence, not a broken page', async () => {
    await page(null, OWNER, async (ask) => {
        const res = await ask();
        assert.equal(res.status, 503);
        assert.match((await res.json()).error, /not connected to this server/);
    });
});
