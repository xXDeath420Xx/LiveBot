/*
 * Migration 531 on the throwaway CI MariaDB (tests/ci-db-list.txt): collect() reads the right rows and applyPlan() writes
 * them, re-checking in SQL so a stored choice is never overwritten. The plan is limited to this file's fixture ids before
 * anything is written, so other tests' rows are never touched; fixture rows are removed afterwards.
 * The migration is imported inside each test (a missing module must fail, not pass, under --test-force-exit).
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pool from '../utils/db.js';

const mig = () => import('../migrations/531_smoke_opt_in_grandfather.js');

const n = crypto.randomInt(1e6, 9e6);
const G = {
    CA: `531${n}01`, // cannabis activity (daily_joints), main bot, no row of any kind
    CB: `531${n}02`, // cannabis activity, custom bot
    CX: `531${n}03`, // cannabis activity, cannabis switched off by the server
    CC: `531${n}04`, // cannabis via command_usage 'puff'; 4/20 switched off by the server
    CJ: `531${n}05`, // only command_usage 'join': not cannabis
    GA: `531${n}06`, // grow activity (grow_timers), grow settings saved without an enabled key
    CR: `531${n}07`, // no activity, but /cannabis set up (guild_command_restrictions allowed = 1)
    CD: `531${n}08`, // only a denied cannabis restriction (allowed = 0): not a user
    CU: `531${n}09`, // only command_usage_daily 'cannabis toke'
    GD: `531${n}10`, // only command_usage_daily 'grow journal'
};
const GUILDS = Object.values(G);
const CH = {};            // tokes_channels ids: T1 used, chat commands on; T2 stream-bot row; T3 no command activity
let userId; let connId;

const q = (sql, p = []) => pool.query(sql, p).then(([r]) => r);
const cfg = async (gid, feature) => {
    const [r] = await q('SELECT config, updated_by FROM guild_feature_config WHERE guild_id = ? AND feature_key = ?', [gid, feature]);
    return r ? { config: JSON.parse(r.config), updated_by: r.updated_by } : null;
};
const feats = async (id) => JSON.parse((await q('SELECT features_enabled FROM tokes_channels WHERE id = ?', [id]))[0].features_enabled);

/** The plan inputs, limited to this file's fixtures. */
function only(input) {
    const g = (id) => GUILDS.includes(String(id));
    const c = (id) => Object.values(CH).includes(Number(id));
    return {
        ...input,
        cannabisActive: input.cannabisActive.filter(g), growActive: input.growActive.filter(g),
        featureRows: input.featureRows.filter((r) => g(r.guild_id)), scopedRows: input.scopedRows.filter((r) => g(r.guild_id)),
        customGuilds: input.customGuilds.filter(g), holidayRows: input.holidayRows.filter((r) => g(r.guild_id)),
        chatChannels: input.chatChannels.filter((r) => c(r.id)), activeChatChannelIds: input.activeChatChannelIds.filter(c),
    };
}

