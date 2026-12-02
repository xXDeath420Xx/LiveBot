import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

/*
 * Alt detection against the migrated CI database (migration 522): the tables, the join_gate_config defaults, the
 * retention rows and their sweep guards (bans and the shared list never age out; a "not an alt" decision stays while
 * the matched account is watched), and the live module's SQL end to end: the watch list (a ban is never downgraded,
 * an unban removes it), a flagged join, "Not an alt" remembering the pair, "Confirm" banning, and the page data.
 */
const pool = (await import('../utils/db.js')).default;
const alt = await import('../core/alt-detection.js');
const { sweepTable, sweepGuard } = await import('../jobs/retention-sweeper.js');

const base = 950000000000000000n + BigInt(crypto.randomInt(1, 1_000_000)) * 1000n;
const G = String(base + 1n);
const G2 = String(base + 2n);
after(async () => {
    for (const t of ['alt_watchlist', 'alt_flags']) await pool.query(`DELETE FROM ${t} WHERE guild_id IN (?, ?, 'global') AND user_id LIKE ?`, [G, G2, '95%']).catch(() => {});
    await pool.query('DELETE FROM join_gate_config WHERE guild_id IN (?, ?)', [G, G2]).catch(() => {});
    await pool.end().catch(() => {});
});

const H = 3_600_000;
const D = 86_400_000;
const user = (id, over = {}) => ({ id, username: `u${id.slice(-5)}`, globalName: null, avatar: null, bot: false, createdTimestamp: Date.now() - 400 * D, tag: `u${id.slice(-5)}`, ...over });
const guildOf = (id, extra = {}) => ({ id, name: 'CI server', vanityURLCode: null, channels: { fetch: async () => null }, members: { fetch: async () => null, ...extra.members }, ...extra });

test('migration 522: tables, defaults and retention rows', async () => {
    for (const t of ['alt_watchlist', 'alt_flags']) {
        const [r] = await pool.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [t]);
        assert.equal(r.length, 1, t);
    }
    await pool.query('INSERT INTO join_gate_config (guild_id) VALUES (?)', [G2]);
    const [[cfg]] = await pool.query('SELECT alt_enabled, alt_medium_action, alt_high_action, alt_watch_kicks, alt_watch_protection, alt_include_global FROM join_gate_config WHERE guild_id = ?', [G2]);
    assert.deepEqual({ ...cfg }, { alt_enabled: 0, alt_medium_action: 'log', alt_high_action: 'quarantine', alt_watch_kicks: 0, alt_watch_protection: 0, alt_include_global: 1 });
    const [rows] = await pool.query("SELECT table_name, timestamp_column, retain_days, enabled FROM data_retention_policy WHERE table_name IN ('alt_watchlist', 'alt_flags') ORDER BY table_name");
    assert.deepEqual(rows.map((r) => [r.table_name, r.timestamp_column, r.retain_days, Number(r.enabled)]),
        [['alt_flags', 'created_at', 180, 1], ['alt_watchlist', 'removed_at', 180, 1]]);
});

test('the watch-list sweep removes only old kick and protection rows', async () => {
    const [[{ schema }]] = await pool.query('SELECT DATABASE() AS `schema`');
    const ins = (id, source, days) => pool.query(
        'INSERT INTO alt_watchlist (guild_id, user_id, source, removed_at) VALUES (?, ?, ?, NOW() - INTERVAL ? DAY)', [G2, id, source, days]);
    await ins('9500000000000001', 'ban', 400);
    await ins('9500000000000002', 'kick', 400);
    await ins('9500000000000003', 'kick', 10);
    await ins('9500000000000004', 'protection', 400);
    await pool.query("INSERT INTO alt_watchlist (guild_id, user_id, source, removed_at) VALUES ('global', '9500000000000005', 'global', NOW() - INTERVAL 900 DAY)");
    await pool.query("INSERT INTO alt_watchlist (guild_id, user_id, source, removed_at) VALUES (?, '9500000000000006', 'ban', NULL)", [G2]);
    const out = await sweepTable(schema, { table_name: 'alt_watchlist', timestamp_column: 'removed_at', retain_days: 180, guard: sweepGuard('alt_watchlist') });
    assert.ok(out.deleted >= 2);
    const [left] = await pool.query("SELECT user_id FROM alt_watchlist WHERE user_id LIKE '95000000000000%' ORDER BY user_id");
    assert.deepEqual(left.map((r) => r.user_id), ['9500000000000001', '9500000000000003', '9500000000000005', '9500000000000006']);
});

