import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import express from 'express';
import pool from '../utils/db.js';
import { miniDb } from './fixtures/mini-sql.js';
import * as R from '../core/stream-roundup.js';
import { getConfig, invalidateGuild, setConfig } from '../core/feature-config.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { setFeatureState } from '../core/feature-flags.js';
import { invalidateStreamerBlocklist } from '../core/streamer-blocklist.js';
import { _resetForTest as forgetLinkColumns } from '../core/streamer-links.js';
import { handleRoundup } from '../commands/community/social-history-handler.js';
import { pageParts } from '../dashboard/middleware/page-parts.js';
import api from '../dashboard/routes/api/features/stream-roundup.js';
import { postLine, showPost } from '../core/post-previews/index.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001';
const [NEWS, OTHER] = ['200000000000000001', '200000000000000002'];
const [ANN, BEA, CID, DEE, EVE] = ['300000000000000001', '300000000000000002', '300000000000000003', '300000000000000004', '300000000000000005'];
const QUIET_ROLE = '400000000000000001';
const HOUR = 3_600_000;
const at = (s) => Date.parse(`${s}Z`);
const DECEMBER = { from: at('2026-12-01T00:00'), to: at('2027-01-01T00:00') };

// ── counting ────────────────────────────────────────────────────────────────────────────────

const stream = (person, platform, username, start, hours, more = {}) => ({ person, platform, username, start: at(start), end: at(start) + hours * HOUR, game: 'Tide Runner', peak: null, ...more });

test('a stream on two platforms at once is one stream, and its time counts once', () => {
    const c = R.countMonth([
        stream('ann', 'kick', 'ann_k', '2026-12-05T18:01', 4, { game: 'Just Chatting' }),
        stream('ann', 'twitch', 'ann_plays', '2026-12-05T18:00', 3, { peak: 12 }),
        stream('ann', 'twitch', 'ann_plays', '2026-12-06T18:00', 2),
    ], DECEMBER);
    const [ann] = c.people;
    assert.deepEqual([ann.username, ann.streams, Math.round(ann.ms / 60_000), ann.peak], ['ann_plays', 2, 4 * 60 + 1 + 120, 12], 'named after the Twitch channel, 18:00 to 22:01 once');
    assert.deepEqual(c.games, [{ name: 'Tide Runner', streams: 2, people: 1 }]);
    assert.deepEqual([c.streams, Math.round(c.longest.ms / 60_000), c.longest.game], [2, 241, 'Tide Runner']);
});

test('only the part inside the month counts, and the order is time live, never viewers', () => {
    const c = R.countMonth([
        stream('big', 'twitch', 'huge_name', '2026-12-10T10:00', 2, { peak: 90_000 }),
        stream('small', 'twitch', 'small_name', '2026-12-10T10:00', 5, { peak: 3 }),
        stream('late', 'twitch', 'late', '2026-12-31T22:00', 6),
        stream('early', 'twitch', 'early', '2026-11-30T23:00', 4),
        stream('gone', 'twitch', 'gone', '2026-11-30T10:00', 4),
        stream('nothing', 'twitch', 'nothing', '2026-12-03T10:00', 0),
    ], DECEMBER);
    assert.deepEqual(c.people.map((p) => [p.username, p.ms / HOUR]), [['small_name', 5], ['early', 3], ['huge_name', 2], ['late', 2]]);
    assert.equal(c.longest.person.username, 'small_name');
});

