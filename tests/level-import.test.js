import './fixtures/test-log-dir.js';
/*
 * "Levels from another bot" on the Leveling page (core/level-import.js): what a pasted board or list says, who gets which level, that the
 * preview saves nothing, and that levels only go up unless somebody chose to replace them. No database, no Discord, and no request to any
 * other bot's site: the module has no way to make one.
 */
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { readList, planImport, importLevels, mee6BoardUrl, MEE6_PAGE, PROBLEMS } = await import('../core/level-import.js');
const { xpForLevel, totalXp, levelFromTotal, XP_CURVES, XP_CURVE_LABELS } = await import('../core/xp-curve.js');
const { default: pool } = await import('../utils/db.js');
const { default: configCache } = await import('../utils/configCache.js');
const { default: levelingAdmin } = await import('../dashboard/routes/api/features/leveling-admin.js');

const G = '100000000000000001';
const u = (n) => `2000000000000000${String(n).padStart(2, '0')}`;
const ANN = u(1), BEN = u(2), CAT = u(3), DAN = u(4), BOT = u(5), LEFT = u(6);
const player = (id, level, extra = {}) => ({ id, username: `user${id.slice(-1)}`, guild_id: G, avatar: 'x', message_count: 5, level, xp: totalXp(level, 0, 'mee6'), detailed_xp: [0, xpForLevel(level + 1, 'mee6'), totalXp(level, 0, 'mee6')], ...extra });
const board = (players, page = 0, guild = G) => JSON.stringify({ page, guild: { id: guild, name: 'Fixture server' }, xp_rate: 1, role_rewards: [], players });
const list = (text, opts = {}) => readList(text, { guildId: G, ...opts });
const short = (r) => r.entries.map((e) => [e.id || e.name, e.level, e.xp]);

test('MEE6\'s curve: the same XP gives the same level as there', () => {
    // From MEE6's own documentation: 5 * (lvl ^ 2) + (50 * lvl) + 100 for the next level.
    for (const lvl of [0, 1, 9, 49, 99]) assert.equal(xpForLevel(lvl + 1, 'mee6'), 5 * lvl ** 2 + 50 * lvl + 100);
    assert.equal(totalXp(10, 0, 'mee6'), 4675);
    assert.deepEqual([levelFromTotal(99, 'mee6').level, levelFromTotal(100, 'mee6').level, levelFromTotal(4675, 'mee6').level], [0, 1, 10]);
    assert.ok(XP_CURVES.every((c) => XP_CURVE_LABELS[c]));
    for (let n = 1; n < 120; n++) assert.ok(totalXp(n, 0, 'mee6') < totalXp(n, 0, 'default'), 'never more than ours, so a change to it lowers nobody');
});

test('a board as MEE6 shows it, one page or several after one another, with whatever the browser copied along', () => {
    const one = board([player(ANN, 12, { detailed_xp: [345, 1380, 9999] }), player(BEN, 3)]);
    const r = list(one);
    assert.deepEqual([short(r), r.mee6, r.nextPage, r.entries[0].share], [[[ANN, 12, totalXp(12, 0, 'mee6')], [BEN, 3, totalXp(3, 0, 'mee6')]], true, null, 0.25]);
    const two = list(`\uFEFFPretty-print\n${one}\n\n${board([player(CAT, 1)], 1)}\n`);
    assert.deepEqual([two.entries.length, two.nextPage], [3, null]);
    const full = board(Array.from({ length: MEE6_PAGE }, (_, i) => player(String(300000000000000000n + BigInt(i)), 1)));
    assert.equal(list(full).nextPage, 1, 'a full page means there is another');
    assert.equal(list(full + board([player(CAT, 1)], 1)).nextPage, null);
    assert.equal(list(board([player(CAT, 1)], 2) + full).nextPage, 1, 'page 2 was forgotten');
    assert.match(mee6BoardUrl(G, 1), new RegExp(`/leaderboard/${G}\\?limit=1000&page=1$`));
});

