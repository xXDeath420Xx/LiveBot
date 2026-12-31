// Destiny 2 (core/destiny/) with its tables (migrations 793 and 794): the shared pace, links, leaderboards, clans and the weekly post. Bungie is made up.
import './fixtures/test-log-dir.js';
import test, { after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as F from './fixtures/destiny-answers.js';

process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
process.env.BUNGIE_API_KEY = 'fake-key-for-this-test';
const { default: pool } = await import('../utils/db.js');
const migration = await import('../migrations/793_destiny.js');
const second = await import('../migrations/794_destiny_signin.js');
const B = await import('../core/destiny/bungie.js');
const C = await import('../core/destiny/clans.js');
const D = await import('../core/destiny/definitions.js');
const L = await import('../core/destiny/links.js');
const P = await import('../core/destiny/posts.js');
const { linkedAccounts } = await import('../core/linked-accounts.js');

const G = '900000000000000001', G2 = '900000000000000002', ROOM = '700000000000000001';
const ANN = '800000000000000001', BOB = '800000000000000002', CLEO = '800000000000000003';
const DAY = 86_400_000;
const TABLES = ['destiny_accounts', 'destiny_clan_members', 'destiny_clans', 'destiny_links', 'destiny_settings'];
const all = async (sql, p = []) => (await pool.query(sql, p))[0];
const one = async (sql, p) => (await all(sql, p))[0];
let over;
let calls;

beforeEach(async () => {
    for (const t of TABLES) await pool.query(`DELETE FROM ${t}`);
    await pool.query('DELETE FROM user_privacy_settings WHERE user_id IN (?)', [[ANN, BOB, CLEO]]);
    await pool.query('UPDATE destiny_api_state SET next_slot_ms = 0, paused_until_ms = 0, paused_why = NULL, last_problem = NULL WHERE id = 1');
    B._reset(); D._useNames(F.NAMES);
    B.seams.sleep = async () => {};
    over = () => null;
    const b = F.bungie((p) => over(p));
    B.seams.fetch = b.fetch; calls = b.calls;
});
after(async () => { for (const t of TABLES) await pool.query(`DELETE FROM ${t}`); await pool.end(); });

const settings = (guild, fields) => pool.query('INSERT INTO destiny_settings SET ? ON DUPLICATE KEY UPDATE guild_id = guild_id', [{ guild_id: guild, enabled: 1, ...fields }]);
/** Somebody else than the person of the fixtures. */
const person = (id, name) => (p) => (p.includes('SearchDestinyPlayer') ? { response: [{ ...F.card(3, id), bungieGlobalDisplayName: name }] } : null);

/** A server whose bot may post in ROOM. */
function server({ fails = false, gone = false } = {}) {
    const sent = [];
    const channel = { id: ROOM, name: 'clan', type: 0, send: async (m) => { if (fails) throw new Error('Discord did not answer'); sent.push(m.embeds[0].toJSON()); return { id: '1' }; }, permissionsFor: () => ({ has: () => true, missing: () => [] }) };
    const guild = { id: G, channels: { cache: new Map(gone ? [] : [[ROOM, channel]]), fetch: async () => null }, members: { me: { id: '1', permissionsIn: () => ({ has: () => true }) } } };
    return { sent, guildFor: () => guild };
}

test('the migration runs twice, and back', async () => {
    await second.up(pool); await second.up(pool);
    await second.down(pool); await second.down(pool);
    await migration.up(pool); await migration.up(pool);
    await migration.down(pool); await migration.down(pool); await second.down(pool);
    await migration.up(pool); await second.up(pool);
    assert.equal((await one('SELECT COUNT(*) AS n FROM destiny_api_state')).n, 1);
});

test('calls of several processes stand in one line, and a pause stops them all', async () => {
    const waits = [];
    B.seams.sleep = async (ms) => { waits.push(ms); };
    await Promise.all([1, 2, 3, 4].map(() => B.askBungie('/Settings/')));
    waits.sort((a, b) => a - b);
    assert.ok(waits.length >= 3 && waits.at(-1) >= B.PACE_MS * 2 && waits.at(-1) <= B.PACE_MS * 4, String(waits));
    over = () => F.refusal(503, 5);
    await assert.rejects(B.askBungie('/Settings/'), { kind: 'maintenance' });
    B._reset();   // another process, which knows nothing but the table
    const before = calls.length;
    await assert.rejects(B.askBungie('/Settings/'), { kind: 'maintenance' });
    assert.equal(calls.length, before);
    const s = await B.sourceStatus();
    assert.match(s.why, /maintenance/);
    assert.ok(s.pausedUntil > Date.now() && s.lastOk && s.lastProblem);
});

test('a name belongs to one member of a server, until they remove it or have left', async () => {
    assert.equal((await L.linkMember(G, ANN, 'Sample Guardian#42')).who.name, 'Sample Guardian#0042');
    await assert.rejects(L.linkMember(G, BOB, 'Sample Guardian#42'), { kind: 'taken', message: /already says/ });
    await L.linkMember(G2, BOB, 'Sample Guardian#42');   // another server is another matter
    await pool.query('UPDATE destiny_links SET left_at = NOW() WHERE user_id = ?', [ANN]);
    assert.equal(await L.linkOf(G, ANN), null);
    await L.linkMember(G, BOB, 'Sample Guardian#42');
    assert.equal((await L.linkOf(G, BOB)).who.id, F.ME);
    assert.equal(await L.unlinkMember(G, BOB), true);
    assert.equal(await L.unlinkMember(G, BOB), false);
});

test('another name starts without the numbers of the first', async () => {
    await L.linkMember(G, ANN, 'Sample Guardian#42');
    await L.readAccount((await all('SELECT * FROM destiny_links'))[0]);
    assert.equal((await one('SELECT raid_clears FROM destiny_links')).raid_clears, 6);
    await L.linkMember(G, ANN, 'Sample Guardian#42');
    assert.equal((await one('SELECT raid_clears FROM destiny_links')).raid_clears, 6);
    over = person('99', 'Other');
    await L.linkMember(G, ANN, 'Other#42');
    const row = await one('SELECT * FROM destiny_links');
    assert.deepEqual([row.bungie_name, row.raid_clears, row.synced_at, row.membership_id], ['Other#0042', null, null, '99']);
});

test('the numbers are read for people in servers that have it on, and only once for who did not play', async () => {
    await settings(G); await settings(G2, { enabled: 0 });
    await L.linkMember(G, ANN, 'Sample Guardian#42');
    await L.linkMember(G2, BOB, 'Sample Guardian#42');
    over = person('55', 'Off');
    await L.linkMember(G2, CLEO, 'Off#1');
    over = () => null;
    assert.equal(await P.runLinks(), 1);
    const rows = await all('SELECT user_id, raid_clears, dungeon_clears, pvp_matches, pvp_wins, pvp_kd, minutes, problem FROM destiny_links ORDER BY user_id');
    assert.deepEqual({ ...rows[0], pvp_kd: Number(rows[0].pvp_kd) }, { user_id: ANN, raid_clears: 6, dungeon_clears: 1, pvp_matches: 60, pvp_wins: 33, pvp_kd: 1.2, minutes: 6030, problem: null });
    assert.equal(rows[1].raid_clears, 6, 'the same account in another server gets them too');
    assert.equal(rows[2].raid_clears, null);
    assert.equal(await P.runLinks(), 0, 'not again within 12 hours');
    await pool.query('UPDATE destiny_links SET tried_at = NOW() - INTERVAL 13 HOUR');
    B._reset();
    const before = calls.length;
    assert.equal(await P.runLinks(), 1);
    assert.equal(calls.length - before, 1, 'the profile says that they did not play since');
});

test('a private account is a problem of its own, maintenance ends the run', async () => {
    await settings(G);
    await L.linkMember(G, ANN, 'Sample Guardian#42');
    over = () => F.refusal(500, 1665);
    assert.equal(await P.runLinks(), 1);
    assert.equal((await one('SELECT problem FROM destiny_links')).problem, 'private');
    await pool.query('UPDATE destiny_links SET tried_at = NULL');
    over = () => F.refusal(503, 5);
    assert.equal(await P.runLinks(), 0);
    assert.equal((await one('SELECT tried_at FROM destiny_links')).tried_at, null);
});

test('leaderboards: opted out and gone are not on them, and a K/D needs matches', async () => {
    const put = (user, id, n) => pool.query('INSERT INTO destiny_links SET ?', [{ guild_id: G, user_id: user, membership_type: 3, membership_id: id, bungie_name: `N${id}#0001`, ...n }]);
    await put(ANN, '1', { raid_clears: 5, pvp_kd: 18, pvp_matches: 3 });
    await put(BOB, '2', { raid_clears: 9, pvp_kd: 1.1, pvp_matches: 500 });
    await put(CLEO, '3', { raid_clears: 20, pvp_kd: 2, pvp_matches: 500 });
    const ids = async (board) => (await L.leaderboard(G, board)).map((r) => r.user_id);
    assert.deepEqual(await ids('raids'), [CLEO, BOB, ANN]);
    assert.deepEqual(await ids('kd'), [CLEO, BOB]);
    await pool.query('INSERT INTO user_privacy_settings (user_id, opt_out_leaderboards) VALUES (?, 1)', [CLEO]);
    await pool.query('UPDATE destiny_links SET left_at = NOW() WHERE user_id = ?', [BOB]);
    assert.deepEqual(await ids('raids'), [ANN]);
    for (const board of Object.keys(L.BOARDS)) await ids(board);
});

test('who left a server is hidden, comes back with them, and is forgotten after 30 days', async () => {
    await pool.query('INSERT INTO destiny_links (guild_id, user_id, membership_type, membership_id, bungie_name, left_at) VALUES ?', [[
        [G, ANN, 3, '1', 'A#0001', null], [G, BOB, 3, '2', 'B#0001', new Date()], [G, CLEO, 3, '3', 'C#0001', new Date(Date.now() - 31 * DAY)], [G2, ANN, 3, '1', 'A#0001', null]]]);
    const guildFor = (id) => (id === G ? { members: { fetch: async ({ user }) => new Map(user.filter((u) => u === BOB).map((u) => [u, {}])) } } : { members: { fetch: async () => { throw new Error('no'); } } });
    assert.equal(await L.sweepLinks({ guildFor }), 1);
    assert.deepEqual((await all('SELECT guild_id, user_id, left_at IS NULL AS here FROM destiny_links ORDER BY guild_id, user_id')).map((r) => [r.guild_id, r.user_id, Number(r.here)]), [[G, ANN, 0], [G, BOB, 1], [G2, ANN, 1]]);
});

test('clans: added once, five at most, removed with what was kept about them', async () => {
    assert.equal((await C.addClan(G, 'Sample Clan')).name, 'Sample Clan');
    await assert.rejects(C.addClan(G, F.CLAN_ID), { message: /in the list already/ });
    for (let i = 1; i < 5; i++) await pool.query('INSERT INTO destiny_clans (guild_id, clan_id, name) VALUES (?, ?, ?)', [G, String(i), `C${i}`]);
    await pool.query('DELETE FROM destiny_clans WHERE clan_id = ?', [F.CLAN_ID]);
    await pool.query('INSERT INTO destiny_clans (guild_id, clan_id, name) VALUES (?, ?, ?)', [G, '5', 'C5']);
    await assert.rejects(C.addClan(G, 'Sample Clan'), { message: /can have 5 clans/ });
    await pool.query('INSERT INTO destiny_clan_members (guild_id, clan_id, membership_id, name) VALUES (?, ?, ?, ?)', [G, '5', '1', 'x']);
    assert.equal(await C.removeClan(G, '5'), true);
    assert.equal((await one('SELECT COUNT(*) AS n FROM destiny_clan_members')).n, 0);
});

test('joins and leaves: quiet at first, gone after two looks, not lost when Discord fails, forgotten when switched off', async () => {
    await settings(G, { clan_posts: 1, clan_channel_id: ROOM });
    await C.addClan(G, 'Sample Clan');
    let here = [1, 2, 3];
    over = (p) => (p.includes('/Members/') ? { response: F.page(here.map((n) => F.member(n))) } : null);
    const look = async (s) => { B._reset(); return P.runClans(s); };
    const s = server();
    assert.deepEqual(await look(s), { first: 1 });
    assert.deepEqual(await look(s), { same: 1 });
    here = [1, 2, 4];
    assert.deepEqual(await look(server({ fails: true })), {});
    assert.deepEqual(await look(s), { posted: 1 });
    assert.deepEqual(s.sent[0].fields, [{ name: 'Joined the clan', value: 'Guardian 4#0004' }]);
    assert.deepEqual(await look(s), { posted: 1 });
    assert.deepEqual(s.sent[1].fields, [{ name: 'Left the clan', value: 'Guardian 3#0003' }]);
    assert.deepEqual(await look(s), { same: 1 });

    over = (p) => (p.includes('/Members/') ? { response: { ...F.page([F.member(1)]), hasMore: true, useTotalResults: false } } : null);
    for (let i = 1; i <= 3; i++) {
        assert.deepEqual(await look(s), { incomplete: 1 });
        assert.equal(/only a part/.test((await one('SELECT problem FROM destiny_clans')).problem || ''), i === 3, 'the page says it after three in a row');
    }

    here = [1, 2, 4, 5];
    over = (p) => (p.includes('/Members/') ? { response: F.page(here.map((n) => F.member(n))) } : null);
    assert.deepEqual(await look(server({ gone: true })), { 'no channel': 1 });
    assert.match((await one('SELECT problem FROM destiny_clans')).problem, /could not be posted: the channel is gone/);
    assert.equal(s.sent.length, 2);

    await pool.query('UPDATE destiny_settings SET clan_posts = 0');
    assert.deepEqual(await look(s), {});
    assert.equal((await one('SELECT COUNT(*) AS n FROM destiny_clan_members')).n, 0);
    assert.equal((await one('SELECT seeded_at FROM destiny_clans')).seeded_at, null);
});

test('the weekly post: once for each week, never with the old one, not for the week it was switched on in, and not two days late', async () => {
    await settings(G, { weekly_enabled: 1, weekly_channel_id: ROOM });
    const s = server();
    const reset = F.lastReset();
    let from = reset - 7 * DAY;
    over = (p) => (p.includes('/Milestones/') ? { response: F.milestones(from) } : null);
    mock.timers.enable({ apis: ['Date'], now: reset - 60_000 });
    try {
        const look = async (where = s) => { B._reset(); await pool.query('UPDATE destiny_api_state SET next_slot_ms = 0 WHERE id = 1'); return P.runWeekly(where); };
        assert.deepEqual(await look(), { first: 1 });
        assert.deepEqual(await look(), { done: 1 });
        mock.timers.setTime(reset + 180_000);
        assert.deepEqual(await look(), { 'no week yet': 1 }, 'three minutes after the reset Bungie still names the old week');
        from = reset;
        assert.deepEqual(await look(server({ fails: true })), { 'not sent': 1 });
        assert.deepEqual(await look(server({ gone: true })), { 'no channel': 1 });
        assert.deepEqual(await look(), { posted: 1 });
        assert.deepEqual(await look(), { done: 1 });
        assert.deepEqual(s.sent.map((e) => e.title), ['Destiny 2 this week']);
        assert.match(s.sent[0].description, /Glass Vault/);
        await pool.query("UPDATE destiny_settings SET last_week = '2020-01-01'");
        mock.timers.setTime(reset + 3 * DAY);
        assert.deepEqual(await look(), { 'too late': 1 });
        // Switched off, and on again a moment later: it begins with the next reset, as the page says.
        mock.timers.setTime(reset + 180_000);
        await pool.query("UPDATE destiny_settings SET weekly_enabled = 0, last_week = '2020-01-01'");
        await P.forgetWhatIsOff();
        await pool.query('UPDATE destiny_settings SET weekly_enabled = 1');
        assert.deepEqual(await look(), { first: 1 });
        assert.equal(s.sent.length, 1);
    } finally { mock.timers.reset(); }
});

test('nothing is asked while nobody has it on, or without a key', async () => {
    assert.equal(await P.anybodyThere(), false);
    await settings(G);
    assert.equal(await P.anybodyThere(), true);
    const key = process.env.BUNGIE_API_KEY;
    process.env.BUNGIE_API_KEY = '';
    try { assert.equal(await P.anybodyThere(), false); } finally { process.env.BUNGIE_API_KEY = key; }
    assert.equal(calls.length, 0);
});

test('the link is among the accounts of a person', async () => {
    await L.linkMember(G, ANN, 'Sample Guardian#42');
    await L.linkMember(G2, ANN, 'Sample Guardian#42');
    const { accounts } = await linkedAccounts(ANN);
    const mine = accounts.find((a) => a.key === 'destiny');
    assert.deepEqual([mine.linked.as, mine.linked.note, mine.canUnlink], ['Sample Guardian#0042', 'Shown in 2 servers. You typed it: nobody checked that it is yours.', true]);
});

test('the page: what it reads, a clan added and removed, a link removed, and errors as sentences', async () => {
    const { default: express } = await import('express');
    const { default: routes } = await import('../dashboard/routes/api/features/destiny.js');
    const log = [];
    const app = express().use(express.json());
    app.use('/g/:guildId/destiny', (req, res, next) => { res.on('finish', () => { if (res.locals.changeSummary) log.push(res.locals.changeSummary); }); next(); }, routes);
    const http = app.listen(0, '127.0.0.1');
    await new Promise((r) => { http.once('listening', r); });
    const ask = async (method, path, body) => {
        const r = await fetch(`http://127.0.0.1:${http.address().port}/g/${G}/destiny${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
        return [r.status, await r.json()];
    };
    try {
        await L.linkMember(G, ANN, 'Sample Guardian#42');
        assert.deepEqual(await ask('POST', '/clans', { clan: 'Sample Clan' }), [200, { success: true, name: 'Sample Clan' }]);
        assert.equal((await ask('POST', '/clans', { clan: 'Sample Clan' }))[0], 400);
        assert.equal((await ask('POST', '/clans', {}))[0], 400);
        const [status, page] = await ask('GET', '/');
        assert.equal(status, 200);
        assert.deepEqual([page.source.setUp, page.source.names, page.clans[0].name, page.links[0].name, page.links[0].member], [true, true, 'Sample Clan', 'Sample Guardian#0042', 'Not in the server']);
        await L.readAccount((await all('SELECT * FROM destiny_links'))[0]);
        assert.equal((await ask('GET', '/board/raids'))[1].rows[0].value, '6 clears');
        assert.equal((await ask('GET', '/board/toString'))[0], 404);
        assert.equal((await ask('DELETE', `/clans/${F.CLAN_ID}`))[0], 200);
        assert.equal((await ask('DELETE', `/clans/${F.CLAN_ID}`))[0], 404);
        assert.equal((await ask('DELETE', `/links/${ANN}`))[0], 200);
        assert.equal((await ask('DELETE', '/links/x'))[0], 404);
        over = () => F.refusal(503, 5);
        assert.deepEqual(await ask('POST', '/clans', { clan: 'Another' }), [503, { error: 'Bungie is doing maintenance on its servers. Try again later.' }]);
        assert.deepEqual(log, ['Added the Destiny clan Sample Clan', 'Removed the Destiny clan Sample Clan', 'Removed the Bungie name of a member']);
    } finally { http.close(); http.closeAllConnections?.(); }
});

test('what the page shows of the two posts', async () => {
    const previews = await import('../core/post-previews/destiny.js');
    const { formOf } = await import('../core/post-previews/form.js');
    const guild = { id: G }, ctx = { guild, now: new Date() };
    const s = await previews.weekly.settings({ guild, form: formOf({}) });
    assert.deepEqual((await previews.weekly.next(s, ctx)).missing, ['switch Destiny 2 on', 'switch the post on']);
    const on = await previews.weekly.settings({ guild, form: formOf({ enabled: true, weekly_enabled: true, weekly_channel_id: ROOM }) });
    assert.match(await previews.weekly.next(on, ctx), /your server's time/);
    assert.equal((await previews.weekly.build(on, ctx)).message.embeds[0].toJSON().title, 'Destiny 2 this week');
    const c = await previews.clan.settings({ guild, form: formOf({ enabled: true, clan_posts: true }) });
    assert.deepEqual((await previews.clan.next(c, ctx)).missing, ['add a clan']);
    const x = await previews.xur.settings({ guild, form: formOf({ enabled: true, xur_enabled: true, xur_channel_id: ROOM }) });
    assert.match((await previews.xur.next(x, ctx)).text, /after Xûr arrives/);
    assert.equal((await previews.xur.build(x, ctx)).message.embeds[0].toJSON().title, 'Xûr has arrived');
    assert.match((await previews.clan.build(c, ctx)).example, /made up/);
    B._reset();
    over = () => F.refusal(503, 5);
    assert.match((await previews.weekly.build(on, ctx)).nothing, /maintenance/);
});

// ── what a second reader found ──────────────────────────────────────────────────────────────

test('who was in a clan is forgotten when nobody has it on, without a key, and after a day without a look', async () => {
    const put = async (guild, hours) => {
        await pool.query('INSERT INTO destiny_clans (guild_id, clan_id, name, seeded_at, checked_at) VALUES (?, ?, ?, NOW(), NOW() - INTERVAL ? HOUR)', [guild, F.CLAN_ID, 'C', hours]);
        await pool.query('INSERT INTO destiny_clan_members (guild_id, clan_id, membership_id, name) VALUES (?, ?, ?, ?)', [guild, F.CLAN_ID, '1', 'x']);
    };
    await settings(G, { enabled: 0, clan_posts: 1 }); await settings(G2, { clan_posts: 1 });
    await put(G, 0); await put(G2, 25);
    const { runWeek } = await import('../jobs/destiny-scheduler.js');
    const key = process.env.BUNGIE_API_KEY;
    process.env.BUNGIE_API_KEY = '';
    try { await runWeek(); } finally { process.env.BUNGIE_API_KEY = key; }
    assert.equal((await one('SELECT COUNT(*) AS n FROM destiny_clan_members')).n, 0);
    assert.equal((await one('SELECT COUNT(seeded_at) AS n FROM destiny_clans')).n, 0);
    assert.equal(calls.length, 0);
});

test('an account that is private now is on no leaderboard any more', async () => {
    await settings(G);
    await L.linkMember(G, ANN, 'Sample Guardian#42');
    await P.runLinks();
    assert.equal((await L.leaderboard(G, 'raids')).length, 1);
    B._reset();
    over = (p) => (p.includes('/Profile/') ? F.refusal(500, 1665) : null);
    await pool.query('UPDATE destiny_links SET tried_at = NULL');
    await P.runLinks();
    for (const board of Object.keys(L.BOARDS)) assert.deepEqual(await L.leaderboard(G, board), [], board);
});

test('a new link of an account that is known elsewhere gets its numbers, also when nobody played since', async () => {
    await settings(G); await settings(G2);
    await L.linkMember(G, ANN, 'Sample Guardian#42');
    await P.runLinks();
    await L.linkMember(G2, BOB, 'Sample Guardian#42');   // its first read failed; the next run comes
    B._reset();
    await P.runLinks();
    assert.equal((await one('SELECT raid_clears FROM destiny_links WHERE guild_id = ?', [G2])).raid_clears, 6);
});

test('an account that moved to one that another member has: the old row had its turn and says why', async () => {
    await pool.query('INSERT INTO destiny_links (guild_id, user_id, membership_type, membership_id, bungie_name, raid_clears) VALUES ?',
        [[[G, ANN, 3, '4611686010000000002', 'Sample Guardian#0042', 5], [G, BOB, 2, F.ME, 'Sample Guardian#0042', null]]]);
    over = (p) => (p.includes('/Profile/4611686010000000002/') ? F.refusal(404, 1601) : null);
    await L.readAccount(await one('SELECT * FROM destiny_links WHERE user_id = ?', [ANN]));
    const old = await one('SELECT * FROM destiny_links WHERE user_id = ?', [ANN]);
    assert.deepEqual([old.problem, old.raid_clears, !!old.tried_at], ['taken', null, true]);
    assert.equal((await one('SELECT raid_clears FROM destiny_links WHERE user_id = ?', [BOB])).raid_clears, 6);
});