test('the flag sweep keeps a "not an alt" while the matched account is watched', async () => {
    const [[{ schema }]] = await pool.query('SELECT DATABASE() AS `schema`');
    const flag = (u, matched, status, days) => pool.query(
        `INSERT INTO alt_flags (guild_id, user_id, matched_user_id, level, score, reasons, status, created_at)
         VALUES (?, ?, ?, 'high', 80, '[]', ?, NOW() - INTERVAL ? DAY)`, [G2, u, matched, status, days]);
    await flag('9500000000000101', '9500000000000001', 'open', 400);       // old, open: goes
    await flag('9500000000000102', '9500000000000001', 'dismissed', 400);  // matched still banned here: stays
    await flag('9500000000000103', '9500000000000005', 'dismissed', 400);  // matched on the shared list: stays
    await flag('9500000000000104', '9500000000000999', 'dismissed', 400);  // matched no longer watched: goes
    await flag('9500000000000105', '9500000000000999', 'open', 5);         // recent: stays
    await sweepTable(schema, { table_name: 'alt_flags', timestamp_column: 'created_at', retain_days: 180, guard: sweepGuard('alt_flags') });
    const [left] = await pool.query('SELECT user_id FROM alt_flags WHERE guild_id = ? ORDER BY user_id', [G2]);
    assert.deepEqual(left.map((r) => r.user_id), ['9500000000000102', '9500000000000103', '9500000000000105']);
});

test('end to end: watch list, a flagged join, "Not an alt" remembered, "Confirm" bans, page data', async () => {
    await pool.query("INSERT INTO join_gate_config (guild_id, alt_enabled, alt_high_action, alt_medium_action) VALUES (?, 1, 'log', 'log')", [G]);
    const guild = guildOf(G);
    const banned = user('9500000000000201', { username: 'Nightshade.Vex', globalName: 'Nightshade' });
    assert.equal(await alt.recordRemoval(guild, banned, { source: 'ban', reason: 'raids', removedAt: new Date(Date.now() - 20 * H) }), true);
    assert.equal(await alt.recordRemoval(guild, banned, { source: 'kick' }), false, 'kicks not watched here');
    const [[w]] = await pool.query('SELECT source, reason, name_key, display_key, avatar_fp FROM alt_watchlist WHERE guild_id = ? AND user_id = ?', [G, banned.id]);
    assert.deepEqual({ ...w }, { source: 'ban', reason: 'raids', name_key: 'nightshadevex', display_key: 'nightshade', avatar_fp: null });

    const joinerUser = user('9500000000000202', { username: 'nightshade_vex2', createdTimestamp: Date.now() - 6 * H });
    const member = { id: joinerUser.id, user: joinerUser, guild, joinedTimestamp: Date.now() };
    const cfg = (await pool.query('SELECT * FROM join_gate_config WHERE guild_id = ?', [G]))[0][0];
    assert.equal(await alt.checkAltOnJoin(member, cfg), null, 'log only');
    const [[flag]] = await pool.query('SELECT * FROM alt_flags WHERE guild_id = ? AND user_id = ?', [G, joinerUser.id]);
    assert.equal(flag.matched_user_id, banned.id);
    assert.equal(flag.level, 'high');
    assert.equal(flag.outcome, 'logged');
    assert.equal(flag.status, 'open');

    const page = await alt.pageData(null, G, {});
    assert.equal(page.settings.enabled, true);
    assert.equal(page.counts.ban, 1);
    assert.equal(page.open.length, 1);
    assert.equal(page.open[0].reasons[0].key, 'name');

    assert.deepEqual(await alt.dismissFlag(guild, flag.id, '9500000000000999'), { ok: true, undone: null });
    assert.equal(await alt.checkAltOnJoin(member, cfg), null);
    const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM alt_flags WHERE guild_id = ? AND user_id = ?', [G, joinerUser.id]);
    assert.equal(Number(n), 1, 'the dismissed pair is not flagged again');

    // A second alt, confirmed: banned through the guild.
    const other = user('9500000000000203', { username: 'NightshadeVex_alt', createdTimestamp: Date.now() - 2 * H });
    await alt.checkAltOnJoin({ id: other.id, user: other, guild, joinedTimestamp: Date.now() }, cfg);
    const [[f2]] = await pool.query('SELECT id FROM alt_flags WHERE guild_id = ? AND user_id = ?', [G, other.id]);
    const bans = [];
    const g2 = guildOf(G, { members: { fetch: async () => null, ban: async (id, o) => { bans.push([id, o.reason]); } } });
    assert.deepEqual(await alt.confirmFlag(g2, f2.id, '9500000000000999'), { ok: true });
    assert.equal(bans[0][0], other.id);
    const [[f2after]] = await pool.query('SELECT status, outcome, decided_by FROM alt_flags WHERE id = ?', [f2.id]);
    assert.deepEqual({ ...f2after }, { status: 'confirmed', outcome: 'banned', decided_by: '9500000000000999' });

    assert.equal(await alt.removeFromWatch(G, banned.id), true);
    const [gone] = await pool.query('SELECT 1 FROM alt_watchlist WHERE guild_id = ? AND user_id = ?', [G, banned.id]);
    assert.equal(gone.length, 0);
});
