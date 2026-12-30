import './fixtures/test-log-dir.js';
/*
 * Community goals, tournaments, time capsules and the weekly recap, started from their pages: what a new admin does, and what comes out in
 * Discord. The real routes over tables in memory (fixtures/mini-mysql.js) and a server that keeps what is posted in it.
 */
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { miniSql, coinTables } from './fixtures/mini-mysql.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
process.env.WEEKLY_RECAP_OLLAMA = 'http://127.0.0.1:9#none';   // nothing may ask the AI here
const { default: pool } = await import('../utils/db.js');
const { default: apiRecap } = await import('../dashboard/routes/api/features/weekly-recap.js');
const { default: apiFeatures } = await import('../dashboard/routes/api/features/feature-config.js');
const { default: content } = await import('../dashboard/routes/features/content-management.js');
const { opensAfter, sealCapsule } = await import('../core/time-capsules.js');
const { postingChannel } = await import('../dashboard/services/guild-route.js');
const { parseOptions } = await import('../core/universal-commands.js');
const T = await import('../core/tournament-manager.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const id = (n) => `1000000000000000${String(n).padStart(2, '0')}`;
const G = id(1), OFF = id(9), BOT = id(2), ADMIN = id(3), HELPER = id(4), PLAYERS = [id(5), id(6), id(7)];
const NEWS = id(20), STAFF = id(21), QUIET = id(22), SECRET = id(23), ROLE = id(30);

let db, posts, server, base;
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection, bm: global.botManager };
beforeEach(async () => {
    posts = [];
    db = miniSql(coinTables({ more: {
        community_goals: { auto: 'id', defaults: { message_id: null, completed_at: null, progress_updated_at: null, created_at: null, reward_status: 'none' } },
        community_goal_payouts: { unique: [['goal_id', 'user_id']], defaults: { role_granted: 0 } },
        tournaments: { auto: 'id', defaults: { message_id: null, started_at: null, completed_at: null, winner_id: null, runner_up_id: null } },
        tournament_participants: { auto: 'id', unique: [['tournament_id', 'user_id']], defaults: { seed: null, registered_at: '2026-12-29' } },
        tournament_matches: { auto: 'id', defaults: { score: null, reported_by: null, reported_winner_id: null, reported_score: null, reported_at: null, confirm_deadline: null, report_message_id: null, disputed: 0, result_seq: null } },
        time_capsules: { auto: 'id', defaults: { revealed: 0 } },
        weekly_recap_config: {},
    } }));
    db.on(/FROM guild_feature_config/, (p) => (p.includes(OFF) ? [{ config: JSON.stringify({ enabled: false }) }] : []));
    db.on(/FROM guild_settings/, () => [{ timezone: 'Europe/Berlin' }]);
    db.on(/ORDER BY (FIELD|\(status)/, (p, sql) => db.rows(/FROM tournaments/.test(sql) ? 'tournaments' : 'community_goals').filter((r) => r.guild_id === p[0]).reverse());
    db.on(/COUNT\(\*\) AS n FROM tournament_participants WHERE tournament_id IN/, () => [...new Set(db.rows('tournament_participants').map((p) => p.tournament_id))].map((t) => ({ tournament_id: t, n: db.rows('tournament_participants').filter((p) => p.tournament_id === t).length })));
    db.on(/FROM message_stats WHERE guild_id = \? AND stat_date >= \? GROUP BY user_id/, () => [{ user_id: HELPER, amount: 12 }]);
    db.on(/FROM (activity_stats|message_stats|voice_activity|member_join_history|infractions|stream_uptime)/, (p, sql) => (/SUM\(message_count\) AS messages/.test(sql) ? [{ messages: 70, active_members: 4 }]
        : /SELECT user_id/.test(sql) ? [{ user_id: HELPER, c: 40 }] : /SELECT channel_id/.test(sql) ? [{ channel_id: NEWS, c: 50 }] : [{}]));
    Object.assign(pool, { execute: db.execute, query: db.query, getConnection: db.getConnection });
    global.botManager = { getClientForGuild: () => guild.client, getLocalClientForGuild: () => guild.client, getDefaultClient: () => guild.client };

    const app = express();
    app.use(express.json(), (req, res, next) => { req.user = { id: req.get('x-user') ?? ADMIN }; next(); });
    app.use('/api/guilds/:guildId/weekly-recap', apiRecap); app.use('/api/guilds/:guildId/feature-config', apiFeatures); app.use(content);
    server?.close();
    server = http.createServer(app).listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); global.botManager = real.bm; delete real.bm; Object.assign(pool, real); await pool.end().catch(() => {}); });
async function call(method, url, body, user = ADMIN) {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', 'x-user': user }, ...(body && { body: JSON.stringify(body) }) });
    return { status: r.status, ...await r.json() };
}
const API = `/api/guilds/${G}`;

