import './fixtures/test-log-dir.js';
/*
 * "This week" and "This month" on the level boards (core/level-periods.js, migration 701): what counts, on which day of the server's own
 * clock, what a reset or taking XP away does to them, and what the web page and /level leaderboard show. No database, no Discord: two
 * tables in memory, and the leveling manager's own code on top of them.
 */
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import express from 'express';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: configCache } = await import('../utils/configCache.js');
const { default: LevelingManager } = await import('../core/leveling-manager.js');
const { startLevelReset } = await import('../jobs/leveling-monthly-reset.js');
const { localDay, periodStart, daysBetween, countXp, loadPeriodBoard, boardNote, PERIODS } = await import('../core/level-periods.js');
const { mayBeNamedClause } = await import('../core/privacy-settings.js');
const { default: level } = await import('../commands/community/level.js');
const { default: boardRouter } = await import('../dashboard/routes/public-leaderboard.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');
const { buildIndex, resolve, parseOptions, validateOptions } = await import('../core/universal-commands.js');

const G = '100000000000000001', ANN = '200000000000000001', BEN = '200000000000000002', CAT = '200000000000000003';
const real = { execute: pool.execute, query: pool.query };
after(async () => { Object.assign(pool, real); delete global.botManager; await pool.end().catch(() => {}); });