test('an ID written as a number keeps all its digits', () => {
    const id = '298765432109876543';   // JavaScript would read ...6544
    assert.equal(list(`[{"user_id": ${id}, "level": 7}]`).entries[0].id, id);
    assert.deepEqual(short(list(`{"users":[{"userId":${id},"totalXp":1200},{"user":{"id":"${ANN}"},"xp":"3,400"}]}`)), [[id, null, 1200], [ANN, null, 3400]]);
});

test('why a board cannot be used, in words that help', () => {
    assert.equal(list('  ').problem, 'empty');
    assert.equal(list('{"status_code": 401, "error": {"message": "Unauthorized"}}').problem, 'private');
    assert.equal(list('{"status_code": 404, "error": {"message": "Not found"}}').problem, 'none');
    assert.equal(list(board([player(ANN, 1)], 0, '100000000000000009')).problem, 'server');
    assert.equal(list(board([player(ANN, 1)]).slice(0, -20)).problem, 'cut');
    assert.equal(list('hello there').problem, 'nothing');
    assert.equal(list('{"players": []}').problem, 'nothing');
    for (const key of ['empty', 'private', 'none', 'server', 'cut', 'nothing', 'noXp', 'noLevel', 'members']) assert.match(PROBLEMS[key], /\.$/);
});

test('a plain list: IDs, mentions or usernames, one per line', () => {
    const text = `${ANN} 25\n<@${BEN}>, 12,400 XP\n<@!${CAT}>: level 7\n3. @dan.the.man\t4\n\njust words\nlvl 9`;
    const r = list(text);
    assert.deepEqual(short(r), [[ANN, 25, null], [BEN, null, 12400], [CAT, 7, null], ['dan.the.man', 4, null]]);
    assert.deepEqual(r.unread.map((x) => x.at), [6, 7]);
    assert.deepEqual(short(list(`${ANN} 25`, { numbers: 'xp' })), [[ANN, null, 25]]);
    assert.deepEqual(short(list(`${ANN},3,1200\n${BEN},4,2000`, { numbers: 'xp' })), [[ANN, null, 1200], [BEN, null, 2000]], 'the last number of a line counts');
    assert.deepEqual(short(list(`${ANN},7,120\n<@${BEN}>, 7,120\nann 1.204 XP`)), [[ANN, 120, null], [BEN, 7120, null], ['ann', null, 1204]], 'a column or a thousand');
    assert.deepEqual(short(list(`User ID;Username;Level;Total XP\n${ANN};"Ann; the first";12;4500\n${BEN};ben;x;`)), [[ANN, 12, 4500]]);
    assert.deepEqual(short(list('name,xp\n@ann,1200')), [['ann', null, 1200]]);
});

// ── who gets what ──
const person = (id, username, bot = false) => [id, { id, displayName: username, user: { id, username, bot } }];
const members = new Map([person(ANN, 'ann'), person(BEN, 'Ben'), person(CAT, 'cat'), person(DAN, 'dan'), person(BOT, 'levelbot', true)]);
const has = (level, xp = 0) => ({ level, xp });
const plan = (entries, opts = {}) => planImport({ entries: entries.map((e) => ({ id: '', name: '', xp: null, level: null, share: 0, ...e })), members, from: 'default', keep: 'level', replace: false, ...opts, current: new Map(opts.current ?? []) });
const levels = (p) => Object.fromEntries(p.rows.map((r) => [r.id, [r.before.level, r.after.level, r.change]]));

