// Anti-nuke (core/anti-nuke-manager.js + core/anti-nuke-logic.js): a simulated nuke, a legit bulk cleanup by the
// owner, an allow-listed bot, our own bots, a nuking bot whose managed role is neutered, kicks and webhooks.
// Discord and the database are fakes: config, the trusted list, our bot ids, the pause and the alert are replaced
// on the instance.
import test from 'node:test';
import assert from 'node:assert/strict';
import AntiNukeManager from '../core/anti-nuke-manager.js';
import {
    planStrip, thresholdsFrom, effectiveConfig, exemptReason, dangerousIn, withoutDangerous, DANGEROUS_MASK,
} from '../core/anti-nuke-logic.js';

const P = { Administrator: 8n, ManageChannels: 16n, BanMembers: 4n, SendMessages: 2048n, ViewChannel: 1024n, ManageRoles: 1n << 28n };
const OWNER = '100000000000000001';
const NUKER = '100000000000000002';
const TRUSTED_BOT = '100000000000000003';
const OUR_BOT = '100000000000000004';
const ROGUE_BOT = '100000000000000005';

function role(id, name, position, perms, managed = false) {
    const r = { id, name, position, managed, permissions: { bitfield: perms }, edits: [] };
    r.setPermissions = async (bits) => { r.edits.push(bits); r.permissions = { bitfield: bits }; };
    return r;
}

function fakeGuild() {
    const roles = {
        everyone: role('300000000000000000', '@everyone', 0, P.ViewChannel | P.SendMessages),
        admin: role('300000000000000001', 'Admin', 5, P.Administrator),
        mod: role('300000000000000002', 'Mod', 4, P.BanMembers),
        member: role('300000000000000003', 'Member', 1, P.ViewChannel | P.SendMessages),
        rogueManaged: role('300000000000000004', 'RogueBot', 3, P.Administrator | P.ManageChannels, true),
        top: role('300000000000000009', 'Top', 20, P.Administrator),
    };
    const members = new Map();
    const mkMember = (id, rs, bot = false) => {
        const cache = new Map(rs.map((r) => [r.id, r]));
        const m = {
            id, user: { id, bot }, removed: [],
            roles: {
                cache,
                get highest() { return [...cache.values()].sort((a, b) => b.position - a.position)[0] || roles.everyone; },
                remove: async (rid) => { m.removed.push(rid); cache.delete(rid); },
            },
            kick: async () => { m.kicked = true; },
            ban: async () => { m.banned = true; },
        };
        members.set(id, m);
        return m;
    };
    mkMember(NUKER, [roles.admin, roles.mod, roles.member]);
    mkMember(OWNER, [roles.admin]);
    mkMember(ROGUE_BOT, [roles.rogueManaged], true);
    mkMember(TRUSTED_BOT, [roles.member], true);
    const me = { id: OUR_BOT, roles: { highest: { position: 10 } }, permissions: { has: () => true } };
    const guild = {
        id: '200000000000000001', name: 'Test', ownerId: OWNER,
        members: { me, fetch: async (id) => members.get(id) || null, fetchMe: async () => me },
        channels: { fetch: async () => null },
        fetchOwner: async () => members.get(OWNER),
    };
    return { guild, roles, members };
}

function manager({ config = {}, whitelist = [] } = {}) {
    const m = new AntiNukeManager({ user: { id: OUR_BOT }, guilds: { cache: new Map() } });
    m.getConfig = async () => ({ enabled: 1, max_channel_deletes: 3, max_role_deletes: 3, max_kick_bans: 3, max_webhook_creates: 5,
        action_on_trigger: 'strip', alert_channel_id: null, lockdown_on_trigger: 0, notify_owner: 1, ...config });
    m.isWhitelisted = async (g, id) => whitelist.includes(id);
    m._ourBotIds = async () => new Set([OUR_BOT]);
    m._holdForTest = async () => false;
    m.alerts = [];
    m._sendAlert = async (guild, executor, actionType, count, cfg, outcome) => { m.alerts.push({ executor: executor.id, actionType, count, outcome }); };
    return m;
}

const user = (id, bot = false) => ({ id, bot, tag: `u${id.slice(-2)}`, username: `u${id.slice(-2)}` });