// A server in Discord. Everybody can write in #news, only staff in #staff, and the bot not in #quiet.
const ALL = new PermissionsBitField([P.ViewChannel, P.SendMessages, P.EmbedLinks]), NONE = new PermissionsBitField([P.ViewChannel]);
const guild = { id: G, name: 'Fixture server', ownerId: id(99), memberCount: 40, premiumSubscriptionCount: 2, client: { user: { id: BOT } } };
const member = (uid, admin = false) => ({ id: uid, guild, user: { id: uid, bot: false, tag: uid }, displayName: `Member ${uid.slice(-1)}`, permissions: new PermissionsBitField(admin ? [P.ManageGuild] : []), roles: { highest: { position: 1 }, cache: new Collection() } });
const people = new Collection([member(ADMIN, true), member(HELPER), ...PLAYERS.map((p) => member(p))].map((m) => [m.id, m]));
guild.members = { me: { id: BOT }, cache: people, fetch: async (q) => (typeof q === 'object' ? people.filter((m) => q.user.includes(m.id)) : people.get(q) ?? Promise.reject(Object.assign(new Error('Unknown Member'), { code: 10007 }))) };
guild.roles = { cache: new Collection([[ROLE, { id: ROLE, name: 'Helper', permissions: new PermissionsBitField(), editable: true }]]) };
const channel = (cid, name, may) => ({ id: cid, name, guild, guildId: G, type: 0, isTextBased: () => true, isThread: () => false, toString: () => `<#${cid}>`,
    permissionsFor: (m) => (may(m) ? ALL : NONE),
    send: async (p) => { const m = { id: id(40 + posts.length), channel: name, ...p, edit: async (e) => Object.assign(m, e) }; posts.push(m); return m; },
    messages: { fetch: async (mid) => posts.find((m) => m.id === mid) } });
guild.channels = { cache: new Collection([channel(NEWS, 'news', () => true), channel(STAFF, 'staff', (m) => m.id === BOT), channel(QUIET, 'quiet', (m) => m.id !== BOT),
    { ...channel(SECRET, '___hidden___', () => false), flags: 1 << 17 }].map((c) => [c.id, c])) };
guild.client.guilds = { cache: new Map([[G, guild], [OFF, { ...guild, id: OFF }]]) };
guild.client.channels = { fetch: async (cid) => guild.channels.cache.get(cid) ?? null };
guild.channels.fetch = guild.client.channels.fetch;
const embedOf = (m) => m.embeds[0].data;

test('a goal: started on the page, posted in the channel, moved by hand and reached, and everybody who helped gets the reward', async () => {
    const rows = `${API}/feature-config/communitygoals/rows`;
    const goal = { title: ' Charity stream ', goal_type: 'custom', target_value: '10', channel_id: NEWS, description: '', coins: '25', xp: '', role_id: '' };
    const made = await call('POST', rows, goal);
    assert.deepEqual([made.status, made.message], [200, 'The goal runs and is posted in #news.']);
    assert.equal(posts.length, 1);
    assert.match(embedOf(posts[0]).title, /Charity stream/);
    assert.match(embedOf(posts[0]).description, /\*\*0 \/ 10\*\* points/);
    const [g] = made.rows;
    assert.deepEqual([g.name, g.state[0], g.can], ['Charity stream', 'Running', ['stop', 'edit']]);
    assert.equal((await call('PUT', `${rows}/${g.id}`, { current_value: 4 })).message, 'Saved. The post shows it.');
    assert.match(embedOf(posts[0]).description, /\*\*4 \/ 10\*\* points/, 'the post follows');
    assert.match(posts[1].content, /\*\*25%\*\* of the way/);
    assert.equal((await call('PUT', `${rows}/${g.id}`, { current_value: 10 })).message, 'Saved. The goal is reached with that.');
    assert.match(embedOf(posts.at(-1)).title, /reached/);
    assert.deepEqual(db.rows('community_goal_payouts').map((p) => [p.user_id, p.coins]), [[HELPER, 25]]);
    assert.equal(db.rows('user_economy').find((u) => u.user_id === HELPER).wallet, 1025);
    assert.match((await call('POST', `${rows}/${g.id}/stop`)).error, /cannot be done now/);
});