test('levels only go up, unless somebody chose to replace them', () => {
    const current = [[ANN, has(20)], [BEN, has(2, 50)]];
    const entries = [{ id: ANN, level: 12 }, { id: BEN, level: 12, share: 0.5 }, { id: CAT, level: 5 }, { id: LEFT, level: 40 }, { id: BOT, level: 9 }, { name: 'DAN', level: 3 }, { name: 'nobody', level: 3 }];
    const p = plan(entries, { current });
    assert.deepEqual(levels(p), { [ANN]: [20, 20, 'same'], [BEN]: [2, 12, 'up'], [CAT]: [0, 5, 'up'], [DAN]: [0, 3, 'up'] });
    assert.equal(p.rows.find((r) => r.id === BEN).after.xp, Math.floor(xpForLevel(13) / 2), 'half way into the level, as it was there');
    assert.deepEqual([p.gone, p.unknown, p.curve], [1, ['nobody'], 'default']);
    assert.deepEqual(levels(plan(entries, { current, replace: true }))[ANN], [20, 12, 'down']);
});

test('the XP can stay the same instead, or both with MEE6\'s curve for everybody', () => {
    const entries = [{ id: ANN, level: 10, xp: 4675 }];
    const current = [[BEN, has(3, 150)], [CAT, has(0, 120)], [DAN, has(3, 0)]];
    assert.deepEqual(levels(plan(entries, { keep: 'xp', current })), { [ANN]: [0, 9, 'up'] }, 'the same XP is worth less on our own curve');
    const both = plan(entries, { keep: 'both', current });
    assert.deepEqual([levels(both), both.curve, both.others], [{ [ANN]: [0, 10, 'up'] }, 'mee6', { up: 2, down: 0 }]);
    assert.equal(plan([{ id: ANN, level: 10 }], { keep: 'xp' }).problem, 'noXp');
    assert.equal(plan([{ id: ANN, xp: 10 }]).problem, 'noLevel');
});