/** The database: levels and days by key, and what a board query was asked. */
const db = { zone: 'America/New_York', levels: new Map(), days: new Map(), noTable: false, asked: [], board: [], since: '2026-11-01' };
const lv = (u) => db.levels.get(u);
const day = (u, d) => db.days.get(`${u} ${d}`) ?? [0, 0];
const daysOf = (u) => Object.fromEntries([...db.days].filter(([k, [x, v]]) => k.startsWith(u) && (x || v)).map(([k, v]) => [k.slice(u.length + 1), v]));
const run = async (sql, p = []) => {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (/level_xp_daily/.test(q) && db.noTable) throw Object.assign(new Error('no such table'), { code: 'ER_NO_SUCH_TABLE' });
    if (/SELECT timezone/.test(q)) return [[{ timezone: db.zone }]];
    if (/^INSERT INTO level_xp_daily/.test(q)) { const k = `${p[1]} ${p[2]}`, [x, v] = db.days.get(k) ?? [0, 0]; db.days.set(k, [x + p[3], v + p[4]]); return [{}]; }
    if (/^SELECT DATE_FORMAT\(day, '%Y-%m-%d'\) AS day, xp FROM level_xp_daily/.test(q)) return [[...db.days].filter(([k, [x]]) => k.startsWith(p[1]) && x > 0).map(([k, [xp]]) => ({ day: k.split(' ')[1], xp })).sort((a, b) => (a.day < b.day ? 1 : -1))];
    if (/^DELETE FROM level_xp_daily/.test(q)) { for (const k of [...db.days.keys()]) { const u = k.split(' ')[0]; if (/user_id = \?/.test(q) ? u === p[1] : !p.slice(1).includes(u)) db.days.delete(k); } return [{}]; }
    if (/^SELECT DATE_FORMAT\(MIN\(day\)/.test(q)) return [[{ day: db.since }]];
    if (/^SELECT (d|s)\.user_id/.test(q)) { db.asked.push([q, p]); return [db.board]; }
    if (/^SELECT .* FROM user_levels WHERE guild_id = \? AND user_id = \?/.test(q)) return [lv(p[1]) ? [{ ...lv(p[1]) }] : []];
    if (/^UPDATE user_levels SET xp/.test(q)) { Object.assign(lv(p[3]), { xp: p[0], level: p[1] }); return [{ affectedRows: 1 }]; }
    if (/^INSERT (IGNORE )?INTO user_levels \(guild_id, user_id, xp, level\)/.test(q)) { db.levels.set(p[1], { voice_xp: 0, ...lv(p[1]), user_id: p[1], xp: p[2], level: p[3] }); return [{ affectedRows: 1 }]; }
    if (/^INSERT INTO user_levels \(guild_id, user_id, voice_xp/.test(q)) { const u = lv(p[1]) ?? { user_id: p[1], xp: 0, level: 0, voice_xp: 0 }; u.voice_xp += p[2]; db.levels.set(p[1], u); return [{}]; }
    if (/^DELETE FROM user_levels/.test(q)) { for (const u of [...db.levels.keys()]) if (/user_id = \?/.test(q) ? u === p[1] : !p.slice(1).includes(u)) db.levels.delete(u); return [{ affectedRows: 1 }]; }
    if (/SELECT enabled FROM level_config/.test(q)) return [[{ enabled: 1 }]];
    if (/^SELECT user_id, xp, level FROM user_levels/.test(q)) return [[...db.levels.values()]];
    return [[]];
};
const manager = () => Object.assign(Object.create(LevelingManager.prototype), { client: { guilds: { cache: new Map() } }, voiceSessions: new Map(), xpCooldowns: new Map(), announcedLevels: new Map(), getConfig: async () => ({ enabled: 1, voice_xp_enabled: 1, xp_per_voice_minute: 5 }), getActiveMultiplier: async () => 1 });
beforeEach(() => { Object.assign(pool, { execute: run, query: run }); Object.assign(db, { zone: 'America/New_York', levels: new Map(), days: new Map(), noTable: false, asked: [], board: [], since: '2026-11-01' }); configCache.clear?.(); configCache.cache.clear(); });
const at = (iso) => Date.parse(iso);

test('a day, a week and a month are the server\'s own', () => {
    const late = at('2026-12-28T03:30:00Z');   // still Sunday evening in New York
    assert.equal(localDay(late, 'America/New_York'), '2026-12-27');
    assert.equal(localDay(late, 'UTC'), '2026-12-28');
    assert.equal(periodStart('week', late, 'America/New_York'), '2026-12-21');
    assert.equal(periodStart('week', late, 'UTC'), '2026-12-28', 'Monday starts the week');
    assert.equal(periodStart('week', at('2026-12-28T12:00:00Z'), 'Australia/Sydney'), '2026-12-28');
    assert.equal(periodStart('month', at('2027-01-01T03:00:00Z'), 'America/New_York'), '2026-12-01');
    assert.equal(periodStart('month', at('2027-01-01T03:00:00Z'), 'UTC+5:30'), '2027-01-01', 'also with an old fixed offset');
});

test('time over midnight falls on both days, also when the clock changes that night', () => {
    const H = 3_600_000;
    assert.deepEqual([...daysBetween(at('2026-12-28T04:00:00Z'), at('2026-12-28T07:00:00Z'), 'America/New_York')], [['2026-12-27', H], ['2026-12-28', 2 * H]]);
    const long = daysBetween(at('2026-11-01T02:00:00Z'), at('2026-11-03T12:30:15Z'), 'America/New_York');   // 1 November has 25 hours there
    assert.equal([...long.values()].reduce((a, b) => a + b), at('2026-11-03T12:30:15Z') - at('2026-11-01T02:00:00Z'), 'nothing lost, nothing twice');
    assert.equal(long.get('2026-11-01'), 25 * H);
    assert.deepEqual([...long.keys()], ['2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03']);
});

test('XP somebody earns counts on that day; a level somebody is put on does not', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: at('2026-12-28T03:30:00Z') });
    const lm = manager();
    await lm.addXP(G, ANN, 40, false);
    await lm.addXP(G, ANN, 60, false);
    assert.deepEqual(day(ANN, '2026-12-27'), [100, 0]);
    t.mock.timers.setTime(at('2026-12-29T15:00:00Z'));
    await lm.setXP(G, ANN, 5000);   // an import, or /level set-xp
    assert.deepEqual(daysOf(ANN), { '2026-12-27': [100, 0] });
    await lm.setXP(G, ANN, 5200, { earned: true });
    assert.deepEqual(day(ANN, '2026-12-29'), [200, 0]);
});