test('the month and its hour are the server\'s own, also over New Year', () => {
    const jan = at('2027-01-01T07:30');
    const la = R.monthOf(jan, 'America/Los_Angeles');       // there it is still 31 December, 23:30
    assert.deepEqual([la.key, la.name, new Date(la.from).toISOString()], ['2026-11', 'November 2026', '2026-11-01T07:00:00.000Z']);
    const utc = R.monthOf(jan, 'UTC');
    assert.deepEqual([utc.key, utc.from, utc.to], ['2026-12', DECEMBER.from, DECEMBER.to]);
    const due = (now, tz) => { const d = R.dueTimes(at(now), tz, 12); return [d.due, d.next].map((t) => new Date(t).toISOString().slice(0, 16)); };
    assert.deepEqual(due('2027-01-01T07:30', 'UTC'), ['2027-01-01T12:00', '2027-01-01T12:00']);
    assert.deepEqual(due('2027-01-01T12:00', 'UTC'), ['2027-01-01T12:00', '2027-02-01T12:00']);
    assert.deepEqual(due('2026-12-20T00:00', 'UTC+5:30'), ['2026-12-01T06:30', '2027-01-01T06:30'], 'an older fixed offset works too');
});

// ── a server ────────────────────────────────────────────────────────────────────────────────

let db, sent, failing, channels, guild;
const session = (streamer_id, start, hours, more = {}) => ({ streamer_id, stream_start: new Date(at(start)), stream_end: new Date(at(start) + hours * HOUR), last_seen_at: new Date(at(start) + hours * HOUR), game: 'Tide Runner', peak_viewers: 20, ...more });
const streamer = (streamer_id, platform, username) => ({ streamer_id, platform, username, platform_user_id: String(streamer_id), discord_user_id: null, discord_link_source: null });
/** Followed here; `who`: the member it is in this server (core/streamer-links.js). */
const follows = (streamer_id, who = null) => ({ guild_id: G, streamer_id, paused: 0, departed_reason: null, linked_user_id: who, link_source: who && 'staff' });

test.beforeEach(() => {
    db = miniDb({
        guild_feature_config: [], guild_settings: [], guilds: [{ guild_id: G, stream_ignored_roles: null }], stream_roundup_posts: [],
        streamers: [streamer(1, 'twitch', 'ann_plays'), streamer(2, 'kick', 'ann_k'), streamer(3, 'twitch', 'bea_live'), streamer(4, 'youtube', 'cidvids'), streamer(5, 'twitch', 'dee'), streamer(6, 'twitch', 'eve'), streamer(7, 'twitch', 'elsewhere')],
        subscriptions: [follows(1, ANN), follows(2, ANN), follows(3, BEA), follows(4, CID), follows(5), follows(6, EVE)],
        stream_uptime: [session(1, '2026-12-05T18:00', 3), session(2, '2026-12-05T18:00', 4), session(3, '2026-12-08T10:00', 14, { game: 'Glass_Cove', peak_viewers: 400 }), session(4, '2026-12-09T10:00', 1, { peak_viewers: null }), session(5, '2026-12-10T10:00', 2), session(6, '2026-12-11T10:00', 6), session(7, '2026-12-11T10:00', 20)],
        user_privacy_settings: [], viewer_privacy_optouts: [], guild_streamer_blocklist: [], global_streamer_blocklist: [], guild_feature_flags: [],
    }, { keys: { guild_feature_config: ['guild_id', 'feature_key'], stream_roundup_posts: ['guild_id', 'month'] }, defaults: { stream_roundup_posts: { channel_id: null, message_id: null } } });
    db.on(/^SHOW COLUMNS FROM subscriptions/, () => [{ Field: 'linked_user_id' }]);
    forgetLinkColumns();
    pool.execute = db.execute; pool.query = db.query;
    [sent, failing] = [[], false];
    const channel = (id, name) => ({ id, name, isTextBased: () => true, permissionsFor: () => new PermissionsBitField([P.ViewChannel, P.SendMessages, P.EmbedLinks]), send: async (m) => { if (failing) throw new Error('Internal Server Error'); sent.push([id, m]); return { id: '900000000000000001' }; } });
    channels = new Map([[NEWS, channel(NEWS, 'news')]]);
    const roles = { [EVE]: [QUIET_ROLE] };
    guild = {
        id: G, channels: { cache: channels, fetch: async () => null },
        members: { me: { displayName: 'Helper bot' }, fetch: async ({ user }) => new Collection(user.map((id) => [id, { roles: { cache: new Collection((roles[id] || []).map((r) => [r, { id: r }])) } }])) },
    };
    globalThis.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, guild]]) } }) };
    invalidateGuild(G); invalidateStreamerBlocklist();
});
const december = (options) => R.roundupMessage(guild, R.monthOf(at('2027-01-01T13:00'), 'UTC'), options);
const embed = (message) => message.embeds[0].toJSON();
const set = (patch) => setConfig(R.FEATURE, G, patch);