test('a simulated nuke: the third channel deletion strips the roles with dangerous permissions and alerts', async () => {
    const { guild, roles, members } = fakeGuild();
    const m = manager();
    try {
        for (let i = 0; i < 2; i++) await m.trackChannelDelete(guild, { id: `c${i}` }, user(NUKER));
        assert.equal(m.alerts.length, 0, 'below the limit: nothing yet');
        await m.trackChannelDelete(guild, { id: 'c3' }, user(NUKER));
        assert.equal(m.alerts.length, 1);
        const nuker = members.get(NUKER);
        assert.deepEqual(nuker.removed.sort(), [roles.admin.id, roles.mod.id].sort(), 'Admin and Mod removed, Member kept');
        assert.ok(nuker.roles.cache.has(roles.member.id));
        assert.equal(m.alerts[0].actionType, 'channel deletion');
        assert.equal(m.alerts[0].count, 3);
        assert.match(m.alerts[0].outcome.done.join(' '), /Removed @Admin, @Mod|Removed @Mod, @Admin/);
    } finally { m.stop(); }
});

test('a legit bulk cleanup by the server owner is never counted (no action, no alert)', async () => {
    const { guild, members } = fakeGuild();
    const m = manager();
    try {
        for (let i = 0; i < 10; i++) await m.trackChannelDelete(guild, { id: `c${i}` }, user(OWNER));
        for (let i = 0; i < 10; i++) await m.trackRoleDelete(guild, { id: `r${i}` }, user(OWNER));
        for (let i = 0; i < 10; i++) await m.trackBan(guild, { id: `b${i}` }, user(OWNER));
        assert.equal(m.alerts.length, 0);
        assert.equal(members.get(OWNER).removed.length, 0);
        assert.equal(m.getActionCount(guild.id, OWNER, 'channelDeletes'), 0, 'not even counted');
    } finally { m.stop(); }
});

test('an allow-listed bot doing bulk work is not counted; neither is one of our bots', async () => {
    const { guild } = fakeGuild();
    const m = manager({ whitelist: [TRUSTED_BOT] });
    try {
        for (let i = 0; i < 8; i++) await m.trackBan(guild, { id: `b${i}` }, user(TRUSTED_BOT, true));
        for (let i = 0; i < 8; i++) await m.trackWebhookCreate(guild, { id: `w${i}` }, user(OUR_BOT, true));
        assert.equal(m.alerts.length, 0);
        assert.equal(m.getActionCount(guild.id, TRUSTED_BOT, 'bans'), 0);
    } finally { m.stop(); }
});

test('a rogue bot: its managed role cannot be removed, so the dangerous permissions are taken off the role', async () => {
    const { guild, roles, members } = fakeGuild();
    const m = manager();
    try {
        for (let i = 0; i < 3; i++) await m.trackRoleDelete(guild, { id: `r${i}` }, user(ROGUE_BOT, true));
        assert.equal(m.alerts.length, 1);
        assert.equal(members.get(ROGUE_BOT).removed.length, 0, 'a managed role is never removed');
        assert.equal(roles.rogueManaged.edits.length, 1);
        assert.equal(roles.rogueManaged.edits[0] & DANGEROUS_MASK, 0n, 'no dangerous permission left');
        assert.match(m.alerts[0].outcome.done.join(' '), /Took Administrator, ManageChannels off @RogueBot/);
    } finally { m.stop(); }
});

test('kicks and bans share one counter; webhook creations have their own limit', async () => {
    const { guild } = fakeGuild();
    const m = manager({ config: { action_on_trigger: 'alert' } });
    try {
        await m.trackBan(guild, {}, user(NUKER));
        await m.trackKick(guild, {}, user(NUKER));
        assert.equal(m.alerts.length, 0);
        await m.trackKick(guild, {}, user(NUKER));
        assert.equal(m.alerts.length, 1, 'ban + kick + kick = 3');
        assert.equal(m.alerts[0].actionType, 'kick');
        const m2 = manager({ config: { action_on_trigger: 'alert' } });
        try {
            for (let i = 0; i < 4; i++) await m2.trackWebhookCreate(guild, {}, user(NUKER));
            assert.equal(m2.alerts.length, 0, '4 webhooks: under the default 5');
            await m2.trackWebhookCreate(guild, {}, user(NUKER));
            assert.equal(m2.alerts.length, 1);
            assert.equal(m2.alerts[0].actionType, 'webhook creation');
        } finally { m2.stop(); }
    } finally { m.stop(); }
});