test('XP taken away comes off the latest days, never below zero, and leaves voice XP alone', async () => {
    const lm = manager();
    await lm.setXP(G, ANN, 900);
    db.days = new Map([[`${ANN} 2026-12-20`, [500, 0]], [`${ANN} 2026-12-28`, [100, 30]], [`${ANN} 2026-12-29`, [50, 0]], [`${BEN} 2026-12-29`, [70, 0]]]);
    await lm.removeXP(G, ANN, 120);
    assert.deepEqual(daysOf(ANN), { '2026-12-20': [500, 0], '2026-12-28': [30, 30] });
    await lm.setXP(G, ANN, 0);
    assert.deepEqual(daysOf(ANN), { '2026-12-28': [0, 30] }, 'with nothing in all, there is nothing this month either');
    assert.deepEqual(day(BEN, '2026-12-29'), [70, 0]);
});

test('the Leveling page: XP that staff add counts, a level they set does not', async () => {
    const lm = manager();
    lm.client.guilds.cache.set(G, { id: G, members: { fetch: async () => null } });
    const today = localDay(Date.now(), db.zone);
    await lm.adjustMemberXP(G, ANN, { action: 'set-level', amount: 5 });
    assert.deepEqual(day(ANN, today), [0, 0]);
    await lm.adjustMemberXP(G, ANN, { action: 'add', amount: 300 });
    assert.deepEqual(day(ANN, today), [300, 0]);
    await lm.adjustMemberXP(G, ANN, { action: 'remove', amount: 100 });
    assert.deepEqual(day(ANN, today), [200, 0]);
});

test('voice XP goes to the days somebody was in voice, not to the day they left', async () => {
    const lm = manager();
    const minutes = await lm.creditVoiceTime(G, ANN, { roles: { cache: new Map() } }, { id: '300000000000000001' }, at('2026-12-28T04:00:00Z'), at('2026-12-28T07:00:00Z'), await lm.getConfig(G));
    assert.equal(minutes, 180);
    assert.deepEqual(daysOf(ANN), { '2026-12-27': [0, 300], '2026-12-28': [0, 600] });
    assert.deepEqual([lv(ANN).voice_xp, lv(ANN).level], [900, 0], 'the level stays as it was');
});

test('a reset empties the boards of whoever it resets', async () => {
    const lm = manager();
    const fill = () => { for (const u of [ANN, BEN, CAT]) { db.levels.set(u, { user_id: u, xp: 10, level: 3, voice_xp: 0 }); db.days.set(`${u} 2026-12-28`, [100, 20]); } };
    fill();
    assert.ok(await lm.resetUser(G, ANN));
    assert.deepEqual([daysOf(ANN), day(BEN, '2026-12-28'), db.levels.has(ANN)], [{}, [100, 20], false]);
    fill();
    // Everybody but staff: Ben holds a staff permission.
    const member = (id, bits) => [id, { id, permissions: { bitfield: bits }, roles: { cache: new Map() } }];
    const guild = { id: G, ownerId: '1', members: { fetch: async () => new Map([member(ANN, 0n), member(BEN, 8n), member(CAT, 0n)]) } };
    await (await startLevelReset({ guilds: { cache: new Map([[G, guild]]) } }, G, { exemptStaff: true })).done;
    assert.deepEqual([daysOf(ANN), daysOf(BEN), daysOf(CAT)], [{}, { '2026-12-28': [100, 20] }, {}]);
});

test('before the migration has run, levels work as before and the boards go by messages', async () => {
    db.noTable = true;
    const lm = manager();
    await lm.addXP(G, ANN, 40, false);
    await lm.removeXP(G, ANN, 10);
    assert.deepEqual([lv(ANN).xp, db.days.size], [30, 0]);
    assert.ok(await lm.resetUser(G, ANN));
    const board = await loadPeriodBoard(G, 'week', { now: at('2026-12-29T12:00:00Z') });
    assert.equal(board.measure, 'messages');
    assert.match(boardNote(board), /Ranked by messages, because XP per day is not counted yet\.$/);
});