test('the message: time live in order, everybody once, no viewer numbers and no pings', async () => {
    const message = await december();
    const e = embed(message);
    assert.equal(e.title, 'Streams in December 2026');
    assert.equal(e.description, ['5 streamers, 5 streams, 27 hours live.', '', '**Most time live**',
        '1. [bea\\_live](https://twitch.tv/bea_live): 14 hours in 1 stream', '2. [eve](https://twitch.tv/eve): 6 hours in 1 stream', '3. [ann\\_plays](https://twitch.tv/ann_plays): 4 hours in 1 stream',
        '4. [dee](https://twitch.tv/dee): 2 hours in 1 stream', '5. [cidvids](https://www.youtube.com/@cidvids): 1 hour in 1 stream'].join('\n'));
    assert.deepEqual(e.fields.map((f) => [f.name, f.value]), [
        ['Favourite games', 'Tide Runner: 4 streams by 4 streamers\nGlass\\_Cove: 1 stream by 1 streamer'],
        ['Longest stream', '[bea\\_live](https://twitch.tv/bea_live): 14h 00m on December 8, Glass\\_Cove'],
    ]);
    assert.deepEqual(message.allowedMentions, { parse: [] });

    const shown = embed(await december({ viewers: true })).description;
    assert.match(shown, /1\. \[bea.*, up to 400 viewers\n2\. \[eve.*, up to 20 viewers/);
    assert.match(shown, /cidvids\): 1 hour in 1 stream$/, 'a number that was never seen is not shown as 0');
});

test('more than ten streamers: the others are named too, as many as fit', () => {
    const message = (n, name) => embed(R.roundupPayload(G, { name: 'December 2026' }, R.countMonth(Array.from({ length: n }, (_, i) => stream(`p${i}`, 'twitch', name(i), '2026-12-02T10:00', 1)), DECEMBER))).description;
    assert.match(message(12, (i) => `st${String(i).padStart(2, '0')}`), /\n10\. \[st09\].*\n\nAlso live: st10, st11$/);
    const many = message(400, (i) => `streamer_number_${i}`);
    assert.match(many, /^400 streamers, 400 streams, 400 hours live\./);
    assert.match(many, /\n\nAlso live: .*streamer\\_number\\_\d+ and 3\d\d more$/);
    assert.ok(message(400, (i) => `${'_'.repeat(90)}${i}`).length <= 4096, 'Discord\'s limit, also with the longest names');
});

test('left out: paused, off the list, blocked, never announced, and whoever asked not to be shown', async () => {
    const who = async () => [...embed(await december()).description.matchAll(/\d+\. \[([^\]]+)\]/g)].map((m) => m[1].replace(/\\/g, ''));
    assert.deepEqual(await who(), ['bea_live', 'eve', 'ann_plays', 'dee', 'cidvids']);
    db.tables.subscriptions.find((s) => s.streamer_id === 5).paused = 1;
    db.tables.subscriptions.find((s) => s.streamer_id === 4).departed_reason = 'manual';
    assert.deepEqual(await who(), ['bea_live', 'eve', 'ann_plays']);
    db.tables.guilds[0].stream_ignored_roles = JSON.stringify([QUIET_ROLE]);
    assert.deepEqual(await who(), ['bea_live', 'ann_plays']);
    db.tables.user_privacy_settings.push({ user_id: BEA, opt_out_leaderboards: 1 });
    assert.deepEqual(await who(), ['ann_plays']);
    db.tables.viewer_privacy_optouts.push({ platform: 'kick', platform_user_id: '2', login: null, level: 'all' });
    assert.equal(await december(), null, 'one account that opted out takes the whole person out');
    db.tables.viewer_privacy_optouts[0].level = 'chat';
    assert.deepEqual(await who(), ['ann_plays'], '"Don\'t keep my chat" is about chat');
    db.tables.guild_streamer_blocklist.push({ id: 1, guild_id: G, platform: 'twitch', platform_user_id: '1', username: 'ann_plays' });
    invalidateStreamerBlocklist();
    assert.equal(await december(), null);
});

