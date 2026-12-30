import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

/*
 * GAME-9: a role members can buy or earn must be one the person who puts it on the list could give in Discord, with no power they do
 * not have themselves (core/reward-roles.js). Every list is asked through its real save path; nothing reaches a database or Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);   // the Ko-fi code asks for one when it loads
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
let writes = [];
let answers = [];       // [regex, rows] for SELECTs
const run = async (sql, params) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^(INSERT|UPDATE|DELETE|REPLACE)/i.test(q)) { writes.push(q); return [{ affectedRows: 1, insertId: 7 }]; }
    return [answers.find(([re]) => re.test(q))?.[1] ?? []];
};
pool.execute = pool.query = run;
pool.getConnection = async () => ({ execute: run, query: run, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} });
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
beforeEach(() => { writes = []; answers = []; });

const { cannotGive, refuseReward } = await import('../core/reward-roles.js');
const { registerEconomyPageRoutes } = await import('../dashboard/routes/economy-pages.js');

const G = '100000000000000001';
const [OWNER, HELPER, MOD, ADMIN] = ['100000000000000010', '100000000000000011', '100000000000000012', '100000000000000013'];
const R = { plain: '100000000000000101', pings: '100000000000000102', admin: '100000000000000103', high: '100000000000000104', aboveBot: '100000000000000105', managed: '100000000000000106' };
const perms = (...flags) => new PermissionsBitField(flags);
const BOT_TOP = 50;

function server() {
    const role = (id, name, position, bits = [], over = {}) => [id, { id, name, position, managed: false, permissions: perms(...bits), editable: position < BOT_TOP && !over.managed, toString: () => `<@&${id}>`, ...over }];
    const roles = new Map([
        role(R.plain, 'Regular', 5), role(R.pings, 'Pinger', 6, [P.MentionEveryone]), role(R.admin, 'Boss', 7, [P.Administrator]),
        role(R.high, 'Above the mod', 30), role(R.aboveBot, 'Above the bot', 60), role(R.managed, 'Some bot', 5, [], { managed: true }),
    ]);
    const member = (id, position, ...flags) => [id, { id, user: { id, username: `u${id.slice(-2)}` }, permissions: perms(...flags), roles: { cache: new Map(), highest: { position } } }];
    const members = new Map([
        member(OWNER, 1), member(HELPER, 20, P.ManageGuild), member(MOD, 20, P.ManageGuild, P.ManageRoles), member(ADMIN, 3, P.Administrator),
    ]);
    return {
        id: G, name: 'Test', ownerId: OWNER, roles: { cache: roles }, channels: { cache: new Map() },
        members: { cache: members, me: { roles: { highest: { position: BOT_TOP } }, permissions: perms(P.ManageRoles) }, fetch: async (who) => { const id = who.user ?? who; if (!members.has(id)) throw new Error('Unknown Member'); return members.get(id); } },
    };
}
const guild = server();

test('who may put which role on a list', async () => {
    assert.match(await refuseReward(guild, HELPER, R.plain), /You need the Manage Roles permission/, 'opening the dashboard is not enough');
    assert.equal(await refuseReward(guild, MOD, R.plain), null);
    assert.match(await refuseReward(guild, MOD, R.high), /At or above your own highest role/);
    assert.match(await refuseReward(guild, MOD, R.pings), /permissions you do not have yourself \(Mention Everyone\)/);
    assert.match(await refuseReward(guild, MOD, R.admin), /Administrator/);
    assert.match(await refuseReward(guild, MOD, R.managed), /Managed by an integration/);
    for (const id of [OWNER, ADMIN]) {
        assert.equal(await refuseReward(guild, id, R.pings), null, 'owner and administrators: limited only by the bot');
        assert.equal(await refuseReward(guild, id, R.admin), null);
        assert.match(await refuseReward(guild, id, R.admin, { noStaff: true }), /"Boss" comes with Administrator\. For safety/, 'but never for sale');
        assert.match(await refuseReward(guild, id, R.aboveBot), /bot's highest role/);
    }
    assert.match(await refuseReward(guild, OWNER, '100000000000000999'), /no longer exists/);
    assert.match(await refuseReward(guild, '100000000000000088', R.plain), /not in this server/);
});

test('at the moment of giving: gone, out of reach, or grown too powerful', () => {
    assert.equal(cannotGive(guild.roles.cache.get(R.plain), { noStaff: true }), null);
    assert.match(cannotGive(undefined), /no longer exists/);
    assert.match(cannotGive(guild.roles.cache.get(R.aboveBot)), /The bot cannot give "Above the bot"/);
    assert.equal(cannotGive(guild.roles.cache.get(R.admin)), null, 'a level reward the owner chose keeps working');
    assert.match(cannotGive(guild.roles.cache.get(R.admin), { noStaff: true }), /For safety/);
});

// ── the coin shop ──
const routes = new Map();
registerEconomyPageRoutes({ post: (path, ...fns) => routes.set(path.split(':guildId/')[1], fns.at(-1)) }, { checkAuth: () => {}, checkGuildAdmin: () => {} });
async function post(path, userId, body) {
    let to = null;
    await routes.get(path)({ params: { guildId: G }, body, user: { id: userId }, guildObject: guild }, { redirect: (u) => { to = new URL(u, 'http://x'); } });
    return { error: to.searchParams.get('error'), success: to.searchParams.get('success'), page: to.searchParams.get('page') };
}
const roleItem = (roleId) => ({ item_name: 'A role', item_type: 'role', role_id: roleId, price: '0' });

test('coin shop: an administrator role cannot be sold, by nobody; a plain one can', async () => {
    for (const id of [HELPER, MOD, ADMIN, OWNER]) {
        assert.ok((await post('economy/shop/add', id, roleItem(R.admin))).error, id);
        assert.ok((await post('economy/shop/edit', id, { ...roleItem(R.admin), item_id: '1' })).error, id);
    }
    assert.match((await post('economy/shop/add', HELPER, roleItem(R.plain))).error, /Manage Roles/);
    assert.deepEqual(writes, [], 'nothing was stored');
    assert.deepEqual(await post('economy/shop/add', MOD, roleItem(R.plain)), { error: null, success: 'A role is in the shop.', page: 'economy' });
    assert.equal(writes.length, 1);
    assert.equal((await post('economy/shop/add', HELPER, { item_name: 'Cookie', item_type: 'consumable', price: '5' })).success, 'Cookie is in the shop.', 'an item without a role asks nothing');
});

// ── the other lists ──
test('loyalty rewards and community goals refuse the same roles and store nothing', async () => {
    const loyalty = await import('../core/loyalty-manager.js');
    answers = [[/COUNT\(\*\) AS n/, [{ n: 0 }]], [/FROM loyalty_rewards WHERE guild_id = \? AND id/, [{ id: 7, reward_type: 'role', role_id: R.plain }]]];
    const add = (createdBy, roleId) => loyalty.addReward(guild, { name: 'x', cost: 10, type: 'role', roleId, createdBy });
    assert.match((await add(MOD, R.pings)).error, /do not have yourself/);
    assert.match((await add(OWNER, R.admin)).error, /For safety/);
    assert.match((await add(MOD, null)).error, /Pick the role/);
    assert.deepEqual(writes, []);
    assert.equal((await add(MOD, R.plain)).ok, true);

    writes = [];
    const goals = await import('../core/community-goals-manager.js');
    const goal = (createdBy, role_id) => goals.createGoal({ guild, createdBy, title: 't', type: 'custom', target: 5, channel: null, reward: { coins: 0, xp: 0, role_id } });
    assert.match((await goal(MOD, R.high)).error, /own highest role/);
    assert.match((await goal(OWNER, R.admin)).error, /For safety/);
    assert.deepEqual(writes, []);
});

test('a reward that gets cheaper, or a goal that gets easier, gives its role to more people: one with staff permissions is asked about again', async () => {
    const loyalty = await import('../core/loyalty-manager.js');
    const goals = await import('../core/community-goals-manager.js');
    const DAY = 86_400_000, ENDS = Date.now() + 5 * DAY;
    const has = (role_id) => {
        answers = [
            [/FROM loyalty_rewards WHERE guild_id = \? AND id/, [{ id: 7, name: 'x', cost: 1000, reward_type: 'role', role_id, stock: 5, enabled: 1 }]],
            [/FROM community_goals/, [{ id: 3, goal_type: 'custom', status: 'active', target_value: 500, current_value: 100, title: 't', ends_ms: ENDS, reward_json: JSON.stringify({ coins: 0, xp: 0, role_id }) }]],
        ];
    };
    const reward = (by, change = {}) => loyalty.updateReward(guild, 7, { name: 'x', cost: 1000, type: 'role', roleId: answers[0][1][0].role_id, stock: 5, ...change }, by);
    const goal = (by, target, endsAt = ENDS) => goals.updateGoal(guild, 3, { title: 't', target, endsAt, reward: { coins: 0, xp: 0, role_id: answers[0][1][0].role_id } }, by);
    has(R.pings);
    for (const change of [{ cost: 1 }, { stock: 50 }, { stock: null }]) assert.match((await reward(MOD, change)).error, /do not have yourself \(Mention Everyone\)/, JSON.stringify(change));
    for (const [target, ends] of [[200, ENDS], [500, ENDS + 9 * DAY], [500, null]]) assert.match((await goal(MOD, target, ends)).error, /do not have yourself/, `${target}, ${ends}`);
    for (const [amount, mode] of [[5, 'add'], [499, 'set']]) assert.match((await goals.adjustCustom(guild, 3, amount, mode, MOD)).error, /do not have yourself/, mode);
    assert.deepEqual(writes, []);
    for (const change of [{}, { cost: 5000 }, { stock: 1 }, { name: 'New name' }]) assert.equal((await reward(MOD, change)).ok, true, JSON.stringify(change));
    for (const [target, ends] of [[900, ENDS], [500, ENDS - DAY]]) assert.notEqual((await goal(MOD, target, ends)).ok, false, `${target}, ${ends}`);
    for (const [amount, mode] of [[-5, 'add'], [50, 'set']]) assert.doesNotMatch(String((await goals.adjustCustom(guild, 3, amount, mode, MOD)).error), /yourself/, 'moved down');
    assert.equal((await reward(OWNER, { cost: 1 })).ok, true, 'the owner may');
    has(R.plain);
    assert.equal((await reward(MOD, { cost: 1, stock: null })).ok, true, 'an ordinary role');
});

test('stat roles: the page posts every rule, and only a new or changed one is checked', async () => {
    const { replaceGuildRules } = await import('../core/statrole-manager.js');
    const rule = (role_id, required_amount) => ({ role_id, stat_type: 'messages', required_amount: String(required_amount) });
    answers = [[/FROM statrole_configs/, [{ role_id: R.admin, stat_type: 'messages', required_amount: 5000 }]]];
    const save = (rows, userId = MOD) => replaceGuildRules(G, rows, { guild, userId });
    assert.match((await save([rule(R.admin, 1)])).errors[0], /Administrator/, 'an old rule made easier is a new rule');
    assert.match((await save([rule(R.admin, 5000), rule(R.high, 10)])).errors[0], /own highest role/);
    assert.deepEqual(writes, []);
    assert.deepEqual((await save([rule(R.admin, 5000), rule(R.plain, 10)])).errors, [], 'the rule the owner made stays');
});

test('Ko-fi tiers and the word game leader ask the same', async () => {
    const { default: router } = await import('../dashboard/routes/api/features/kofi.js');
    const handle = router.stack.find((l) => l.route?.path === '/tiers' && l.route.methods.post).route.stack.at(-1).handle;
    const tier = async (userId, role_id) => {
        const out = { status: 200 };
        const res = { status: (s) => { out.status = s; return res; }, json: (j) => { out.json = j; } };
        await handle({ params: { guildId: G }, body: { role_id, min_amount: 5 }, user: { id: userId }, guildObject: guild }, res);
        return out;
    };
    assert.equal((await tier(MOD, R.pings)).status, 400);
    assert.deepEqual(writes, []);
    assert.equal((await tier(MOD, R.plain)).status, 200);

    writes = [];
    const { saveFeatureConfig } = await import('../dashboard/routes/api/features/feature-config.js');
    const before = global.botManager;
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, guild]]) } }) };
    try {
        const no = await saveFeatureConfig(G, 'wordgames', { leaderboard_role_id: R.admin }, { user: { id: MOD } });
        assert.equal(no.status, 400);
        assert.match(no.json.error, /Administrator/);
        assert.ok(!writes.some((q) => /guild_feature_config/.test(q)));
        assert.equal((await saveFeatureConfig(G, 'wordgames', { leaderboard_role_id: R.plain }, { user: { id: MOD } })).status, 200);

        // Switched on again with the role somebody else chose.
        const set = (enabled, role) => { answers = [[/guild_feature_config/, [{ config: JSON.stringify({ enabled, leaderboard_role_id: role }) }]]]; };
        const change = (body, by = MOD) => saveFeatureConfig(G, 'wordgames', body, { user: { id: by } });
        set(false, R.pings);
        assert.match((await change({ enabled: true })).json.error, /Mention Everyone/);
        assert.equal((await change({ enabled: true }, OWNER)).status, 200);
        set(true, R.pings);
        assert.equal((await change({ enabled: true, wordseek_hint_after: 5 })).status, 200, 'it was on already');
        set(false, R.plain);
        assert.equal((await change({ enabled: true })).status, 200, 'an ordinary role');
    } finally { global.botManager = before; }
});

test('/level role-reward add, /economy shop create: the command says why and stores nothing', async () => {
    const replies = [];
    const interaction = (userId, options) => ({
        guild, guildId: G, user: { id: userId, username: 'u' }, member: guild.members.cache.get(userId), client: {},
        options, deferReply: async () => {}, reply: async (m) => { replies.push(m); }, editReply: async (m) => { replies.push(m); },
    });
    const level = (await import('../commands/community/level.js')).default;
    const saved = [];
    const manager = { addRoleReward: async (...a) => { saved.push(a); return true; } };
    const opts = (roleId) => ({ getInteger: () => 1, getRole: () => guild.roles.cache.get(roleId) });
    await level.handleRoleReward(interaction(MOD, opts(R.high)), manager, 'add');
    assert.match(replies.at(-1).content, /own highest role/);
    assert.deepEqual(saved, []);
    await level.handleRoleReward(interaction(MOD, opts(R.plain)), manager, 'add');
    assert.equal(saved.length, 1);

    const { handleCreate } = await import('../commands/economy/economy-shop-handler.js');
    const shop = (role) => ({ getString: (n) => ({ name: 'x', type: 'role' })[n] ?? null, getInteger: (n) => (n === 'price' ? 5 : null), getRole: () => role });
    await handleCreate(interaction(ADMIN, shop(guild.roles.cache.get(R.admin))));
    assert.match(replies.at(-1).content, /For safety/);
    await handleCreate(interaction(ADMIN, shop(null)));
    assert.match(replies.at(-1).content, /needs the role it gives/);
    assert.ok(!writes.some((q) => /INSERT INTO shop_items/.test(q)));
});

test('/economy shop buy: nothing is charged when the role cannot be given', async () => {
    const { handleBuy } = await import('../commands/economy/economy-shop-handler.js');
    for (const roleId of [R.aboveBot, R.admin, '100000000000000999']) {
        answers = [[/FROM shop_items s/, [{ id: 3, item_name: 'A role', item_type: 'role', role_id: roleId, price: 5, stock: -1, max_per_user: -1, is_active: 1, required_level: 0 }]]];
        let said = null;
        await handleBuy({ guild, guildId: G, client: {}, user: { id: MOD }, options: { getInteger: (n) => (n === 'item_id' ? 3 : null) }, deferReply: async () => {}, editReply: async (m) => { said = m.content; } });
        assert.match(said, /Nothing was charged/);
        assert.deepEqual(writes, [], roleId);
    }
});

test('a command that switches a feature on gives the roles it has stored again', async () => {
    const { handleConfig: loyalty } = await import('../commands/community/loyalty-handler.js');
    const { handleConfig: goals } = await import('../commands/games/arcade-goals-handler.js');
    const level = (await import('../commands/community/level.js')).default;
    const birthday = await import('../commands/community/engage-birthday-handler.js');
    const { receiveForTest } = await import('../core/cache-bus.js');
    const run = async (by, handler, more = {}) => {
        writes = [];
        for (const f of ['loyalty', 'communitygoals']) receiveForTest(JSON.stringify({ o: 'x', n: 'core/feature-config.js#invalidate', a: [f, G] }));   // remembered for a minute
        const said = [], member = guild.members.cache.get(by);
        const options = { getBoolean: (n) => (n === 'enabled' ? true : null), getInteger: () => null, getString: () => null, getChannel: () => null, getRole: () => null, ...more.options };
        await handler({
            guild, guildId: G, user: { id: by, username: 'u', tag: 'u' }, member, memberPermissions: member.permissions, options, client: more.client ?? {},
            deferReply: async () => {}, reply: async (m) => { said.push(m.content ?? 'card'); }, editReply: async (m) => { said.push(m.content ?? 'card'); },
        });
        return said.join();
    };
    const off = [/guild_feature_config/, [{ config: JSON.stringify({ enabled: 0 }) }]];
    const configured = [];
    const manager = { getConfig: async () => ({ enabled: 0 }), updateConfig: async () => { configured.push('leveling'); return true; }, configureBirthdays: async () => { configured.push('birthdays'); return true; } };
    const ways = {
        loyalty: [loyalty, {}, (role) => [off, [/FROM loyalty_rewards/, [{ role_id: role }]]]],
        'community goals': [goals, {}, (role) => [off, [/FROM community_goals/, [{ reward_json: JSON.stringify({ role_id: role }) }]]]],
        leveling: [(i) => level.handleSetup(i, manager), {}, (role) => [[/FROM level_config/, [{ enabled: 0 }]], [/FROM level_role_rewards/, [{ role_id: role }]]]],
        birthdays: [birthday.handleSetup, { client: { birthdayManager: manager }, options: { getChannel: () => ({ id: '1', isTextBased: () => true }) } }, (role) => [[/FROM birthday_config/, [{ enabled: 0, birthday_role_id: role }]]]],
    };
    for (const [what, [handler, more, stored]] of Object.entries(ways)) {
        configured.length = 0;
        answers = stored(R.pings);
        assert.match(await run(MOD, handler, more), /do not have yourself \(Mention Everyone\)/, what);
        assert.deepEqual([writes.filter((q) => /guild_feature_config/.test(q)), configured], [[], []], `${what}: it stays off`);
        assert.doesNotMatch(await run(OWNER, handler, more), /do not have yourself/, `${what}: the owner`);
        answers = stored(R.plain);
        assert.doesNotMatch(await run(MOD, handler, more), /do not have yourself|cannot/, `${what}: an ordinary role`);
    }
});

test('/level loyalty points: nobody gives points that buy a role they could not give', async () => {
    const { handleAdjust } = await import('../commands/community/loyalty-handler.js');
    const give = async (by, sign = 1) => {
        const said = [], member = guild.members.cache.get(by);
        await handleAdjust({ guild, guildId: G, user: { id: by }, member, options: { getUser: () => ({ id: MOD, bot: false }), getInteger: () => 10 }, deferReply: async () => {}, reply: async (m) => { said.push(m.content); }, editReply: async (m) => { said.push(m.content); } }, sign);
        return said.join();
    };
    answers = [[/FROM loyalty_rewards/, [{ role_id: R.pings }]]];
    assert.match(await give(MOD), /do not have yourself \(Mention Everyone\)/);
    assert.doesNotMatch(await give(MOD, -1), /do not have yourself/);
    assert.doesNotMatch(await give(OWNER), /do not have yourself/);
});