// ── on the server's own data ──
let db;
const real = { execute: pool.execute, query: pool.query }, realInvalidate = configCache.invalidate;
after(async () => { Object.assign(pool, real); configCache.invalidate = realInvalidate; await pool.end().catch(() => {}); });
beforeEach(() => {
    db = { levels: new Map([[ANN, has(20)], [BEN, has(2, 50)]]), curve: 'default', wrote: [], told: [] };
    configCache.invalidate = (type, id) => db.told.push([type, id]);
    const run = async (sql, p = []) => {
        const q = sql.replace(/\s+/g, ' ').trim();
        if (/^SELECT user_id, level, xp FROM user_levels/.test(q)) return [[...db.levels].map(([user_id, r]) => ({ user_id, ...r }))];
        if (/^SELECT xp_curve/.test(q)) return [[{ xp_curve: db.curve }]];
        if (/^SELECT MIN\(level\)/.test(q)) return [[{ level: 10 }]];
        if (/^SELECT level, role_id FROM level_role_rewards/.test(q)) return [[]];
        if (/^SELECT DATE_FORMAT\(day/.test(q)) return [[{ day: '2026-12-28', xp: 100000 }]];
        if (/^(INSERT|UPDATE|DELETE)/.test(q)) db.wrote.push([q.replace(/ VALUES.*/, '').replace(/ SET .*/, ''), p]);
        if (/^INSERT INTO user_levels/.test(q)) for (const [, id, xp, level] of p[0]) db.levels.set(id, { level, xp });
        if (/^UPDATE user_levels/.test(q)) db.levels.set(p[3], { level: p[0], xp: p[1] });
        if (/^INSERT INTO level_config/.test(q)) db.curve = p[1];
        return [{ affectedRows: 1 }];
    };
    Object.assign(pool, { execute: run, query: run });
});
const server = (o = {}) => ({ id: G, name: 'Fixture server', memberCount: members.size, client: { users: { cache: new Map() } }, members: { cache: members, fetch: async () => { throw new Error('busy'); } }, channels: { cache: new Map() }, ...o });
const text = board([player(ANN, 12), player(BEN, 12), player(LEFT, 30)]);

test('the preview saves nothing; saving writes what the preview showed, and nobody\'s level goes down', async () => {
    const seen = await importLevels(server(), text);
    assert.deepEqual([seen.rows.map((r) => [r.id, r.after.level, r.change]), seen.saved, db.wrote], [[[ANN, 20, 'same'], [BEN, 12, 'up']], false, []]);
    const saved = await importLevels(server(), text, { save: true });
    assert.deepEqual(saved.rows, seen.rows);
    assert.deepEqual([db.levels.get(ANN), db.levels.get(BEN).level, db.levels.has(LEFT)], [has(20), 12, false]);
    assert.deepEqual(db.wrote.map(([q]) => q), ['INSERT INTO user_levels (guild_id, user_id, xp, level)'], 'no XP of today for it, and the curve is left alone');
});

test('replacing takes the XP off this week as well; MEE6\'s curve is set for the whole server', async () => {
    await importLevels(server(), text, { replace: true, save: true });
    assert.equal(db.levels.get(ANN).level, 12);
    assert.ok(db.wrote.some(([q, p]) => /level_xp_daily/.test(q) && p[1] === ANN && p[3] === totalXp(12) - totalXp(20)));
    db.wrote.length = 0;
    await importLevels(server(), board([player(CAT, 10)]), { keep: 'both', save: true });
    assert.deepEqual([db.curve, db.levels.get(CAT)], ['mee6', { level: 10, xp: 0 }]);
    assert.deepEqual(db.told, [['level_config', G]], 'the bot hears about the curve');
    assert.deepEqual(db.wrote.find(([q]) => /level_config/.test(q))[0], 'INSERT INTO level_config (guild_id, enabled, xp_curve)');
});

test('without the whole member list nothing is decided', async () => {
    const large = server({ id: '100000000000000002', memberCount: 900 });
    assert.equal((await importLevels(large, board([player(ANN, 12)], 0, large.id), { save: true })).problem, 'members');
    assert.deepEqual(db.wrote, []);
});

test('the page: the list goes up as a file, a problem comes back in words, and the save says what it did', async () => {
    const app = express(), seen = [];
    app.use((req, res, next) => { req.user = { id: ANN, username: 'ann' }; req.guildObject = server(); res.on('finish', () => seen.push(res.locals.changeSummary)); next(); });
    app.use(levelingAdmin);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const send = async (path, body, fields = {}) => {
        const form = new FormData();
        if (body !== null) form.append('list', new Blob([body]), 'list.txt');
        for (const [k, v] of Object.entries(fields)) form.append(k, v);
        const res = await fetch(`http://127.0.0.1:${srv.address().port}${path}`, { method: 'POST', body: form });
        return [res.status, await res.json()];
    };
    try {
        const big = text + ' '.repeat(300_000);   // more than a JSON body may be
        const [status, out] = await send('/import/preview', big, { keep: 'level' });
        assert.equal(status, 200);
        assert.deepEqual([out.up, out.down, out.same, out.gone, out.rewarded, out.saved, out.nextPage], [1, 0, 1, 1, 1, false, null]);
        assert.deepEqual(out.rows.map((r) => [r.user.username, r.before, r.after]), [['ann', 20, 20], ['Ben', 2, 12]]);
        assert.deepEqual(db.wrote, []);
        assert.deepEqual(await send('/import/preview', '{"status_code":401}'), [422, { error: PROBLEMS.private }]);
        assert.deepEqual(await send('/import', null), [422, { error: PROBLEMS.empty }]);
        assert.equal((await send('/import', text))[1].saved, true);
        assert.equal(seen.at(-1), 'Brought levels over from another bot: 1 member raised');
    } finally { srv.close(); }
});

test('nothing here asks another site: MEE6 allows no program to read its boards', () => {
    const src = fs.readFileSync(new URL('../core/level-import.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\bfetch\(|https?\.request|axios|undici/);
    const page = fs.readFileSync(new URL('../dashboard/views/partials/manage/leveling.ejs', import.meta.url), 'utf8');
    assert.match(page, /<a class="btn btn-secondary" id="cfk-lv-import-open" href="https:\/\/mee6\.xyz\/[^"]+" target="_blank" rel="noopener noreferrer">/, 'a link the admin opens');
});