test('who a streamer is comes from this server; an opt-out counts by the link of any server', async () => {
    const names = async () => [...embed(await december()).description.matchAll(/\d+\. \[([^\]]+)\]/g)].map((m) => m[1].replace(/\\/g, ''));
    // Another server says that dee is Ann too: here they stay two people.
    db.tables.subscriptions.push({ ...follows(5, ANN), guild_id: '100000000000000002' });
    assert.deepEqual(await names(), ['bea_live', 'eve', 'ann_plays', 'dee', 'cidvids']);
    // Dee opted out, and only the other server knows that the channel is theirs.
    db.tables.subscriptions.at(-1).linked_user_id = DEE;
    db.tables.user_privacy_settings.push({ user_id: DEE, opt_out_leaderboards: 1 });
    assert.deepEqual(await names(), ['bea_live', 'eve', 'ann_plays', 'cidvids']);
    // Signed in to the account themselves: counts here, whatever the server's own link says.
    Object.assign(db.tables.streamers[2], { discord_user_id: DEE, discord_link_source: 'signin' });
    assert.deepEqual(await names(), ['eve', 'ann_plays', 'cidvids']);
});

test('an opt-out by name counts too (YouTube has no id here), and what cannot be read stops the post', async () => {
    db.tables.viewer_privacy_optouts.push({ platform: 'youtube', platform_user_id: 'UCaaaaaaaaaaaaaaaaaaaaaa', login: 'cidvids', level: 'all' });
    assert.doesNotMatch(embed(await december()).description, /cidvids/);
    await set({ enabled: 1, channel_id: NEWS });
    await R.startRoundup(G, { now: at('2026-12-20T10:00') });
    delete db.tables.viewer_privacy_optouts;
    await assert.rejects(() => R.postRoundupIfDue(G, { now: at('2027-01-01T12:05') }));
    assert.equal(sent.length, 0);
    assert.ok(!db.tables.stream_roundup_posts.some((r) => r.month === '2026-12'), 'and it is tried again');
});

test('posted once, on the 1st, at the chosen hour; off until somebody switches it on', async () => {
    const cycle = (now) => R.runRoundupCycle({ now: at(now) });
    await cycle('2027-01-01T12:05');
    assert.equal(sent.length, 0);
    await set({ enabled: 1 });
    assert.match(await R.startRoundup(G), /Choose a channel/);
    await set({ channel_id: NEWS, hour: 9 });
    assert.equal(await R.startRoundup(G, { now: at('2026-12-20T10:00') }), 'Next post: January 1 at 09:00 (UTC).');
    for (const t of ['2026-12-20T10:05', '2027-01-01T08:05']) await cycle(t);
    assert.equal(sent.length, 0, 'November ended before it was switched on');
    for (const t of ['2027-01-01T09:05', '2027-01-01T10:05', '2027-01-15T10:05']) await cycle(t);
    assert.equal(sent.length, 1);
    assert.deepEqual([sent[0][0], embed(sent[0][1]).title], [NEWS, 'Streams in December 2026']);
    await cycle('2027-02-01T09:05');
    assert.equal(sent.length, 1, 'a month without streams is skipped');
    assert.deepEqual(db.tables.stream_roundup_posts.map((r) => [r.month, r.message_id]), [['2026-11', null], ['2026-12', '900000000000000001'], ['2027-01', null]]);
    assert.match((await R.roundupStatus(G)).last, /December 2026/);
});

