// "Give to everyone who qualifies" (core/level-reward-run.js): members past a level before its reward was added get the role now, by
// the rules of a level-up, and nobody loses one.
import './fixtures/test-log-dir.js';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionsBitField } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: configCache } = await import('../utils/configCache.js');
const { default: LevelingManager } = await import('../core/leveling-manager.js');
const { startRewardRun, rewardRunStatus } = await import('../core/level-reward-run.js');

const uid = (n) => `30000000000000000${n}`, LOW = '400000000000000005', HIGH = '400000000000000010';
let G = '100000000000000000', config, levels, rewards;
const run = async (sql, params = []) => {
    if (/FROM level_role_rewards/.test(sql)) return [rewards];
    if (/FROM level_config/.test(sql)) return [[{ guild_id: G, enabled: 1, ...config }]];
    if (/FROM user_levels/.test(sql)) return [levels.filter((r) => r.level >= params[1])];
    return /^\s*select/i.test(sql) ? [[]] : [{ affectedRows: 1 }];
};
const real = { execute: pool.execute, query: pool.query };
beforeEach(() => {
    G = String(BigInt(G) + 1n); configCache.invalidateGuild?.(G);
    config = { reward_mode: 'stack', remove_reward_on_loss: 1 }; rewards = [{ level: 5, role_id: LOW }, { level: 10, role_id: HIGH }];
    pool.execute = run; pool.query = run;
});
after(async () => { pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {}); });

/** members: { n: [level, [role ids held], extra] } */
function server(members, { permissions = 'ManageRoles', editable = () => true } = {}) {
    const did = [];
    const guild = { id: G, members: { me: { permissions: new PermissionsBitField(permissions) } }, roles: { cache: new Map([LOW, HIGH].map((id) => [id, { id, name: id, editable: editable(id) }])) } };
    const people = new Map(Object.entries(members).map(([n, [, held, extra]]) => {
        const m = { id: uid(n), user: { id: uid(n), bot: false }, guild, ...extra };
        m.roles = { cache: new Map(held.map((r) => [r, {}])), add: async (r) => did.push(`${n} +${r.id === LOW ? 'low' : 'high'}`), remove: async (r) => did.push(`${n} -${r.id === LOW ? 'low' : 'high'}`) };
        return [m.id, m];
    }));
    guild.members.fetch = async (id) => { const m = people.get(id); if (!m || m.gone) throw new Error('Unknown Member'); return m; };
    levels = Object.entries(members).map(([n, [level]]) => ({ user_id: uid(n), level }));
    const manager = new LevelingManager({ isReady: () => false, once() {} });
    manager.client = { guilds: { cache: new Map([[G, guild]]) } };
    return { manager, did };
}
const finished = async () => { for (let i = 0; i < 200; i++) { const s = await rewardRunStatus(G); if (s && !s.running) return s; await new Promise((r) => setTimeout(r, 5)); } return assert.fail('it never ended'); };

test('everybody past a level gets what they miss, and nobody loses a role', async () => {
    const { manager, did } = server({ 1: [12, []], 2: [7, [LOW]], 3: [4, [HIGH]], 4: [30, [], { gone: true }], 5: [9, []], 6: [50, [], { user: { id: uid(6), bot: true } }] });
    assert.deepEqual(await startRewardRun(manager, G, uid(9), { paceMs: 0 }), { started: true });
    const s = await finished();
    assert.deepEqual(did, ['1 +low', '1 +high', '5 +low'], 'not the one below the level, who left, or a bot');
    assert.deepEqual([s.total, s.checked, s.given, s.failed, s.error], [5, 5, 3, 0, undefined]);
});

test('with "keep only the highest" the lower reward goes, as on a level-up', async () => {
    config.reward_mode = 'replace';
    const { manager, did } = server({ 1: [12, [LOW]], 2: [7, []] });
    await startRewardRun(manager, G, null, { paceMs: 0 });
    await finished();
    assert.deepEqual(did, ['1 +high', '1 -low', '2 +low']);
});

test('one run at a time, and it says why it cannot start', async () => {
    const { manager } = server({ 1: [12, []] }, { editable: (id) => id === LOW });
    assert.equal((await startRewardRun(manager, G, null, { paceMs: 30 })).started, true);
    assert.match((await startRewardRun(manager, G, null, { paceMs: 0 })).error, /running already/);
    assert.equal((await finished()).failed, 1, 'the role above the bot is counted');
    const start = async (options) => (await startRewardRun(server({ 1: [12, []] }, options).manager, G, null, { paceMs: 0 })).error;
    assert.match(await start({ permissions: [] }), /Manage Roles/);
    assert.match(await start({ editable: () => false }), /cannot give any of the reward roles/);
    manager.client.guilds.cache.clear();
    assert.match((await startRewardRun(manager, G)).error, /not in this server/);
});
