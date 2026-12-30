// Resetting levels: a schedule counts from the day it is switched on and never wipes a server the same night
// (core/leveling-settings.js, jobs/leveling-monthly-reset.js), and a reset takes the level reward roles back.
import './fixtures/test-log-dir.js';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, PermissionsBitField } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { resetCountStartsNow, nextScheduledReset, saveLevelingForm } = await import('../core/leveling-settings.js');
const { runMonthlyReset, startLevelReset, levelResetStatus } = await import('../jobs/leveling-monthly-reset.js');
const { default: LevelingManager } = await import('../core/leveling-manager.js');

const G = '100000000000000001', DAY = 86_400_000;
const NOW = Date.parse('2026-12-29T15:00:00Z');
let log = [], answers = {};
const run = async (sql, params = []) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    log.push([text, params]);
    const key = Object.keys(answers).find((k) => text.includes(k));
    return key ? [answers[key]] : /^select/i.test(text) ? [[]] : [{ affectedRows: 1 }];
};
const real = { execute: pool.execute, query: pool.query };
beforeEach(() => { log = []; answers = {}; pool.execute = run; pool.query = run; });
after(async () => { pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {}); });
const said = (part) => log.filter(([sql]) => sql.includes(part));

test('the count starts when the switch goes on, and when a shorter interval would be over already', () => {
    const starts = (before, enabled, days) => resetCountStartsNow(before && { monthly_reset_enabled: 1, reset_interval_days: 30, last_reset_at: new Date(NOW - 20 * DAY), ...before }, { enabled, days }, NOW);
    assert.equal(starts({ monthly_reset_enabled: 0 }, true, 30), true, 'switched on');
    assert.equal(starts({ monthly_reset_enabled: 0, last_reset_at: new Date(NOW - 400 * DAY) }, true, 30), true, 'also when it ran long ago');
    assert.equal(starts(null, true, 30), true, 'no settings yet');
    assert.equal(starts({}, true, 14), true, '14 days, 20 have passed');
    assert.equal(starts({}, true, 21), false, '21 days: tomorrow is still ahead');
    assert.equal(starts({}, false, 30), false, 'switched off');
    assert.equal(starts({ last_reset_at: new Date(NOW - 30 * DAY) }, true, 30), false, 'saving the page on the last day changes nothing');
});

test('the date on the page is the night the job takes', () => {
    const next = (last, days, now = NOW) => { const t = nextScheduledReset({ monthly_reset_enabled: 1, reset_interval_days: days, last_reset_at: last && new Date(last) }, now); return t && new Date(t).toISOString(); };
    // The job runs at 00:05:00 and writes the date a few seconds later, so 30 whole days have passed one night after the 30th.
    assert.equal(next('2026-12-16T00:05:12Z', 30), '2027-01-16T00:05:00.000Z');
    assert.equal(next('2026-12-29T15:00:00Z', 30), '2027-01-29T00:05:00.000Z', 'switched on this afternoon');
    assert.equal(next(null, 7), '2027-01-06T00:05:00.000Z', 'no date yet: counted from now');
    assert.equal(next('2026-01-01T00:00:00Z', 30), '2026-12-30T00:05:00.000Z', 'overdue: the next night');
    assert.equal(nextScheduledReset({ monthly_reset_enabled: 0, reset_interval_days: 30 }), null);
});

test('saving the Leveling page: the count restarts only when the schedule is switched on', async () => {
    const save = async (before) => {
        log = []; answers = { 'SELECT monthly_reset_enabled': before ? [before] : [] };
        await saveLevelingForm(G, { leveling_enabled: 'on', monthly_reset_enabled: 'on', reset_interval_days: '30' }, null);
        return log.findIndex(([sql]) => sql.includes('SET last_reset_at = NOW()'));
    };
    const at = await save({ monthly_reset_enabled: 0, reset_interval_days: 30, last_reset_at: null });
    assert.ok(at >= 0 && at < log.findIndex(([sql]) => sql.startsWith('INSERT INTO level_config')), 'before the switch is saved');
    assert.equal(await save({ monthly_reset_enabled: 1, reset_interval_days: 30, last_reset_at: new Date() }), -1);
});