test('switched on in the morning of the 1st, before the hour: that post is the first', async () => {
    await set({ enabled: 1, channel_id: NEWS });
    assert.equal(await R.startRoundup(G, { now: at('2027-01-01T08:00') }), 'Next post: January 1 at 12:00 (UTC).');
    assert.equal(await R.postRoundupIfDue(G, { now: at('2027-01-01T12:05') }), 'posted');
});

test('Discord fails, or the channel is gone: tried again, and it still goes out after a new channel is chosen', async () => {
    await set({ enabled: 1, channel_id: NEWS });
    await R.startRoundup(G, { now: at('2026-12-20T10:00') });
    failing = true;
    assert.equal(await R.postRoundupIfDue(G, { now: at('2027-01-01T12:05') }), 'not sent');
    failing = false;
    const news = channels.get(NEWS);
    channels.delete(NEWS);
    assert.equal(await R.postRoundupIfDue(G, { now: at('2027-01-01T13:05') }), 'no channel');
    assert.match((await postLine(guild, 'stream-roundup', {})).line.text, /^Nothing comes yet: the channel is gone/);
    channels.set(OTHER, { ...news, id: OTHER });
    await set({ channel_id: OTHER });
    await R.startRoundup(G, { switchedOn: false, now: at('2027-01-02T10:00') });   // what saving the page does while it is on
    assert.equal(await R.postRoundupIfDue(G, { now: at('2027-01-02T10:05') }), 'posted');
    assert.equal(await R.postRoundupIfDue(G, { now: at('2027-01-02T11:05') }), 'done');
});

test('the catalog switches it on only with a channel, and then waits for the next month', async () => {
    assert.equal((await setFeatureState(G, 'stream_roundup', true)).needsSetup, true);
    await set({ channel_id: NEWS });
    assert.equal((await setFeatureState(G, 'stream_roundup', true)).ok, true);
    await R.runRoundupCycle();
    assert.equal(sent.length, 0);
    assert.equal(db.tables.stream_roundup_posts.length, 1);
});

test('/socials streamer roundup shows it to the person who asks, also with the monthly post off', async () => {
    const now = new Date();
    db.tables.stream_uptime = [];
    const said = [];
    const interaction = { guild, guildId: G, deferReply: async (o) => said.push(o), editReply: async (m) => said.push(m) };
    await handleRoundup(interaction);
    assert.match(said[1], /nothing to sum up yet/);
    db.tables.stream_uptime.push({ ...session(1, '2026-12-05T18:00', 3), stream_start: new Date(now.getTime() - 5_000), stream_end: null, last_seen_at: now });
    await handleRoundup(interaction);
    assert.equal(said[2].ephemeral, true);
    assert.match(embed(said[3]).title, /^Streams in \w+ \d{4} so far$/, 'nothing last month: this month so far');
    assert.equal(sent.length, 0);
});

test('what the page shows posts nothing, and follows the viewer switch before it is saved', async (t) => {
    const now = new Date();
    const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 10, 12));
    db.tables.stream_uptime = [{ ...session(1, '2026-12-05T18:00', 3), stream_start: last, stream_end: new Date(last.getTime() + 2 * HOUR), last_seen_at: null }];
    const app = express();
    app.use('/g/:guildId', (req, _res, next) => { req.guildObject = guild; next(); }, api);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => server.close());
    const get = async (p) => (await fetch(`http://127.0.0.1:${server.address().port}/g/${G}${p}`)).json();
    const plain = await showPost(guild, 'stream-roundup', { form: { enabled: true, channel_id: NEWS, hour: '9' } });
    assert.match(plain.messages[0].embeds[0].description, /ann\\_plays.*2 hours in 1 stream$/);
    assert.equal(plain.messages[0].username, 'Helper bot');
    assert.match(plain.note, /^Made from \w+ \d{4}\.$/);
    assert.match(plain.line.text, /^Next post: .+ 09:00, your server's time\.$/);
    assert.match((await showPost(guild, 'stream-roundup', { form: { show_viewers: true } })).messages[0].embeds[0].description, /up to 20 viewers$/);
    assert.equal(sent.length, 0);
    assert.equal(db.tables.stream_roundup_posts.length, 0);
    assert.deepEqual(await get('/'), { success: true, zone: 'UTC', last: null });
});

