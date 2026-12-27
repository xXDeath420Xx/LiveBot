import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * Reaction XP level-ups are announced for both people: the author of the reacted message and the
 * member who reacted. The member who reacted used to get the reward role with no level-up post.
 * Reactions on bot or webhook messages (role panels, rules, polls) earn no XP at all.
 */
const { default: LevelingManager } = await import('../core/leveling-manager.js');
const { default: pool } = await import('../utils/db.js');

const config = {
    enabled: 1, reaction_xp_enabled: 1, reaction_xp_min: 25, reaction_xp_max: 25,
    reaction_xp_cooldown_seconds: 300, reaction_xp_awards: 'both',
    level_up_mode: 'channel', level_up_channel_id: 'LVL', level_up_message: '{user} has reached level **{level}**.',
    announce_every_n: 1, announce_min_level: 0, announce_rewards_only: 0,
};

const fakeUser = (id) => ({ id, username: `u${id}`, tag: `u${id}`, bot: false, displayAvatarURL: () => `https://cdn/${id}.png` });
const fakeMember = (id) => ({ id, user: fakeUser(id), roles: { cache: new Map() } });

function manager() {
    // Skip the constructor: it starts timers and reads voice state
    const m = Object.create(LevelingManager.prototype);
    m.xpCooldowns = new Map();
    m.announcedLevels = new Map();
    m.client = null;
    m.getConfig = async () => config;
    m.getActiveMultiplier = async () => 1;
    m.getRoleRewards = async () => [];
    m.applyRewardRoles = async () => ({ added: [], removed: [] });
    return m;
}

test('reaction XP: the author and the member who reacted both go through the level-up check', async () => {
    const m = manager();
    const added = [];
    const checked = [];
    m.addXP = async (guildId, userId, amount, logLevelUp) => { added.push({ userId, amount, logLevelUp }); return 0; };
    m.checkLevelUp = async (message, oldLevel, opts) => { checked.push({ oldLevel, opts }); };

    const members = { giver: fakeMember('giver'), author: fakeMember('author') };
    const message = {
        guild: { id: 'G', members: { fetch: async (id) => members[id] } },
        channel: { id: 'C' },
        author: fakeUser('author'),
    };
    await m.handleReactionXP({ message }, fakeUser('giver'));

    // XP for both, and neither logs or grants on its own: checkLevelUp does that once
    assert.deepEqual(added, [
        { userId: 'giver', amount: 25, logLevelUp: false },
        { userId: 'author', amount: 25, logLevelUp: false },
    ]);
    assert.equal(checked.length, 2);
    assert.equal(checked[0].opts.member, members.giver, 'the member who reacted is the one checked');
    assert.deepEqual(checked[1].opts, {}, 'the author is the message author');
});

test('reaction XP: a reaction on a bot message (a role panel) earns nobody XP', async () => {
    const m = manager();
    const added = [];
    m.addXP = async (guildId, userId, amount) => { added.push(userId); return 0; };
    m.checkLevelUp = async () => { throw new Error('no level-up check expected'); };
    const guild = { id: 'G', members: { fetch: async (id) => fakeMember(id) } };
    const panel = { guild, channel: { id: 'ROLES' }, author: { ...fakeUser('vinny'), bot: true } };
    await m.handleReactionXP({ message: panel }, fakeUser('giver'));
    const webhook = { guild, channel: { id: 'C' }, author: fakeUser('hook'), webhookId: 'W' };
    await m.handleReactionXP({ message: webhook }, fakeUser('giver'));
    assert.deepEqual(added, []);
});

test('checkLevelUp announces the member who reacted, not the message author', async () => {
    const m = manager();
    const sent = [];
    const levelChannel = { id: 'LVL', isTextBased: () => true, send: async (payload) => { sent.push(payload); } };
    const message = {
        guild: { id: 'G', name: 'Server', channels: { cache: new Map([['LVL', levelChannel]]) }, members: { fetch: async () => null } },
        channel: { id: 'C' },
        author: fakeUser('author'),
        member: fakeMember('author'),
        url: 'https://discord.com/channels/G/C/M',
    };

    const realExecute = pool.execute;
    const queries = [];
    pool.execute = async (sql, params) => {
        queries.push(params);
        return /FROM user_levels/.test(sql) ? [[{ level: 1 }]] : [[undefined]];
    };
    try {
        await m.checkLevelUp(message, 0, { member: fakeMember('giver') });
    } finally {
        pool.execute = realExecute;
    }

    assert.deepEqual(queries[0], ['G', 'giver'], 'reads the level of the member who reacted');
    assert.equal(sent.length, 1, 'one level-up post');
    const embed = sent[0].embeds[0].toJSON();
    assert.match(embed.description, /<@giver>/);
    assert.doesNotMatch(embed.description, /author/);
    assert.equal(embed.thumbnail.url, 'https://cdn/giver.png');
    assert.match(embed.footer.text, /level 1/);
});