test('a goal the page refuses, with the reason in plain words', async () => {
    const why = async (o, user) => (await call('POST', `${API}/feature-config/communitygoals/rows`, { title: 'x', goal_type: 'messages', target_value: 5, channel_id: NEWS, ...o }, user)).error;
    assert.equal(await why({ title: ' ' }), 'Fill in "Name" first.');
    assert.equal(await why({ channel_id: '' }), 'Choose "Post it in" first.');
    assert.equal(await why({ channel_id: STAFF }), 'You cannot write in #staff yourself, so the bot does not post there for you.');
    assert.equal(await why({ goal_type: 'members', target_value: 30 }), 'The server already has 40 members. Pick a higher target.');
    assert.match(await why({ target_value: 'many' }), /Invalid value for: Target/);
    assert.match(await why({ role_id: ROLE }), /./, 'a role this person could not give');
    for (const [what, name] of [['communitygoals', 'Community Goals'], ['tournaments', 'Tournaments']]) {
        assert.match((await call('POST', `/api/guilds/${OFF}/feature-config/${what}/rows`, {})).error, new RegExp(`^${name} is switched off in this server`));
    }
    assert.deepEqual([posts, db.rows('community_goals')], [[], []]);
});

test('where a post for somebody may go: a channel they can write in and the bot can post in', async () => {
    const why = async (cid) => (await postingChannel(guild, ADMIN, cid)).error;
    assert.deepEqual([await why(NEWS), await why(''), await why(STAFF), await why(QUIET)], [undefined, 'Choose a channel.', 'You cannot write in #staff yourself, so the bot does not post there for you.',
        'The bot needs View Channel, Send Messages and Embed Links in #quiet.']);
    assert.match(await why(SECRET), /^The bot cannot see that channel\. Give it View Channel/, 'a placeholder says nothing about who may write there');
});