test.before(async () => {
    await q('INSERT INTO daily_joints (guild_id, user_id, last_claimed) VALUES (?, ?, NOW()), (?, ?, NOW()), (?, ?, NOW())',
        [G.CA, 'u1', G.CB, 'u1', G.CX, 'u1']);
    await q("INSERT INTO grow_timers (guild_id, user_id, strain_name, start_date) VALUES (?, 'u1', 'Test', CURDATE())", [G.GA]);
    await q(`INSERT INTO command_usage (guild_id, command, path, kind) VALUES (?, 'puff', 'puff', 'slash'), (?, 'join', 'join', 'prefix')`,
        [G.CC, G.CJ]);
    await q(`INSERT INTO command_usage_daily (day, guild_id, path, kind, uses) VALUES
        (CURDATE(), ?, 'cannabis toke', 'slash', 3), (CURDATE(), ?, 'grow journal', 'slash', 1), (CURDATE(), ?, 'join', 'prefix', 1)`,
        [G.CU, G.GD, G.CJ]);
    await q(`INSERT INTO guild_command_restrictions (guild_id, command_name, allowed) VALUES
        (?, 'cannabis', 1), (?, 'cheers', 1), (?, 'cannabis', 0), (?, 'grow', 0), (?, 'cannabis', 1)`,
        [G.CR, G.CR, G.CD, G.CD, G.CX]);
    await q('INSERT INTO guild_bot_mapping (guild_id, bot_id) VALUES (?, ?)', [G.CB, '531000000000000001']);
    await q('INSERT INTO guild_feature_config (guild_id, feature_key, config) VALUES (?, ?, ?), (?, ?, ?)',
        [G.CX, 'cannabis', '{"enabled":0,"require_age_gate":1}', G.GA, 'grow', '{"journal_channel_id":"55","enabled":null}']);
    await q("INSERT INTO holiday_countdowns (guild_id, slug, enabled) VALUES (?, 'fourtwenty', 0)", [G.CC]);

    userId = (await q('INSERT INTO tokes_users (primary_name) VALUES (?)', [`t531_${n}`])).insertId;
    connId = (await q("INSERT INTO tokes_platform_connections (user_id, platform, platform_id, platform_name, access_token) VALUES (?, 'kick', ?, ?, '')",
        [userId, `531${n}`, `t531_${n}`])).insertId;
    const chan = async (name, features) => (await q(
        "INSERT INTO tokes_channels (owner_id, connection_id, platform, channel_id, channel_name, features_enabled) VALUES (?, ?, 'kick', ?, ?, ?)",
        [userId, connId, `${name}${n}`, `${name}${n}`, features])).insertId;
    CH.T1 = await chan('t1_', '{"tokes": true, "spark": true, "sessions": true, "trivia": false, "commands": true}');
    CH.T2 = await chan('t2_', '{"emote_filter": false}');
    CH.T3 = await chan('t3_', '{"commands": true}');
    await q(`INSERT INTO tokes_activity_log (channel_id, platform, event_type, details) VALUES
        (?, 'kick', 'command', '!lit'), (?, 'kick', 'command', '!uptime'), (?, 'kick', 'join', 'Channel added')`, [CH.T1, CH.T2, CH.T3]);
});

test.after(async () => {
    const ids = GUILDS;
    for (const t of ['daily_joints', 'grow_timers', 'command_usage', 'command_usage_daily', 'guild_command_restrictions', 'guild_bot_mapping', 'guild_feature_config', 'guild_scoped_commands',
        'holiday_countdowns']) {
        await q(`DELETE FROM ${t} WHERE guild_id IN (?)`, [ids]).catch(() => {});
    }
    const chans = Object.values(CH);
    if (chans.length) {
        await q('DELETE FROM tokes_activity_log WHERE channel_id IN (?)', [chans]).catch(() => {});
        await q('DELETE FROM tokes_channels WHERE id IN (?)', [chans]).catch(() => {});
    }
    if (connId) await q('DELETE FROM tokes_platform_connections WHERE id = ?', [connId]).catch(() => {});
    if (userId) await q('DELETE FROM tokes_users WHERE id = ?', [userId]).catch(() => {});
    await pool.end().catch(() => {});
});

test('531 collect: the fixtures are planned as expected (join is not cannabis, set-up counts, explicit choices kept)', async () => {
    const { collect, planGrandfather } = await mig();
    const input = await collect(pool);
    const p = planGrandfather(only(input));
    assert.deepEqual(p.cannabisOn, [G.CA, G.CB, G.CC, G.CR, G.CU].sort());
    assert.deepEqual(p.growOn, [G.GA, G.GD].sort());
    assert.deepEqual(p.scopedInserts, [G.CA, G.CC, G.CR, G.CU, G.GA, G.GD].sort());
    assert.deepEqual(p.holidayInserts, [G.CA, G.CB, G.CR, G.CU].sort());
    assert.deepEqual(p.chatSwitches, [{ id: CH.T1, keys: ['strains'] }]);
    assert.deepEqual(p.skipped.map((s) => `${s.what}:${s.id}`).sort(), [`cannabis:${G.CX}`, `holiday:${G.CC}`].sort());
});

test('531 dry run writes nothing', async () => {
    const { up } = await mig();
    const log = console.log; console.log = () => {};
    try { await up(pool, { dryRun: true }); } finally { console.log = log; }
    assert.equal(await cfg(G.CA, 'cannabis'), null);
    assert.equal((await q('SELECT COUNT(*) c FROM guild_scoped_commands WHERE guild_id IN (?)', [GUILDS]))[0].c, 0);
});

