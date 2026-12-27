import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * Every level-up is announced, whatever earned the XP. Bonus XP (achievements, daily challenges,
 * games) used to give the reward role with no level-up post. Achievement rewards are paid only
 * where the server switched achievements on, so a hidden achievement levels nobody up.
 */
const { default: LevelingManager } = await import('../core/leveling-manager.js');
const { default: AchievementManager } = await import('../core/achievement-manager.js');
const { default: pool } = await import('../utils/db.js');

const baseConfig = {
    enabled: 1, level_up_mode: 'channel', level_up_channel_id: 'LVL',
    level_up_message: '{user} has reached level **{level}**.',
    announce_every_n: 1, announce_min_level: 0, announce_rewards_only: 0,
};

const fakeUser = (id) => ({ id, username: `u${id}`, tag: `u${id}`, bot: false, displayAvatarURL: () => `https://cdn/${id}.png` });
const fakeMember = (id) => ({ id, user: fakeUser(id), roles: { cache: new Map() } });
const textChannel = (id, sent) => ({ id, isTextBased: () => true, send: async (payload) => { sent.push({ id, payload }); } });

function manager(config = baseConfig) {
    // Skip the constructor: it starts timers and reads voice state
    const m = Object.create(LevelingManager.prototype);
    m.xpCooldowns = new Map();
    m.announcedLevels = new Map();
    m.client = null;
    m.getConfig = async () => config;
    m.getRoleRewards = async () => [{ level: 1, role_id: 'BABY' }];
    m.granted = [];
    m.applyRewardRoles = async (member, level, cfg, opts) => { m.granted.push({ id: member.id, level, from: opts.fromLevel }); return { added: [], removed: [] }; };
    return m;
}

function fakeGuild(channels, extra = {}) {
    return {
        id: 'G', name: 'Server', systemChannelId: null,
        channels: { cache: new Map(channels.map(c => [c.id, c])) },
        members: { fetch: async (id) => fakeMember(id) },
        ...extra,
    };
}

async function withPool(handler, fn) {
    const real = pool.execute;
    pool.execute = handler;
    try { return await fn(); } finally { pool.execute = real; }
}

test('bonus XP that crosses a level hands the level-up to announceBonusLevelUp', async () => {
    const m = manager();
    m.curveFor = async () => 'default';
    const calls = [];
    m.announceBonusLevelUp = async (...args) => { calls.push(args); };
    await withPool(async (sql) => (/^SELECT/.test(sql) ? [[{ xp: 0, level: 0 }]] : [{ affectedRows: 1 }]), async () => {
        await m.addXP('G', 'U', 250);
        await m.addXP('G', 'U', 250, false);
    });
    assert.equal(calls.length, 1, 'once, and not when the caller announces itself (logLevelUp=false)');
    assert.deepEqual(calls[0].slice(0, 3), ['G', 'U', 0]);
    assert.ok(calls[0][3] >= 1, 'the new level');
    assert.equal(calls[0][4], 250, 'the XP added, for the server log');
});

test('a bonus level-up gives the reward roles and posts in the level-up channel', async () => {
    const sent = [];
    const guild = fakeGuild([textChannel('LVL', sent)]);
    const m = manager();
    m.client = { guilds: { cache: new Map([['G', guild]]) }, users: { fetch: async (id) => fakeUser(id) } };
    await withPool(async () => [[undefined]], () => m.announceBonusLevelUp('G', 'eps', 0, 1, 250));
    assert.deepEqual(m.granted, [{ id: 'eps', level: 1, from: 0 }]);
    assert.equal(sent.length, 1, 'one level-up post');
    assert.equal(sent[0].id, 'LVL');
    const embed = sent[0].payload.embeds[0].toJSON();
    assert.match(embed.description, /<@eps> has reached level \*\*1\*\*/);
});

test('the same level-up reached by message XP and bonus XP at once is posted once', async () => {
    const sent = [];
    const guild = fakeGuild([textChannel('LVL', sent)]);
    const m = manager();
    await withPool(async () => [[undefined]], async () => {
        await Promise.all([
            m.announceLevelUp(guild, { user: fakeUser('U'), oldLevel: 0, newLevel: 1, sourceChannel: { id: 'C' } }),
            m.announceLevelUp(guild, { user: fakeUser('U'), oldLevel: 0, newLevel: 1, xpAdded: 50 }),
        ]);
        await m.announceLevelUp(guild, { user: fakeUser('U'), oldLevel: 1, newLevel: 2 });
    });
    assert.deepEqual(sent.map(s => s.payload.embeds[0].toJSON().footer.text), ['You are now level 1!', 'You are now level 2!']);
});

test('with no level-up channel set, a bonus level-up posts in the system channel; DM mode DMs', async () => {
    const sent = [];
    const guild = fakeGuild([textChannel('SYS', sent)], { systemChannelId: 'SYS' });
    const m = manager({ ...baseConfig, level_up_channel_id: null });
    await withPool(async () => [[undefined]], () => m.announceLevelUp(guild, { user: fakeUser('U'), oldLevel: 0, newLevel: 1 }));
    assert.deepEqual(sent.map(s => s.id), ['SYS']);

    const dms = [];
    const dmUser = { ...fakeUser('D'), send: async (p) => { dms.push(p); } };
    const dm = manager({ ...baseConfig, level_up_mode: 'dm' });
    await withPool(async () => [[undefined]], () => dm.announceLevelUp(guild, { user: dmUser, oldLevel: 0, newLevel: 1 }));
    assert.equal(dms.length, 1);
    assert.equal(sent.length, 1, 'nothing more in the server');
});

test('achievement XP is paid only where achievements are switched on', async () => {
    const xp = [];
    const am = new AchievementManager({ guilds: { cache: new Map() } });
    am.getLevelingManager = () => ({ isEnabledForGuild: async () => true, addXP: async (g, u, n) => { xp.push([g, n]); } });
    const rewards = [{ reward_type: 'xp', reward_amount: 250 }];
    const configs = { OFF: { enabled: 0 }, ON: { enabled: 1 } }; // NONE: no row (never set up)
    await withPool(async (sql, params) => {
        if (/FROM achievement_config/.test(sql)) return [[configs[params[0]]]];
        throw new Error(`unexpected query ${sql}`);
    }, async () => {
        assert.deepEqual(await am.awardRewards('U', 'NONE', rewards), []);
        assert.deepEqual(await am.awardRewards('U', 'OFF', rewards), []);
        assert.equal((await am.awardRewards('U', 'ON', rewards)).length, 1);
    });
    assert.deepEqual(xp, [['ON', 250]]);
});

test('a reward from an earlier level than the one announced says which level it is for', async () => {
    const { rewardText } = await import('../core/leveling-manager.js');
    const baby = { id: 'BABY', name: 'Digi-baby', toString: () => '<@&BABY>' };
    const child = { id: 'CHILD', name: 'Digi-child', toString: () => '<@&CHILD>' };
    const rewards = [{ level: 1, role_id: 'BABY' }, { level: 5, role_id: 'CHILD' }];
    assert.equal(rewardText([baby], rewards, 1, 'channel'), 'You earned the <@&BABY> role!');
    assert.equal(rewardText([baby], rewards, 2, 'channel'), 'You earned the <@&BABY> role (Level 1 reward)!');
    assert.equal(rewardText([baby], rewards, 2, 'dm'), 'You earned the **Digi-baby** role (Level 1 reward)!');
    assert.equal(rewardText([child, baby], rewards, 5, 'channel'), 'You earned these roles:\n• <@&BABY> (Level 1)\n• <@&CHILD> (Level 5)');
});