test('a tournament: opened on the page, players sign up, the bracket is made, and the instructions work as they are typed', async () => {
    const rows = `${API}/feature-config/tournaments/rows`;
    const form = { name: 'Winter cup', game: 'Chess', format: 'single', max_participants: '16', start_at: '', seeding: 'signup', prize_coins: '100', prize_pool: '', rules: '', channel_id: NEWS };
    const made = await call('POST', rows, form);
    assert.equal(made.message, 'Sign-ups are open in #news.');
    assert.match(posts[0].content, /Sign-ups are open/);
    assert.deepEqual(posts[0].components[0].components.map((b) => b.data.label), ['Join', 'Leave']);
    const [t] = made.rows;
    assert.deepEqual([t.name, t.state[0], t.can], ['Winter cup (Chess)', 'Sign-ups open', ['start', 'stop', 'edit']]);

    const row = () => T.getTournament(G, t.id);
    for (const p of PLAYERS.slice(0, 2)) assert.equal((await T.join(guild, await row(), people.get(p))).ok, true);
    assert.match(embedOf(posts[0]).description, /Signed up \(2\/16\)/);
    assert.equal((await call('POST', `${rows}/${t.id}/start`)).message, 'Sign-ups are closed and the bracket is posted.');
    const told = posts.at(-1).content;
    assert.match(told, /The bracket is live/);
    // What the bot tells the players to type is read as that match, won.
    const typed = /`\/tournament report ([^`]+)`/.exec(told)[1];
    const { default: command } = await import('../commands/games/tournament.js');
    const options = command.data.toJSON().options.find((o) => o.name === 'report').options;
    const [match] = await T.getMatches(t.id);
    assert.deepEqual(parseOptions(options, typed.split(' ')), { match: String(match.id), result: 'won' });

    assert.equal((await T.reportResult(guild, await row(), match, PLAYERS[1], true, '2-1')).ok, true);
    assert.deepEqual(posts.at(-1).components[0].components.map((b) => b.data.label), ['Confirm', 'Dispute']);
    const reported = (await T.getMatch(G, match.id)).match;
    assert.equal((await T.confirmReport(guild, await row(), reported, PLAYERS[0])).ok, true);
    assert.match(embedOf(posts.at(-1)).title, /we have a champion/);
    assert.deepEqual([(await row()).status, (await row()).winner_id], ['completed', PLAYERS[1]]);
    assert.equal(db.rows('user_economy').find((u) => u.user_id === PLAYERS[1]).wallet, 1100);
    assert.match((await call('POST', `${rows}/77/stop`)).error, /not on the list any more/);
});

test('a time capsule: sealed on the page for a time in the server\'s own time zone', async () => {
    const seal = (o, user) => call('POST', `/manage/${G}/timecapsules`, { message: 'Hello future', channel_id: NEWS, date: '2027-07-01', time: '12:00', ...o }, user);
    assert.equal((await seal()).success, true);
    const [c] = db.rows('time_capsules');
    assert.deepEqual([c.guild_id, c.creator_id, c.channel_id, c.message_content, c.reveal_date.toISOString()], [G, ADMIN, NEWS, 'Hello future', '2027-07-01T10:00:00.000Z'], 'noon in Berlin, in summer');
    assert.equal(posts.length, 0);
    const shown = await call('GET', `/manage/${G}/timecapsules`).catch(() => null);
    assert.ok(shown);
    for (const [o, re] of [[{ message: '  ' }, /Write the message/], [{ message: 'x'.repeat(4001) }, /up to 4,000 characters/], [{ channel_id: '' }, /Choose a channel/], [{ channel_id: STAFF }, /cannot write in #staff/],
        [{ channel_id: QUIET }, /The bot needs/], [{ date: '2020-01-01' }, /still to come/], [{ date: '' }, /still to come/], [{ date: '2027-02-31' }, /still to come/], [{ date: '2050-01-01' }, /2037/]]) assert.match((await seal(o)).error, re);
    assert.equal(db.rows('time_capsules').length, 1);
});

test('the waits of the command: a month later is the same day, or the last one of a shorter month', async () => {
    const from = new Date(2027, 0, 31, 15, 30), day = (w) => { const d = opensAfter(w, from); return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours()]; };
    assert.deepEqual(['1d', '1w', '1mo', '3mo', '6mo', '1y'].map(day), [[2027, 2, 1, 15], [2027, 2, 7, 15], [2027, 2, 28, 15], [2027, 4, 30, 15], [2027, 7, 31, 15], [2028, 1, 31, 15]]);
    const { error } = await sealCapsule({ guild, userId: ADMIN, channel: { ...guild.channels.cache.get(NEWS), guildId: id(77) }, message: 'x', opensAt: opensAfter('1d') });
    assert.equal(error, 'Choose a channel.', 'not a channel of another server');
});

test('the weekly recap: posted only when somebody presses the button, and the schedule stays', async () => {
    assert.match((await call('POST', `${API}/weekly-recap/post`)).error, /Switch the recap on, choose a channel and save first/);
    db.insert('weekly_recap_config', { guild_id: G, enabled: 1, channel_id: STAFF, day_of_week: 1, hour: 9, last_posted_at: null });
    assert.match((await call('POST', `${API}/weekly-recap/post`)).error, /cannot write in #staff/);
    await pool.execute('UPDATE weekly_recap_config SET channel_id = ? WHERE guild_id = ?', [NEWS, G]);
    assert.equal((await call('POST', `${API}/weekly-recap/post`)).message, 'Posted in #news.');
    assert.deepEqual([posts.length, embedOf(posts[0]).title, db.rows('weekly_recap_config')[0].last_posted_at], [1, 'Weekly recap', null], 'the schedule stays as it is');
});

test('commands that are not in Discord\'s menu are marked as typed', async () => {
    const commands = new Map();
    for (const f of ['games/arcade.js', 'games/tournament.js', 'community/proxy.js']) { const { default: c } = await import(`../commands/${f}`); commands.set(c.data.name, c); }
    guild.client.commands = commands;
    const typed = async (f) => (await call('GET', `${API}/feature-config/${f}`)).spec.commandInfo.map((c) => [c.path, !!c.typed]);
    assert.deepEqual(await typed('communitygoals'), [['/arcade goals', true]]);
    assert.deepEqual(await typed('tournaments'), [['/tournament', true]]);
    assert.ok((await typed('proxy')).every(([, t]) => !t));
});

test('the page parts: a button that opens a dialog, a label for every control, no id twice', async () => {
    const { createViewEngine } = await import('../dashboard/services/view-engine.js');
    const { parseHTML } = await import('linkedom');
    const views = path.join(root, 'dashboard/views'), engine = createViewEngine({ viewsDir: views, cache: false });
    const locals = { guild: { id: G }, channels: [{ id: NEWS, name: 'news', type: 0 }, { id: id(50), name: 'Lounge', type: 2 }], roles: [{ id: ROLE, name: 'Helper' }] };
    for (const [part, prefix, fields] of [['timecapsules', 'cfk-tc', ['message', 'channel_id', 'date', 'time']]]) {
        const { document } = parseHTML(`<html><body>${await engine.renderFile(path.join(views, `partials/manage/${part}.ejs`), locals)}</body></html>`);
        assert.ok(document.querySelector(`button[data-new="${prefix}"]`), part);
        const form = document.querySelector(`#${prefix}-modal form`);
        const controls = [...form.querySelectorAll('input, select, textarea')];
        assert.deepEqual(controls.map((c) => c.getAttribute('name')), fields, part);
        for (const c of controls) assert.ok(form.querySelector(`label[for="${c.id}"]`), `${part}: ${c.getAttribute('name')} has a label`);
        assert.ok(document.querySelector(`button[type="submit"][form="${form.id}"]`), `${part}: the button belongs to the form`);
        assert.deepEqual([...form.querySelectorAll('[name="channel_id"] option')].map((o) => o.textContent), ['Choose a channel', '#news']);
        const ids = [...document.querySelectorAll('[id]')].map((n) => n.id);
        assert.equal(new Set(ids).size, ids.length, `${part}: ids are unique`);
        for (const s of document.querySelectorAll('script, style')) s.remove();
        assert.doesNotMatch(document.body.textContent, /undefined|NaN|\[object/, part);
    }
});