test('531 apply: writes the plan, keeps every other stored value; a second run plans and writes nothing', async () => {
    const { collect, planGrandfather, applyPlan, SCOPED_NOTE } = await mig();
    const n1 = await applyPlan(pool, planGrandfather(only(await collect(pool))));
    assert.deepEqual(n1, { cannabis: 5, grow: 2, scoped: 6, holiday: 4, chatKeys: 1 });

    assert.deepEqual(await cfg(G.CA, 'cannabis'), { config: { enabled: 1 }, updated_by: 'migration-531' });
    assert.deepEqual((await cfg(G.GA, 'grow')).config, { journal_channel_id: '55', enabled: 1 });
    assert.deepEqual(await cfg(G.CX, 'cannabis'), { config: { enabled: 0, require_age_gate: 1 }, updated_by: null });
    assert.equal(await cfg(G.CJ, 'cannabis'), null);
    assert.equal(await cfg(G.CD, 'cannabis'), null, 'a denied restriction is not a user');
    assert.deepEqual((await cfg(G.CR, 'cannabis')).config, { enabled: 1 });
    assert.deepEqual((await cfg(G.GD, 'grow')).config, { enabled: 1 });
    assert.equal(await cfg(G.CA, 'grow'), null, 'cannabis activity does not switch grow on');

    const scoped = await q('SELECT guild_id, enabled, command_names, note FROM guild_scoped_commands WHERE guild_id IN (?) ORDER BY guild_id', [GUILDS]);
    assert.deepEqual(scoped.map((r) => [r.guild_id, Number(r.enabled), r.command_names, r.note]),
        [G.CA, G.CC, G.CR, G.CU, G.GA, G.GD].sort().map((g) => [g, 1, '[]', SCOPED_NOTE]));

    const hol = await q("SELECT guild_id, enabled, announce_channel_id FROM holiday_countdowns WHERE slug = 'fourtwenty' AND guild_id IN (?) ORDER BY guild_id", [GUILDS]);
    assert.deepEqual(hol.map((r) => [r.guild_id, Number(r.enabled), r.announce_channel_id]),
        [[G.CA, 1, null], [G.CB, 1, null], [G.CC, 0, null], [G.CR, 1, null], [G.CU, 1, null]].sort((a, b) => a[0].localeCompare(b[0])));

    assert.deepEqual(await feats(CH.T1), { tokes: true, spark: true, sessions: true, trivia: false, commands: true, strains: true });
    assert.deepEqual(await feats(CH.T2), { emote_filter: false });
    assert.deepEqual(await feats(CH.T3), { commands: true });

    const again = planGrandfather(only(await collect(pool)));
    for (const k of ['cannabisOn', 'growOn', 'scopedInserts', 'holidayInserts', 'chatSwitches']) assert.deepEqual(again[k], [], k);
    assert.deepEqual(await applyPlan(pool, again), { cannabis: 0, grow: 0, scoped: 0, holiday: 0, chatKeys: 0 });
});

test('531 apply: a value stored after the plan was made is never overwritten (the SQL re-checks)', async () => {
    const { applyPlan } = await mig();
    const stale = { cannabisOn: [G.CX], growOn: [], scopedInserts: [G.CA], holidayInserts: [G.CC],
        chatSwitches: [{ id: CH.T1, keys: ['trivia'] }, { id: CH.T2, keys: ['tokes; DROP TABLE x'] }] };
    assert.deepEqual(await applyPlan(pool, stale), { cannabis: 0, grow: 0, scoped: 0, holiday: 0, chatKeys: 0 });
    assert.deepEqual((await cfg(G.CX, 'cannabis')).config, { enabled: 0, require_age_gate: 1 });
    assert.equal((await feats(CH.T1)).trivia, false);
    assert.deepEqual(await feats(CH.T2), { emote_filter: false });
    const [cc] = await q("SELECT enabled FROM holiday_countdowns WHERE guild_id = ? AND slug = 'fourtwenty'", [G.CC]);
    assert.equal(Number(cc.enabled), 0);
});