test('the bot cannot touch roles above it: reported, not silently skipped', async () => {
    const { guild, roles, members } = fakeGuild();
    members.get(NUKER).roles.cache.set(roles.top.id, roles.top);
    const m = manager();
    try {
        for (let i = 0; i < 3; i++) await m.trackChannelDelete(guild, {}, user(NUKER));
        const o = m.alerts[0].outcome;
        assert.ok(o.problems.some((p) => /@Top: the role is at or above the bot's highest role/.test(p)), o.problems.join('|'));
        assert.ok(!members.get(NUKER).removed.includes(roles.top.id));
    } finally { m.stop(); }
});

test('the global protection pause holds the response but the alert still goes out', async () => {
    const { guild, members } = fakeGuild();
    const m = manager();
    m._holdForTest = async () => true;
    try {
        for (let i = 0; i < 3; i++) await m.trackChannelDelete(guild, {}, user(NUKER));
        assert.equal(members.get(NUKER).removed.length, 0);
        assert.match(m.alerts[0].outcome.problems.join(' '), /paused/);
    } finally { m.stop(); }
});

test('disabled servers are ignored; servers owned by the bot owner are protected without a row', async () => {
    const { guild } = fakeGuild();
    const m = manager();
    m.getConfig = async () => null;
    try {
        for (let i = 0; i < 5; i++) await m.trackChannelDelete(guild, {}, user(NUKER));
        assert.equal(m.alerts.length, 0);
    } finally { m.stop(); }
    assert.equal(effectiveConfig(null, { ownerId: 'a', botOwnerId: 'b' }), null);
    const implicit = effectiveConfig(null, { ownerId: 'a', botOwnerId: 'a' });
    assert.equal(implicit.enabled, 1);
    assert.equal(implicit.action_on_trigger, 'strip');
    const row = { enabled: 0 };
    assert.equal(effectiveConfig(row, { ownerId: 'a', botOwnerId: 'a' }), row, 'a saved row wins (owner turned it off)');
});

test('logic: limits, exemptions, the strip plan', () => {
    assert.deepEqual(thresholdsFrom({}), { channelDeletes: 3, roleDeletes: 3, bans: 3, webhookCreates: 5, messageDeletes: 100, channelCreates: 50, roleCreates: 50 });
    assert.deepEqual(thresholdsFrom({ max_channel_deletes: 7, max_role_deletes: 0, max_kick_bans: '4', max_webhook_creates: 999 }),
        { channelDeletes: 7, roleDeletes: 3, bans: 4, webhookCreates: 5, messageDeletes: 100, channelCreates: 50, roleCreates: 50 });
    assert.equal(exemptReason({ actorId: 'o', ownerId: 'o' }), 'server owner');
    assert.equal(exemptReason({ actorId: 'x', botOwnerId: 'x' }), 'bot owner');
    assert.equal(exemptReason({ actorId: 'b', fleetIds: new Set(['b']) }), 'one of our bots');
    assert.equal(exemptReason({ actorId: 't', whitelisted: true }), 'anti-nuke trusted list');
    assert.equal(exemptReason({ actorId: 'n', ownerId: 'o' }), null);
    const plan = planStrip({
        roles: [
            { id: 'e', name: '@everyone', position: 0, permissions: P.Administrator },
            { id: 'a', name: 'A', position: 2, permissions: P.Administrator },
            { id: 'm', name: 'M', position: 1, permissions: P.SendMessages },
            { id: 'b', name: 'B', position: 3, managed: true, permissions: P.BanMembers },
            { id: 'h', name: 'H', position: 9, permissions: P.ManageRoles },
        ],
        botTop: 5, everyoneId: 'e',
    });
    assert.deepEqual(plan.remove.map((r) => r.id), ['a']);
    assert.deepEqual(plan.neuter.map((r) => r.id), ['b']);
    assert.deepEqual(plan.cannot.map((c) => c.role.id), ['h']);
    assert.deepEqual(dangerousIn(P.Administrator | P.BanMembers), ['Administrator', 'BanMembers']);
    assert.equal(withoutDangerous(P.Administrator | P.SendMessages), P.SendMessages);
    assert.equal(planStrip({ roles: [{ id: 'a', name: 'A', position: 1, permissions: P.Administrator }], botTop: 5, canManageRoles: false }).cannot[0].why, 'the bot lacks Manage Roles');
});

// ── Anti-purge (migration 555): message deletions, counted in messages ──────

test('anti-purge: one bulk delete of 120 messages by a member strips their dangerous roles and alerts once', async () => {
    const { guild, roles, members } = fakeGuild();
    const m = manager();
    try {
        await m.trackMessageDeletes(guild, user(NUKER), 120);
        assert.equal(m.alerts.length, 1);
        assert.equal(m.alerts[0].actionType, 'message deletion');
        assert.equal(m.alerts[0].count, 120);
        assert.deepEqual(members.get(NUKER).removed.sort(), [roles.admin.id, roles.mod.id].sort());
    } finally { m.stop(); }
});

test('anti-purge: deletions add up across bulk deletes within the window, and act when the total reaches the limit', async () => {
    const { guild } = fakeGuild();
    const m = manager();
    try {
        await m.trackMessageDeletes(guild, user(NUKER), 60);
        await m.trackMessageDeletes(guild, user(NUKER), 30);
        assert.equal(m.alerts.length, 0, '90 of 100: nothing yet');
        assert.equal(m.getActionCount(guild.id, NUKER, 'messageDeletes'), 90);
        await m.trackMessageDeletes(guild, user(NUKER), 15);
        assert.equal(m.alerts.length, 1);
        assert.equal(m.alerts[0].count, 105);
    } finally { m.stop(); }
});

test('anti-purge: single deletions (MessageDelete) count one each, against the server\'s own limit', async () => {
    const { guild } = fakeGuild();
    const m = manager({ config: { max_message_deletes: 10 } });
    try {
        for (let i = 0; i < 9; i++) await m.trackMessageDeletes(guild, user(NUKER));
        assert.equal(m.alerts.length, 0);
        await m.trackMessageDeletes(guild, user(NUKER));
        assert.equal(m.alerts.length, 1);
        assert.equal(m.alerts[0].count, 10);
    } finally { m.stop(); }
});

test('anti-purge: our own bots\' purge commands and the server owner are never counted', async () => {
    const { guild, members } = fakeGuild();
    const m = manager();
    try {
        await m.trackMessageDeletes(guild, user(OUR_BOT, true), 500);
        await m.trackMessageDeletes(guild, user(OWNER), 500);
        assert.equal(m.alerts.length, 0);
        assert.equal(m.getActionCount(guild.id, OWNER, 'messageDeletes'), 0);
        assert.deepEqual(members.get(OWNER).removed, []);
    } finally { m.stop(); }
});

test('anti-purge: a trusted bot\'s cleanup is not counted, and other limits keep counting actions one by one', async () => {
    const { guild } = fakeGuild();
    const m = manager({ whitelist: [TRUSTED_BOT] });
    try {
        await m.trackMessageDeletes(guild, user(TRUSTED_BOT, true), 1000);
        assert.equal(m.alerts.length, 0);
        await m.trackMessageDeletes(guild, user(NUKER), 50);
        for (let i = 0; i < 2; i++) await m.trackChannelDelete(guild, { id: `c${i}` }, user(NUKER));
        assert.equal(m.getActionCount(guild.id, NUKER, 'channelDeletes'), 2, 'channel deletions are not weighted by message counts');
        assert.equal(m.alerts.length, 0);
    } finally { m.stop(); }
});

test('anti-purge: a bad count still counts as one message', async () => {
    const { guild } = fakeGuild();
    const m = manager();
    try {
        await m.trackMessageDeletes(guild, user(NUKER), undefined);
        await m.trackMessageDeletes(guild, user(NUKER), 'x');
        await m.trackMessageDeletes(guild, user(NUKER), -5);
        assert.equal(m.getActionCount(guild.id, NUKER, 'messageDeletes'), 3);
    } finally { m.stop(); }
});

test('anti-purge limit: 10 to 10,000 messages, anything else takes the default 100', () => {
    assert.equal(thresholdsFrom({ max_message_deletes: 250 }).messageDeletes, 250);
    assert.equal(thresholdsFrom({ max_message_deletes: '10' }).messageDeletes, 10);
    assert.equal(thresholdsFrom({ max_message_deletes: 10000 }).messageDeletes, 10000);
    for (const bad of [9, 10001, 0, -1, 2.5, 'lots', null]) {
        assert.equal(thresholdsFrom({ max_message_deletes: bad }).messageDeletes, 100, `${bad} falls back`);
    }
    assert.equal(effectiveConfig(null, { ownerId: '1', botOwnerId: '1' }).max_message_deletes, 100, 'bot-owner servers get the default too');
});
