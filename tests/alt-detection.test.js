import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';

/*
 * Alt detection, the live side (core/alt-detection.js) against a stubbed database (no query reaches MariaDB, no
 * avatar is downloaded: the accounts here use default avatars, or none at all):
 *   - the watch list: bans always, kicks and protection removals only when chosen, nothing while off; an unban removes
 *   - the ban-list backfill adds banned accounts and drops bans lifted while nobody was watching
 *   - the join gate: a match is flagged, logged and recorded; an alt detection error lets the join through and the
 *     age gate still runs; bots are never checked
 *   - the dashboard page renders (escaped, theme tokens only) and its routes keep the guild-admin gate, and
 *     confirming (a ban) needs Ban Members
 *   - privacy and retention: SAFETY tables, the retention guard, the same periods on the privacy page
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const H = 3_600_000;
const D = 86_400_000;

// ── stubbed database ─────────────────────────────────────────────────────────

const db = { configs: new Map(), watch: new Map(), sql: [], inserts: [], flags: [], fail: null, existingBans: [] };
const realExecute = pool.execute;
const realQuery = pool.query;
async function answer(q, params = []) {
    const flat = String(q).replace(/\s+/g, ' ').trim();
    db.sql.push({ sql: flat, params });
    if (db.fail && db.fail.test(flat)) throw new Error('stub: database down');
    if (/^SELECT \* FROM join_gate_config WHERE guild_id = \?/.test(flat)) return [[db.configs.get(params[0])].filter(Boolean), []];
    if (/^INSERT INTO alt_watchlist/.test(flat)) { db.inserts.push(params); return [{ affectedRows: 1 }, []]; }
    if (/^SELECT id, guild_id, user_id, source, reason, removed_at/.test(flat)) return [db.watch.get(params[0]) || [], []];
    if (/^DELETE FROM alt_watchlist WHERE guild_id = \? AND user_id = \?/.test(flat)) return [{ affectedRows: 1 }, []];
    if (/^INSERT INTO alt_flags/.test(flat)) { db.flags.push(params); return [{ insertId: db.flags.length }, []]; }
    if (/^SELECT user_id, avatar_hash, username, display_name FROM alt_watchlist/.test(flat)) return [db.existingBans, []];
    if (/^SELECT MAX\(joined_at\)/.test(flat)) return [[{ at: null }], []];
    return [[], []];
}
pool.execute = answer;
pool.query = answer;
after(async () => { pool.execute = realExecute; pool.query = realQuery; await pool.end().catch(() => {}); });

const alt = await import('../core/alt-detection.js');
const gate = await import('../core/join-gate.js');
const { registerAltDetectionRoutes, settingsPatch } = await import('../dashboard/routes/alt-detection.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

let gid = 900000000000000100n;
const newGuildId = () => String(++gid);
const guildOf = (id) => ({ id, name: 'Test server', vanityURLCode: null, ownerId: '1', channels: { fetch: async () => null }, members: { fetch: async () => null } });
const userOf = (id, over = {}) => ({ id, username: `user_${id.slice(-4)}`, globalName: null, avatar: null, bot: false, createdTimestamp: Date.now() - 400 * D, tag: `user_${id.slice(-4)}`, ...over });
const reset = () => { db.sql.length = 0; db.inserts.length = 0; db.flags.length = 0; db.fail = null; alt._reset(); };

// ── the watch list ───────────────────────────────────────────────────────────

test('bans go on the watch list only while alt detection is on; bots never', async () => {
    reset();
    const on = newGuildId();
    const off = newGuildId();
    db.configs.set(on, { guild_id: on, alt_enabled: 1 });
    db.configs.set(off, { guild_id: off, alt_enabled: 0 });
    assert.equal(await alt.recordRemoval(guildOf(on), userOf('700000000000000001', { username: 'Nightshade.Vex' }), { source: 'ban', reason: 'raiding' }), true);
    const row = db.inserts.at(-1);
    assert.deepEqual(row.slice(0, 4), [on, '700000000000000001', 'ban', 'raiding']);
    assert.equal(row[6], 'Nightshade.Vex');
    assert.equal(row[8], 'nightshadevex', 'folded name key');
    assert.equal(row[11], null, 'a default avatar has no fingerprint');
    assert.equal(await alt.recordRemoval(guildOf(off), userOf('700000000000000002'), { source: 'ban' }), false);
    assert.equal(await alt.recordRemoval(guildOf(on), userOf('700000000000000003', { bot: true }), { source: 'ban' }), false);
    assert.equal(db.inserts.length, 1);
});

test('kicks and protection removals are watched only when the server chose them', async () => {
    reset();
    const g = newGuildId();
    db.configs.set(g, { guild_id: g, alt_enabled: 1, alt_watch_kicks: 0, alt_watch_protection: 0 });
    assert.equal(await alt.recordRemoval(guildOf(g), userOf('700000000000000011'), { source: 'kick' }), false);
    assert.equal(await alt.recordRemoval(guildOf(g), userOf('700000000000000012'), { source: 'protection' }), false);
    const g2 = newGuildId();
    db.configs.set(g2, { guild_id: g2, alt_enabled: 1, alt_watch_kicks: 1, alt_watch_protection: 1 });
    assert.equal(await alt.recordRemoval(guildOf(g2), userOf('700000000000000013'), { source: 'kick' }), true);
    assert.equal(await alt.recordRemoval(guildOf(g2), userOf('700000000000000014'), { source: 'protection' }), true);
    assert.deepEqual(db.inserts.map((r) => r[2]), ['kick', 'protection']);
    // A later kick never downgrades a ban row.
    assert.ok(db.sql.some((s) => /source = IF\(source = 'ban' AND VALUES\(source\) <> 'ban', source, VALUES\(source\)\)/.test(s.sql)));
});

test('recordRemoval never throws: a database error is logged and reported as not recorded', async () => {
    reset();
    const g = newGuildId();
    db.configs.set(g, { guild_id: g, alt_enabled: 1 });
    db.fail = /^INSERT INTO alt_watchlist/;
    assert.equal(await alt.recordRemoval(guildOf(g), userOf('700000000000000021'), { source: 'ban' }), false);
});

test('an unban takes the account off the watch list', async () => {
    reset();
    assert.equal(await alt.removeFromWatch('900000000000000001', '700000000000000031'), true);
    assert.ok(db.sql.some((s) => s.sql.startsWith('DELETE FROM alt_watchlist WHERE guild_id = ? AND user_id = ?')
        && s.params[1] === '700000000000000031'));
    const src = read('events/guildBanRemove.js');
    assert.match(src, /removeFromWatch\(ban\.guild\.id, ban\.user\.id\)/);
    assert.match(read('events/guildBanAdd.js'), /watchForAlts\(guild, ban\.user, \{ source: 'ban'/);
    assert.match(read('events/guildMemberRemove.js'), /source: byUs \? 'protection' : 'kick'/);
});

test('the ban-list backfill adds banned accounts and drops bans lifted while nobody watched', async () => {
    reset();
    const g = newGuildId();
    db.configs.set(g, { guild_id: g, alt_enabled: 1 });
    db.existingBans = [{ user_id: '700000000000000099', avatar_hash: null, username: 'old', display_name: null }];
    const bans = new Collection([
        ['700000000000000041', { user: userOf('700000000000000041', { username: 'ban_one' }), reason: 'spam' }],
        ['700000000000000042', { user: userOf('700000000000000042', { username: 'ban_two' }), reason: null }],
        ['700000000000000043', { user: userOf('700000000000000043', { bot: true }), reason: null }],
    ]);
    const guild = { ...guildOf(g), bans: { fetch: async () => bans } };
    const out = await alt.backfillGuild(guild);
    db.existingBans = [];
    assert.equal(out.total, 3);
    assert.equal(out.added, 2);
    assert.ok(out.finishedAt);
    assert.deepEqual(db.inserts.map((r) => [r[1], r[2], r[3]]), [['700000000000000041', 'ban', 'spam'], ['700000000000000042', 'ban', null]]);
    const del = db.sql.find((s) => s.sql.startsWith("DELETE FROM alt_watchlist WHERE guild_id = ? AND source = 'ban' AND user_id IN (?)"));
    assert.deepEqual(del.params, [g, ['700000000000000099']]);
    assert.ok(db.sql.some((s) => s.sql === 'UPDATE join_gate_config SET alt_backfilled_at = NOW() WHERE guild_id = ?'));
    assert.equal((await alt.backfillStatus(g)).done, 3);
});

// ── the join gate ────────────────────────────────────────────────────────────

const memberOf = (guildId, over = {}) => {
    const user = userOf('800000000000000001', { username: 'nightshade_vex2', createdTimestamp: Date.now() - 6 * H, ...over });
    return { id: user.id, user, guild: guildOf(guildId), joinedTimestamp: Date.now(), joinedAt: new Date() };
};
const watchRow = (guildId, over = {}) => ({
    id: 1, guild_id: guildId, user_id: '700000000000000500', source: 'ban', reason: 'raids', removed_at: new Date(Date.now() - 20 * H),
    username: 'nightshade_vex', display_name: 'Nightshade', avatar_hash: null, avatar_fp: null, invite_code: null, confidence: null, ...over,
});

test('a likely alt is flagged with its reasons and the configured action; log only lets the join through', async () => {
    reset();
    const g = newGuildId();
    db.configs.set(g, { guild_id: g, alt_enabled: 1, alt_high_action: 'log', alt_medium_action: 'log' });
    db.watch.set(g, [watchRow(g)]);
    const verdict = await gate.checkJoin(memberOf(g));
    assert.equal(verdict, 'off', 'log only: nothing removed, the age gate (off here) decides');
    assert.equal(db.flags.length, 1);
    const [flagGuild, user, , matched, scope, , source, level, score, reasons, action, outcome] = db.flags[0];
    assert.deepEqual([flagGuild, user, matched, scope, source, level, action, outcome], [g, '800000000000000001', '700000000000000500', 'server', 'ban', 'high', 'log', 'logged']);
    assert.ok(score >= 70);
    assert.match(JSON.parse(reasons)[0].text, /nightshade_vex2/);
});

test('no match: nothing is flagged and the join goes on', async () => {
    reset();
    const g = newGuildId();
    db.configs.set(g, { guild_id: g, alt_enabled: 1 });
    db.watch.set(g, [watchRow(g)]);
    assert.equal(await gate.checkJoin(memberOf(g, { username: 'completely_unrelated' })), 'off');
    assert.equal(db.flags.length, 0);
});

test('an alt detection error never blocks a join, and the age gate still runs after it', async () => {
    reset();
    const g = newGuildId();
    db.configs.set(g, { guild_id: g, alt_enabled: 1, age_gate_enabled: 1, kick_under_hours: 1, apply_under_days: 0 });
    db.fail = /FROM alt_watchlist/;
    const verdict = await gate.checkJoin(memberOf(g, { createdTimestamp: Date.now() - 400 * D }));
    assert.equal(verdict, 'too_old_to_care', 'the age gate ran after the failed alt check');
    assert.equal(db.flags.length, 0);
});

test('bots are never checked; isRemoval stops the pipeline for a removal or a quarantine', async () => {
    reset();
    const g = newGuildId();
    db.configs.set(g, { guild_id: g, alt_enabled: 1 });
    db.watch.set(g, [watchRow(g)]);
    assert.equal(await gate.checkJoin(memberOf(g, { bot: true })), 'exempt');
    assert.equal(db.flags.length, 0);
    assert.equal(gate.isRemoval('alt_removed'), true);
    assert.equal(gate.isRemoval('alt_quarantined'), true);
    assert.equal(gate.isRemoval('allowed'), false);
});

test('an approved application outranks a match', async () => {
    reset();
    const g = newGuildId();
    db.configs.set(g, { guild_id: g, alt_enabled: 1, alt_high_action: 'ban' });
    db.watch.set(g, [watchRow(g)]);
    const real = pool.execute;
    pool.execute = async (q, p) => (/FROM join_gate_applications/.test(q) ? [[{ id: 5, status: 'approved', decided_at: new Date() }], []] : answer(q, p));
    try {
        assert.equal(await alt.checkAltOnJoin(memberOf(g), db.configs.get(g)), null);
    } finally { pool.execute = real; }
    assert.equal(db.flags.length, 0);
});

test('the join gate runs alt detection after the rejoin limit and before the age gate, inside its own try', () => {
    const src = read('core/join-gate.js');
    const rejoin = src.indexOf('const verdict = await checkRejoin(member, cfg);');
    const altAt = src.indexOf('await checkAltOnJoin(member, cfg)');
    const age = src.indexOf("if (!cfg.age_gate_enabled) return 'off';");
    assert.ok(rejoin > 0 && altAt > rejoin && age > altAt);
    assert.match(src.slice(altAt - 200, altAt + 400), /try \{[\s\S]*checkAltOnJoin[\s\S]*\} catch \(err\) \{/);
});

// ── the dashboard page ───────────────────────────────────────────────────────

const views = path.join(root, 'dashboard/views');
function renderPage(altDetection) {
    const engine = createViewEngine({ viewsDir: views, cache: false });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alt-page-'));
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/alt-detection'))}) %>`);
        return engine.renderFile(file, { guild: { id: '900000000000000001', name: 'Test' }, altDetection });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const sampleFlag = {
    id: 12, userId: '800000000000000001', name: '<b>joiner</b>', matchedUserId: '700000000000000500', matchedName: '<i>banned</i>',
    matchedScope: 'server', matchedSource: 'ban', matchedAvatar: null, level: 'high', score: 80,
    reasons: [{ key: 'avatar', points: 50, text: 'Same avatar (<99%> alike)' }], action: 'quarantine', outcome: 'quarantined',
    problem: null, status: 'open', createdAt: new Date(),
};

test('the page renders its settings, review list, lookup and ban list, escaping everything from members', async () => {
    const html = await renderPage({
        settings: { enabled: true, mediumAction: 'log', highAction: 'quarantine', watchKicks: false, watchProtection: true, includeGlobal: true, backfilledAt: new Date() },
        quarantineReady: false, reviewChannelSet: true, globalBan: { enabled: false, threshold: 75 },
        counts: { ban: 3, kick: 0, protection: 1, shared: 0 }, open: [sampleFlag], recent: [{ ...sampleFlag, id: 13, status: 'dismissed', decidedBy: '1', decidedAt: new Date() }],
        backfill: { startedAt: 1, total: 4, done: 4, added: 3, finishedAt: 2, problem: null },
        lookup: { query: '800000000000000001', user: { id: '800000000000000001', username: 'joiner', name: '<script>x</script>', avatar: null, createdAt: Date.now(), hasAvatar: false, avatarUsable: false }, inServer: true, onWatch: null, matches: [] },
        notice: 'released',
    });
    for (const s of ['Alt detection', 'Flagged joins to review', 'Look up an account', 'Recent decisions', 'Ban list', 'Not an alt', 'Confirm and ban',
        'action="/manage/900000000000000001/security/alts"', 'action="/manage/900000000000000001/alts/flags/12/dismiss"',
        'action="/manage/900000000000000001/alts/flags/12/confirm"', 'action="/manage/900000000000000001/alts/sync"',
        'Quarantine is not set up', 'taken out of quarantine', 'name="altEnabled"', 'name="altHighAction"', 'name="altMediumAction"',
        'name="altWatchKicks"', 'name="altWatchProtection"', 'name="altIncludeGlobal"', 'They use a default avatar']) {
        assert.ok(html.includes(s), s);
    }
    assert.ok(!html.includes('<b>joiner</b>') && !html.includes('<i>banned</i>') && !html.includes('<script>x</script>') && !html.includes('<99%>'), 'escaped');
    assert.ok(html.includes('&lt;i&gt;banned&lt;/i&gt;'));
    assert.match(html, /data-no-ajax="1"/);
});

test('the page renders empty, and when off', async () => {
    const html = await renderPage({ settings: { enabled: false }, counts: {}, open: [], recent: [], globalBan: { enabled: false } });
    assert.match(html, /Nothing to review/);
    assert.match(html, /Switch alt detection on/);
    assert.match(html, /New members are not checked/);
    assert.ok(!/Quarantine is not set up/.test(html), 'no warning while off');
    assert.ok(await renderPage(null));
});

test('the partial uses theme tokens only and never JSON.stringify', () => {
    const src = read('dashboard/views/partials/manage/alt-detection.ejs');
    assert.ok(!src.includes('JSON.stringify('));
    assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(src.replace(/<%[\s\S]*?%>/g, '')), 'no hard-coded colours');
    assert.ok(!/\sstyle="/i.test(src), 'no inline style attributes');
    assert.ok(!/\p{Extended_Pictographic}/u.test(src), 'no emoji');
});

// ── routes ───────────────────────────────────────────────────────────────────

function routeApp({ admin = true, banPerm = false } = {}) {
    const calls = [];
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    const checkAuth = (req, res, next) => { req.user = { id: '100' }; next(); };
    const checkGuildAdmin = (req, res, next) => {
        if (!admin) return res.status(403).send('no');
        req.guildObject = { id: req.params.guildId, ownerId: '1' };
        next();
    };
    registerAltDetectionRoutes(app, {
        checkAuth, checkGuildAdmin,
        deps: {
            gate: async () => ({ setConfig: async (id, patch) => { calls.push(['setConfig', id, patch]); return { ...patch, alt_backfilled_at: null }; } }),
            core: async () => ({
                backfillGuild: async (g) => { calls.push(['backfill', g.id]); return {}; },
                dismissFlag: async (g, id, actor, opts) => { calls.push(['dismiss', id, actor, opts]); return { ok: true, undone: 'released' }; },
                confirmFlag: async (g, id, actor) => { calls.push(['confirm', id, actor]); return { ok: true }; },
            }),
            access: async () => ({ ok: true, member: { id: '100', permissions: { has: () => banPerm } } }),
        },
    });
    return { app, calls };
}
function post(app, url, body = {}) {
    return new Promise((resolve, reject) => {
        const srv = app.listen(0, '127.0.0.1', () => {
            const data = new URLSearchParams(body).toString();
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method: 'POST', path: url,
                headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
                res.resume();
                res.on('end', () => { srv.close(); resolve({ status: res.statusCode, location: res.headers.location }); });
            });
            r.on('error', (e) => { srv.close(); reject(e); });
            r.write(data);
            r.end();
        });
    });
}
const G = '900000000000000001';
const ROUTES = [`/manage/${G}/security/alts`, `/manage/${G}/alts/sync`, `/manage/${G}/alts/flags/12/dismiss`, `/manage/${G}/alts/flags/12/confirm`];

test('every route keeps the guild-admin gate: a non-admin changes nothing', async () => {
    const { app, calls } = routeApp({ admin: false });
    for (const url of ROUTES) assert.equal((await post(app, url, { altEnabled: 'on' })).status, 403, url);
    assert.deepEqual(calls, []);
    const server = read('dashboard/server.js');
    assert.match(server, /registerAltDetectionRoutes\(app, \{ checkAuth, checkGuildAdmin \}\)/);
    const routes = read('dashboard/routes/alt-detection.js');
    assert.equal((routes.match(/app\.post\('/g) || []).length, 4);
    assert.equal((routes.match(/checkAuth, checkGuildAdmin, async/g) || []).length, 4, 'each route carries both checks');
});

test('settings save the alt_* columns and start the ban-list read the first time', async () => {
    const { app, calls } = routeApp();
    const r = await post(app, ROUTES[0], { altEnabled: 'on', altHighAction: 'ban', altMediumAction: 'nonsense', altWatchKicks: 'on' });
    assert.equal(r.status, 302);
    assert.equal(r.location, `/manage/${G}?page=alt-detection&success=saved`);
    assert.deepEqual(calls[0], ['setConfig', G, { alt_enabled: 1, alt_medium_action: 'log', alt_high_action: 'ban', alt_watch_kicks: 1, alt_watch_protection: 0, alt_include_global: 0 }]);
    assert.deepEqual(calls[1], ['backfill', G]);
    assert.deepEqual(settingsPatch({}), { alt_enabled: 0, alt_medium_action: 'log', alt_high_action: 'quarantine', alt_watch_kicks: 0, alt_watch_protection: 0, alt_include_global: 0 });
});

test('"Confirm and ban" needs Ban Members; "Not an alt" passes whether a ban may be lifted', async () => {
    let { app, calls } = routeApp({ banPerm: false });
    let r = await post(app, ROUTES[3]);
    assert.match(r.location, /alt_error=You%20need%20the%20Ban%20Members%20permission/);
    assert.deepEqual(calls, []);
    r = await post(app, ROUTES[2]);
    assert.equal(r.location, `/manage/${G}?page=alt-detection&notice=released`);
    assert.deepEqual(calls[0], ['dismiss', '12', '100', { mayUnban: false }]);
    ({ app, calls } = routeApp({ banPerm: true }));
    r = await post(app, ROUTES[3]);
    assert.equal(r.location, `/manage/${G}?page=alt-detection&notice=confirmed`);
    assert.deepEqual(calls[0], ['confirm', '12', '100']);
    r = await post(app, `/manage/${G}/alts/flags/abc/confirm`);
    assert.match(r.location, /alt_error=That%20flag%20was%20not%20found/);
});

// ── privacy, retention, registration ─────────────────────────────────────────

test('the new tables are SAFETY records with retention that matches the privacy page', async () => {
    const { classifyTable } = await import('../core/privacy-tables.js');
    const { TABLE_MAP } = await import('../core/privacy-map.js');
    assert.equal(classifyTable('alt_watchlist'), 'safety');
    assert.equal(classifyTable('alt_flags'), 'safety');
    assert.deepEqual(TABLE_MAP.alt_flags.columns, ['user_id', 'matched_user_id']);
    const { sweepGuard } = await import('../jobs/retention-sweeper.js');
    assert.equal(sweepGuard('alt_watchlist'), "`source` IN ('kick', 'protection')", 'bans and shared-list rows are never aged out');
    assert.match(sweepGuard('alt_flags'), /`status` <> 'dismissed' OR NOT EXISTS/);
    const mig = await import('../migrations/522_alt_detection.js');
    const rows = new Map(mig.RETENTION_ROWS.map(([t, c, d]) => [t, [c, d]]));
    assert.deepEqual(rows.get('alt_watchlist'), ['removed_at', 180]);
    assert.deepEqual(rows.get('alt_flags'), ['created_at', 180]);
    const inv = read('dashboard/content/legal/data-inventory.js');
    assert.match(inv, /P\('alt_watchlist', 180,/);
    assert.match(inv, /P\('alt_flags', 180,/);
    const privacy = read('dashboard/views/privacy-tailwind.ejs');
    assert.match(privacy, /Alt detection watch list[\s\S]*?deleted 180 days after the kick/);
    assert.match(privacy, /possible alt account[^<]*<\/td><td>180 days/);
    assert.match(privacy, /never an IP address or device data/);
});

test('the page is registered in the Protection section, with help, a log action and a slash command', async () => {
    const { PAGES } = await import('../core/manage-nav.js');
    const page = PAGES.find((p) => p.page === 'alt-detection');
    assert.equal(page.section, 'protection');
    const { pageHelp } = await import('../core/page-help.js');
    assert.ok(pageHelp('alt-detection'));
    const { isLogAction } = await import('../core/log-actions.js');
    assert.ok(isLogAction('join-gate.altFlagged'));
    assert.match(read('dashboard/views/manage-tailwind.ejs'), /'alt-detection': \{ partial: 'alt-detection'/);
    assert.match(read('dashboard/views/partials/manage/security.ejs'), /page=alt-detection/);
    const cmd = (await import('../commands/admin/protection.js')).default.data.toJSON();
    const alts = cmd.options.find((o) => o.name === 'joingate').options.find((o) => o.name === 'alts');
    assert.deepEqual(alts.options.map((o) => o.name), ['user', 'not-an-alt']);
});