test('the page part: labels, every setting saved, the next post asked for again; its own name opens the Streamers page there', async () => {
    const { parseHTML } = await import('linkedom');
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ru-')), 'p.ejs');
    fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/_stream-roundup'))}) %>`);
    const html = engine.renderFile(file, { guild: { id: G }, channels: [{ id: NEWS, name: 'news', type: 0 }, { id: OTHER, name: 'Lounge', type: 2 }] });
    const { document, window } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    assert.doesNotMatch(html, /undefined|Lounge/);
    for (const c of document.querySelectorAll('input, select')) assert.ok(document.querySelector(`label[for="${c.id}"]`), c.id);
    assert.match(fs.readFileSync(path.join(views, 'partials/manage/streaming.ejs'), 'utf8'), /include\('_stream-roundup', \{ guild, channels \}\)/);

    Object.defineProperty(Object.getPrototypeOf(document.createElement('select')), 'value', { configurable: true, get() { return this.v ?? ''; }, set(v) { this.v = v; } });
    const calls = [];
    const asked = [];
    window.CFPostPreview = { reset: (row) => asked.push(JSON.parse(row.getAttribute('data-pp-fields'))) };
    const answers = {
        'GET /feature-config/stream-roundup': { config: { enabled: 1, channel_id: '299999999999999999', hour: 0, show_viewers: 1 } }, 'GET /stream-roundup': { zone: 'Europe/Berlin', last: 'Last post: November 2026.' },
        'PUT /feature-config/stream-roundup': { message: 'Monthly round-up updated. Next post: January 1 at 00:00 (Europe/Berlin).' },
    };
    const script = [...document.querySelectorAll('script')].map((s) => s.textContent).find((s) => s.includes('/stream-roundup'));
    vm.runInNewContext(script, { document, window, fetch: async (url, o) => { const key = `${o.method} ${url.replace(`/api/guilds/${G}`, '')}`; calls.push([key, o.body && JSON.parse(o.body)]); return { ok: true, json: async () => answers[key] }; } });
    const wait = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
    await wait();
    const $ = (id) => document.getElementById(`cfk-ru-${id}`);
    assert.deepEqual([$('hour').value, $('channel').value, $('last-desc').textContent], ['0', '299999999999999999', 'Last post: November 2026.'], 'midnight is a time, and a deleted channel stays visible');
    for (const id of Object.values(asked[0])) assert.ok(document.getElementById(id), id);
    $('save').dispatchEvent(new window.Event('click'));
    await wait();
    const [, body] = calls.find(([k]) => k.startsWith('PUT'));
    assert.deepEqual(Object.keys(body).sort(), FEATURE_SPECS['stream-roundup'].fields.map((f) => f.key).sort());
    assert.equal($('status').textContent, 'Saved. Next post: January 1 at 00:00 (Europe/Berlin).');
    assert.equal(asked.length, 2, 'when it is loaded and when it is saved');

    let to = null;
    pageParts()({ query: { page: 'stream-roundup' }, params: { guildId: G }, originalUrl: `/manage/${G}?page=stream-roundup` }, { redirect: (_, u) => { to = u; } }, () => {});
    assert.equal(to, `/manage/${G}?page=streamers#cfk-stream-roundup`);
    assert.match(html, /id="cfk-stream-roundup"/);
    assert.deepEqual(R.settingsOf(await getConfig(R.FEATURE, G)), { on: false, channelId: null, hour: 12, viewers: false });
});