test('a board goes by XP once the whole week or month was counted, and never names who hid', async () => {
    db.board = [{ user_id: ANN, level: 7, points: '1240', voice: '300' }];
    db.since = '2026-12-30';
    const now = at('2027-01-05T12:00:00Z');   // a Tuesday
    const week = await loadPeriodBoard(G, 'week', { now }), month = await loadPeriodBoard(G, 'month', { now });
    assert.deepEqual([week.measure, week.from, month.measure, month.from], ['xp', '2027-01-04', 'xp', '2027-01-01']);
    assert.deepEqual(week.rows, [{ user_id: ANN, level: 7, points: 1240, voice: 300 }]);
    assert.equal(boardNote(week), 'Since Monday 4 January (America/New York).');
    const early = await loadPeriodBoard(G, 'month', { now: at('2026-12-31T12:00:00Z') });
    assert.equal(early.measure, 'messages');
    assert.equal(boardNote(early), 'Since Tuesday 1 December (America/New York). Ranked by messages, because XP per day is only counted since 30 December.');
    assert.equal(db.asked.length, 3);
    for (const [sql, params] of db.asked) {
        assert.ok([mayBeNamedClause('d.user_id'), mayBeNamedClause('s.user_id')].some((rule) => sql.includes(rule)), 'the same rule as on the public board of all time');
        assert.equal(params[0], G);
    }
    db.since = '2027-01-04';
    assert.equal((await loadPeriodBoard(G, 'week', { now })).measure, 'messages', 'the first day itself was only counted in part');
});

// ── the page and the command ──
const people = new Map([[ANN, 'Ann *the* first'], [BEN, 'Ben']]);
const server = { id: G, name: 'Fixture server', icon: null, memberCount: 2, bridgeMembersComplete: true,
    members: { cache: new Map([...people].map(([id, displayName]) => [id, { id, displayName, user: { id, username: `user${id.slice(-1)}`, avatar: null } }])) } };
async function page(query) {
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, server]]) } }) };
    const app = express(), views = path.resolve('dashboard/views');
    app.engine('ejs', createViewEngine({ viewsDir: views, publicDir: path.resolve('dashboard/public') }).engine);
    app.set('view engine', 'ejs'); app.set('views', views); app.use(boardRouter);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    try { return await (await fetch(`http://127.0.0.1:${srv.address().port}/lb/${G}${query}`)).text(); } finally { srv.close(); }
}

test('the web board has a tab for each period, and its pages stay in it', async () => {
    db.levels = new Map([ANN, BEN].map((u, i) => [u, { user_id: u, xp: 10, level: 9 - i }]));
    const all = await page('');
    assert.match(all, /<a href="\/lb\/100000000000000001" aria-current="page">All time<\/a>/);
    assert.match(all, /Progress to next level/);
    db.board = [{ user_id: CAT, level: 2, points: 9999, voice: 0 }, { user_id: BEN, level: 8, points: 1240, voice: 300 }, { user_id: ANN, level: 9, points: 50, voice: 0 }];
    const week = await page('?period=week');
    assert.match(week, /<a href="\/lb\/100000000000000001\?period=week" aria-current="page">This week<\/a>/);
    assert.match(week, /Since \w+day \d+ \w+ \(America\/New York\)\. Voice XP counts here, although it does not raise the level\./);
    assert.ok(week.indexOf('Ben') < week.indexOf('Ann') && /1,240/.test(week) && /From voice/.test(week));
    assert.doesNotMatch(week, /9,999|Progress to next level|undefined|NaN/, 'who left is not on it');
    // What Discord shows for a link to this tab: the week's own numbers and order, and a way back to the same tab.
    const card = (html) => JSON.parse(/<script id="discord:component-embed"[^>]*>(.*?)<\/script>/s.exec(html)[1]).component.components;
    const text = (html) => card(html).map((c) => c.content ?? c.components?.[0]?.content ?? '').join('\n');
    assert.match(text(week), /\nLevel leaderboard, this week: 2 members, 2 ranked\n/);
    assert.match(text(week), /1\. \*\*Ben\*\*: 1,240 XP, level 8\n2\. \*\*Ann .*: 50 XP, level 9/);
    assert.match(card(week).at(-1).components[0].url, /\/lb\/100000000000000001\?period=week$/);
    assert.match(text(all), /\nLevel leaderboard: 2 members, 2 ranked\n/);
    assert.match(card(all).at(-1).components[0].url, /\/lb\/100000000000000001$/);
    db.since = null;
    const month = await page('?period=month');
    assert.match(text(month), /Level leaderboard, this month: .*\n+1\. \*\*Ben\*\*: 1,240 messages, level 8/s);
    assert.match(month, /<th scope="col" class="num">Messages<\/th>/);
    assert.doesNotMatch(month, /From voice|Voice XP counts/);
    db.board = [];
    assert.match(await page('?period=week'), /Nobody is on this board yet/);
    assert.match(await page('?period=constructor'), /aria-current="page">All time</, 'anything else is all time');
});