const person = (id, roles, permissions = 0n) => {
    const m = { id, user: { id, bot: false }, permissions: new PermissionsBitField(permissions), taken: [] };
    m.roles = { cache: new Map(roles.map((r) => [r, {}])), remove: async (r) => { const role = r.id ?? r; if (role === 'high') throw new Error('Missing Permissions'); m.taken.push(role); } };
    return m;
};
const server = (members) => {
    const guild = { id: G, ownerId: '300000000000000009', members: { fetch: async (id) => (id ? members.find((m) => m.id === id) ?? Promise.reject(new Error('Unknown Member')) : new Collection(members.map((m) => [m.id, m]))) },
        roles: { cache: new Map([['500000000000000001', 1], ['500000000000000002', 2]].map(([id, position]) => [id, { id, name: `Role ${position}`, position, editable: true }])) } };
    for (const m of members) m.guild = guild;
    return { guilds: { cache: new Map([[G, guild]]) } };
};

test('the nightly run: a server without a date is given one instead of being wiped', async () => {
    answers = { 'SELECT guild_id, reset_interval_days': [] };
    await runMonthlyReset({ guilds: { cache: new Map() } });
    assert.equal(log[0][0], 'UPDATE level_config SET last_reset_at = NOW() WHERE monthly_reset_enabled = 1 AND last_reset_at IS NULL');
    assert.doesNotMatch(log[1][0], /IS NULL/);
    assert.deepEqual(said('DELETE FROM user_levels'), []);
});

test('a reset: XP gone, reward roles taken back, what the bot could not take is counted, staff left out when asked', async () => {
    const [A, HIGH, MOD] = [person('300000000000000001', ['500000000000000001']), person('300000000000000002', ['high']), person('300000000000000003', ['500000000000000001'], 'BanMembers')];
    answers = { 'SELECT role_id FROM level_role_rewards': [{ role_id: '500000000000000001' }, { role_id: 'high' }], 'DELETE FROM user_levels': { affectedRows: 12 } };
    const first = await startLevelReset(server([A, HIGH, MOD]), G, { exemptStaff: true });
    assert.equal(await startLevelReset(server([A]), G), null, 'one at a time');
    await first.done;
    assert.deepEqual([A.taken, MOD.taken], [['500000000000000001'], []]);
    const s = await levelResetStatus(G);
    assert.deepEqual([s.running, s.members, s.roles, s.rolesKept], [false, 12, 1, 1]);
    assert.ok(said('DELETE FROM user_levels')[0][1].includes(MOD.id), 'their XP stays');
    assert.equal(said('SET last_reset_at = NOW() WHERE guild_id = ?').length, 1, 'the schedule counts from here');
});

test('/level reset for one member takes their reward roles back, whatever "take back rewards" says', async () => {
    const A = person('300000000000000001', ['500000000000000001', '500000000000000002', '500000000000000009']);
    answers = { 'FROM level_role_rewards': [{ level: 2, role_id: '500000000000000001' }, { level: 5, role_id: '500000000000000002' }], 'FROM level_config': [{ guild_id: G, enabled: 1, reward_mode: 'stack', remove_reward_on_loss: 0 }] };
    const lm = new LevelingManager({ isReady: () => false, once() {} });
    lm.client = server([A]);
    const out = await lm.resetUser(G, A.id);
    assert.deepEqual(A.taken.sort(), ['500000000000000001', '500000000000000002'], 'and no other role');
    assert.deepEqual(out.removed.map((r) => r.name).sort(), ['Role 1', 'Role 2']);
    assert.deepEqual(await lm.resetUser(G, '300000000000000088'), { removed: [], skipped: [] }, 'somebody who left');
    pool.execute = async () => { throw new Error('down'); };
    assert.equal(await lm.resetUser(G, A.id), null);
});