test('/level leaderboard: this week in Discord, with the same numbers and a link to the page', async () => {
    db.board = [{ user_id: BEN, level: 8, points: 1240, voice: 300 }, { user_id: ANN, level: 9, points: 50, voice: 0 }];
    let reply;
    const interaction = { guild: server, guildId: G, options: { getInteger: () => null, getString: () => 'week' }, deferReply: async () => {}, editReply: async (m) => { reply = m; } };
    await level.handleLeaderboard(interaction, manager());
    const embed = reply.embeds[0].toJSON();
    assert.equal(embed.title, 'Fixture server - XP Leaderboard, this week');
    assert.equal(embed.description, ':first_place: **Ben** - 1,240 XP (300 from voice), level 8\n:second_place: **Ann \\*the\\* first** - 50 XP, level 9');
    assert.match(embed.footer.text, /^Since \w+day \d+ \w+ \(America\/New York\)\. Page 1 of 1, 2 members\.$/);
    assert.match(reply.components[0].toJSON().components[0].url, new RegExp(`/lb/${G}\\?period=week$`));
    // A larger server, of which the bot remembers only Ben: Ann is found, and who left takes no place.
    db.board = [{ user_id: CAT, level: 2, points: 9999, voice: 0 }, { user_id: ANN, level: 9, points: 1300, voice: 0 }, { user_id: BEN, level: 8, points: 1240, voice: 0 }];
    const large = { ...server, id: '100000000000000002', memberCount: 900, bridgeMembersComplete: undefined,
        members: { cache: new Map([[BEN, server.members.cache.get(BEN)]]), fetch: async () => server.members.cache } };
    await level.handleLeaderboard({ ...interaction, guild: large }, manager());
    assert.match(reply.embeds[0].toJSON().description, /^:first_place: \*\*Ann .*1,300 XP, level 9\n:second_place: \*\*Ben\*\*/);
    db.board = [];
    await level.handleLeaderboard(interaction, manager());
    assert.match(reply.content, /^Nobody is on the board of this week yet\./);
});

test('typed: the period can be written on its own or after the page', () => {
    buildIndex({ commands: new Map([['level', level]]) });
    const defs = level.data.toJSON().options.find((o) => o.name === 'leaderboard').options;
    assert.deepEqual(defs.map((o) => o.name), ['page', 'period']);
    const typed = (...words) => { const args = parseOptions(defs, resolve(['level', 'leaderboard', ...words]).rest); assert.equal(validateOptions(defs, args), null, words.join(' ')); return [args.page ?? null, args.period ?? null].map(String); };
    assert.deepEqual(typed('week'), ['null', 'week']);
    assert.deepEqual(typed('this', 'month'), ['null', 'month']);
    assert.deepEqual(typed('2', 'month'), ['2', 'month']);
    assert.deepEqual(typed('2'), ['2', 'null']);
    assert.deepEqual(Object.keys(PERIODS), ['week', 'month']);
});
