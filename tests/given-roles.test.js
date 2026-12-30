// A role the bot gives by itself is chosen on the dashboard by the same rule as in Discord: only somebody who could give it by hand can put
// it there (core/given-roles.js, core/reward-roles.js). Manage Server, or the bot manager role, opens the dashboard and is not
// enough. What is set stays. Every such route of the real dashboard is asked, as four people, with what is set in a small database.
import { wholeDashboard } from './fixtures/whole-dashboard.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { HERE, OURS, STAFF } from './fixtures/two-servers.js';

const site = await wholeDashboard();
const { default: pool } = await import('../utils/db.js');
const { refuseGiven } = await import('../dashboard/services/given-roles.js');
const { refuseNewRewards, roleIdsIn } = await import('../core/reward-roles.js');
const { saveFeatureConfig } = await import('../dashboard/routes/api/features/feature-config.js');
after(() => site.close());

const HELPER = '300000000000000021', MOD = '300000000000000022';   // Manage Server only; Manage Server and Manage Roles
const [PLAIN, BANS, BOSS, OTHER, KICKS] = ['500000000000000011', '500000000000000012', '500000000000000013', '500000000000000014', '500000000000000015'];
const { guild } = site.w;
const flags = (...list) => new PermissionsBitField(list);
for (const [id, name, position, ...powers] of [[PLAIN, 'Regular', 5], [BANS, 'Bans', 6, P.BanMembers], [BOSS, 'Boss', 7, P.Administrator], [OTHER, 'Other', 4], [KICKS, 'Kicks', 8, P.KickMembers]]) {
    guild.roles.cache.set(id, { id, name, position, managed: false, editable: true, permissions: flags(...powers), members: new Collection(), guild });
}
const member = guild.members.fetch;
const rights = { [HELPER]: flags(P.ManageGuild), [MOD]: flags(P.ManageGuild, P.ManageRoles) };
guild.members.fetch = async (id) => { const m = await member(id); return rights[m.id] ? { ...m, permissions: rights[m.id] } : m; };
const person = (id) => ({ id, username: 'kestrel', guilds: [{ id: HERE, name: 'Test server', permissions: String(P.ManageGuild), owner: false }] });

/** What is set: "Kicks" in every setting, chosen once by somebody who may. table -> rows, or (args, sql) -> rows. */
const SET = {
    guilds: [{ guild_id: HERE, live_role_id: KICKS, presence_live_role_id: null }],
    subscriptions: (args, sql) => (/ IN \(/.test(sql) ? args.slice(0, -1).flat().map((id) => ({ subscription_id: id, platform: 'twitch' })) : [{ place: 1, role: KICKS }]),
    twitch_teams: (args, sql) => (/team_name = /.test(sql) ? [] : [{ place: 4, role: KICKS, live_board_channel_id: null }]),
    twitch_role_sync_config: [{ mod_role_id: KICKS, vip_role_id: null, sync_roles: 1, enabled: 1 }],
    guild_streamer_auto_track: (args, sql) => (/<=>/.test(sql) ? (args[1] ? [] : [{ auto_id: 9, role_id: null, live_role_id: KICKS, enabled: 1, min_level: 5 }])
        : [String(args[0]) === '9' ? { auto_id: 9, role_id: PLAIN, live_role_id: KICKS, enabled: 1, min_level: 5 } : { auto_id: 1, role_id: OTHER, live_role_id: null, enabled: 1, min_level: 0 }]),
    reaction_role_panels: (args) => [{ id: Number(args[0]) || 3, guild_id: HERE, channel_id: OURS, message_id: null, panel_name: 'Pick', interaction_type: 'button' }],
    reaction_role_mappings: (args) => ({ 3: [{ id: 1, panel_id: 3, role_id: KICKS, min_level: 20 }], 7: [{ id: 2, panel_id: 7, role_id: PLAIN, min_level: null }] })[String(args[0])] ?? [],
    autoroles_config: [{ is_enabled: 1, roles_to_assign: JSON.stringify([KICKS]), bot_roles: null, require_roles: JSON.stringify([PLAIN]), ignore_roles: null }],
    welcome_settings: [{ auto_role_id: null }],
    birthday_config: [{ birthday_role_id: KICKS, enabled: 1 }],
    channel_access_watch: [{ guild_id: HERE, channel_id: OURS, role_id: KICKS, enabled: 1 }],
    verify_config: [{ guild_id: HERE, verified_role_id: KICKS, unverified_role_id: null, enabled: 1 }],
    moderation_config: [{ muted_role_id: KICKS }],
    quarantine_config: [{ quarantine_role_id: KICKS, is_enabled: 1 }],
    join_gate_config: [{ guild_id: HERE, spammer_role_id: KICKS, spammer_enabled: 1, spammer_action: 'flag', avatar_enabled: 1, avatar_flag_role_id: KICKS, name_filters_enabled: 1, name_flag_role_id: KICKS }],
};
let tables = SET, values = [];   // values: what the INSERTs carried
beforeEach(() => { tables = SET; });
const empty = pool.execute;
pool.execute = pool.query = async (sql, args = []) => {
    const q = String(sql?.sql || sql).replace(/\s+/g, ' ').trim();
    const nothing = await empty(sql, args);
    if (/^INSERT/i.test(q)) values.push([q, args]);
    const found = /^SELECT/i.test(q) && !/ JOIN /.test(q) ? tables[/ FROM (\w+)/.exec(q)?.[1]] : null;
    return found ? [typeof found === 'function' ? found([].concat(args), q) : found, []] : nothing;
};

/**
 * Every route that saves such a role: what is sent to put `role` where it is new, and what the page sends when it saves what is set.
 * A role is new in every place but its own: "Kicks" is the role of streamer 1, team 4, rule 9 and panel 3, not of the others.
 */
const ROUTES = {
    'POST /manage/:guildId/add-rr-mapping': [(role) => ({ panelId: '1', emoji_id: 'x', role_id: role })],
    'POST /manage/:guildId/update-autoroles': [(role) => ({ is_enabled: '1', roles_to_assign: [OTHER, role], require_roles: PLAIN }), { is_enabled: '1', roles_to_assign: KICKS, require_roles: [PLAIN] }],
    'POST /manage/:guildId/update-core-settings': [(role) => ({ timezone: 'UTC', prefix: '!', live_role_id: role }), { timezone: 'UTC', prefix: '!', live_role_id: KICKS }],
    'POST /manage/:guildId/update-announcements': [(role) => ({ announcement_channel_id: OURS, live_role_id: KICKS, presence_live_role_id: role }), { announcement_channel_id: OURS, live_role_id: KICKS }],
    'POST /manage/:guildId/edit-consolidated-streamer': [(role) => ({ subscriptions: { 1: { live_role_id: KICKS }, 2: { live_role_id: role } } }), { subscriptions: { 1: { live_role_id: KICKS } } }],
    'POST /manage/:guildId/tiktok/edit': [(role) => ({ subscription_id: '2', live_role_id: role }), { subscription_id: '1', live_role_id: KICKS }],
    'POST /manage/:guildId/add-team': [(role) => ({ teamName: 'test', liveRoleId: role })],
    'POST /manage/:guildId/update-team': [(role) => ({ teamId: '5', liveRoleId: role }), { teamId: '4', liveRoleId: KICKS }],
    'POST /manage/:guildId/twitch-role-sync/settings': [(role) => ({ sync_roles: '1', mod_role_id: KICKS, vip_role_id: role }), { sync_roles: '1', mod_role_id: KICKS }],
    'POST /manage/:guildId/security/joingate': [(role) => ({ enabled: '1', roleId: role }), { enabled: '1', roleId: KICKS }],
    'POST /manage/:guildId/security/spammer': [(role) => ({ spammerEnabled: '1', spammerAction: 'flag', spammerRoleId: role }), { spammerEnabled: '1', spammerAction: 'flag', spammerRoleId: KICKS }],
    'POST /manage/:guildId/update-moderation': [(role) => ({ muted_role_id: role }), { muted_role_id: KICKS }],
    'POST /manage/:guildId/update-quarantine': [(role) => ({ is_enabled: '1', quarantine_role_id: role }), { is_enabled: '1', quarantine_role_id: KICKS }],
    'POST /api/guilds/:guildId/reaction-roles/panels': [(role) => ({ channel_id: OURS, panel_name: 'Pick', mappings: [{ role_id: OTHER, label: 'a' }, { role_id: role, label: 'b' }] })],
    'PUT /api/guilds/:guildId/reaction-roles/panels/:panelId': [(role) => ({ mappings: [{ role_id: role, label: 'b' }] }), { mappings: [{ role_id: KICKS, label: 'b' }] }, '3'],
    'POST /api/guilds/:guildId/reaction-roles/panels/:panelId/mappings': [(role) => ({ role_id: role, label: 'b' })],
    'POST /api/guilds/:guildId/reaction-roles': [(role) => ({ channel_id: OURS, panel_name: 'Pick', roles: [{ role_id: OTHER, emoji_id: 'x' }, { role_id: role, emoji_id: 'y' }] })],
    'PATCH /api/guilds/:guildId/reaction-roles/:panelId': [(role) => ({ roles: [{ role_id: role, emoji_id: 'x' }] }), { roles: [{ role_id: KICKS, emoji_id: 'x' }] }, '3'],
    'POST /api/guilds/:guildId/streaming/subscriptions/bulk-update': [(role) => ({ subscriptionIds: ['1', '2'], live_role_id: role }), { subscriptionIds: ['1'], live_role_id: KICKS }],
    'PUT /api/guilds/:guildId/streaming/config': [(role) => ({ live_role_id: role }), { live_role_id: KICKS }],
    'POST /api/guilds/:guildId/streaming/subscriptions': [(role) => ({ platform: 'twitch', username: 'x', live_role_id: role })],
    'POST /api/guilds/:guildId/auto-track/configs': [(role) => ({ announcement_channel_id: OURS, role_id: OTHER, live_role_id: role }), { announcement_channel_id: OURS, live_role_id: KICKS, min_level: 5 }],
    'PATCH /api/guilds/:guildId/auto-track/configs/:autoId': [(role) => ({ live_role_id: role }), { live_role_id: KICKS }, '9'],
    'PATCH /api/guilds/:guildId/welcome': [(role) => ({ auto_role_id: role })],
    'POST /manage/:guildId/birthday/config': [(role) => ({ enabled: '1', birthday_role_id: role }), { enabled: '1', birthday_role_id: KICKS }],
    'POST /api/guilds/:guildId/channel-access/convert': [(role) => ({ channelId: OURS, roleId: role })],
    'POST /api/guilds/:guildId/channel-access/watch': [(role) => ({ channelId: OURS, roleId: role }), { channelId: OURS, roleId: KICKS }],
    'POST /api/guilds/:guildId/verification/settings': [(role) => ({ verifiedRoleId: KICKS, unverifiedRoleId: role }), { verifiedRoleId: KICKS }],
    'POST /api/guilds/:guildId/avatar-protection/settings': [(role) => ({ flagRoleId: role }), { flagRoleId: KICKS }],
    'POST /api/guilds/:guildId/name-filters/settings': [(role) => ({ flagRoleId: role }), { flagRoleId: KICKS }],
};
// Where everybody gets the role without anybody deciding: never one with Administrator or Manage Server, whoever chooses it.
const EVERYBODY = /autoroles|welcome$|joingate|spammer|update-moderation|update-quarantine|verification|avatar-protection|name-filters/;
// Members who are kept out or marked: never a role with any staff permission, the bot would not give it (tests/kept-out-roles.test.js).
const KEPT_OUT = /spammer|update-moderation|update-quarantine|avatar-protection|name-filters/;
// These settings have one place only, so what is set there is new nowhere.
const ONE_PLACE = /birthday|channel-access\/watch|update-core-settings|streaming\/config|joingate|spammer|update-moderation|update-quarantine|avatar-protection|name-filters|update-autoroles|verification/;

/** The sentence somebody reads after sending `body`: the answer of an API route, or what a form's address carries back. */
async function said(key, by, body, at = '1') {
    const [method, path] = key.split(' ');
    site.statements.length = 0;
    const r = await site.ask(method, path.replace(':guildId', HERE).replace(/:\w+/g, at), { user: person(by), body });
    return `${r.status} ${decodeURIComponent(r.to || '')} ${r.text}`.replace(/\\"/g, '"');
}
// The dashboard does things of its own meanwhile, so only the tables of these settings count.
const OWN_TABLES = Object.keys(SET).concat('guild_settings');
const wrote = () => site.statements.filter((q) => OWN_TABLES.includes(/^(?:INSERT(?: IGNORE)? INTO|UPDATE|DELETE FROM|REPLACE INTO) `?(\w+)/i.exec(q)?.[1]));
const REFUSED = /Manage Roles|do not have yourself|no longer exists|does not give|could not look at/;

test('Manage Server alone chooses no role the bot gives, Manage Roles none with powers one does not have', async () => {
    for (const [key, [send]] of Object.entries(ROUTES)) {
        assert.match(await said(key, HELPER, send(PLAIN)), /You need the Manage Roles permission/, key);
        assert.deepEqual(wrote(), [], `${key}: nothing is saved`);
        assert.match(await said(key, MOD, send(BANS)), /"Bans" comes with permissions you do not have yourself \(Ban Members\)/, key);
        assert.deepEqual(wrote(), [], `${key}: nothing is saved`);
        assert.doesNotMatch(await said(key, MOD, send(PLAIN)), REFUSED, `${key}: an ordinary role goes through`);
    }
    assert.deepEqual(site.failed, []);
});

test('what is set stays when somebody saves the rest of the page, and is new in every other place', async () => {
    for (const [key, [send, asItIs, at]] of Object.entries(ROUTES)) {
        if (asItIs) assert.doesNotMatch(await said(key, HELPER, asItIs, at), REFUSED, `${key}: as it was`);
        if (!ONE_PLACE.test(key)) assert.match(await said(key, MOD, send(KICKS)), /do not have yourself \(Kick Members\)/, `${key}: elsewhere`);
    }
    assert.match(await said('POST /api/guilds/:guildId/verification/settings', MOD, { unverifiedRoleId: KICKS }), /do not have yourself \(Kick Members\)/);
    assert.match(await said('POST /manage/:guildId/update-autoroles', MOD, { is_enabled: '1', roles_to_assign: KICKS, bot_roles: KICKS, require_roles: PLAIN }), /do not have yourself \(Kick Members\)/);
});

test('the role that is saved is the one that is asked about, whatever else is in the request', async () => {
    // The fields of all the other routes, each with the role that is set at its own place, or an ordinary one.
    const noise = {
        role_id: KICKS, mappings: [{ role_id: KICKS }], roles: [{ role_id: KICKS, emoji_id: 'x' }], panelId: '3', live_role_id: KICKS, presence_live_role_id: OTHER, subscription_id: '1', subscriptionIds: ['1'],
        subscriptions: { 1: { live_role_id: KICKS } }, liveRoleId: KICKS, teamId: '4', autoId: '9', roles_to_assign: KICKS, bot_roles: OTHER, auto_role_id: OTHER,
        verifiedRoleId: KICKS, unverifiedRoleId: OTHER, roleId: KICKS, channelId: OURS, birthday_role_id: KICKS, flagRoleId: KICKS, spammerRoleId: KICKS, muted_role_id: KICKS, quarantine_role_id: KICKS, mod_role_id: KICKS, vip_role_id: OTHER,
        new: KICKS, live: KICKS, panel: KICKS, people: KICKS, flag: KICKS, guildId: '200000000000000002',
    };
    for (const [key, [send]] of Object.entries(ROUTES)) {
        assert.match(await said(key, MOD, { ...noise, ...send(BANS) }), /"Bans" comes with permissions you do not have yourself/, key);
        assert.deepEqual(wrote(), [], `${key}: nothing is saved`);
    }
});

test('the owner chooses any role, except Administrator where everybody gets it', async () => {
    for (const [key, [send]] of Object.entries(ROUTES)) {
        const bans = await said(key, STAFF, send(BANS));
        if (KEPT_OUT.test(key)) assert.match(bans, /"Bans" comes with Ban Members\. The bot does not give that to a member it keeps out/, key);
        else assert.doesNotMatch(bans, REFUSED, key);
        const boss = await said(key, STAFF, send(BOSS));
        if (KEPT_OUT.test(key)) assert.match(boss, /does not give that to a member it keeps out/, key);
        else if (EVERYBODY.test(key)) assert.match(boss, /"Boss" comes with Administrator\. For safety, the bot does not give out a role like that here/, key);
        else assert.doesNotMatch(boss, REFUSED, key);
    }
});

test('a save that switches a setting on gives its role anew, also when it does not name it', async () => {
    const off = (table, row) => { tables = { ...SET, [table]: [{ ...SET[table][0], ...row }] }; };
    for (const [key, table, row, body] of [
        ['POST /manage/:guildId/security/joingate', 'verify_config', { enabled: 0 }, { enabled: '1' }],
        ['POST /api/guilds/:guildId/verification/settings', 'verify_config', { enabled: 0 }, { enabled: true }],
        ['POST /api/guilds/:guildId/avatar-protection/settings', 'join_gate_config', { avatar_enabled: 0 }, { enabled: true }],
        ['POST /api/guilds/:guildId/name-filters/settings', 'join_gate_config', { name_filters_enabled: 0 }, { enabled: true }],
        ['POST /manage/:guildId/update-autoroles', 'autoroles_config', { is_enabled: 0 }, { is_enabled: '1', roles_to_assign: KICKS, require_roles: PLAIN }],
        ['POST /manage/:guildId/update-quarantine', 'quarantine_config', { is_enabled: 0 }, { is_enabled: '1', quarantine_role_id: KICKS }],
        ['POST /manage/:guildId/security/spammer', 'join_gate_config', { spammer_action: 'kick' }, { spammerEnabled: '1', spammerAction: 'flag', spammerRoleId: KICKS }],
        ['POST /manage/:guildId/twitch-role-sync/settings', 'twitch_role_sync_config', { sync_roles: 0 }, { sync_roles: '1', mod_role_id: KICKS }],
        ['POST /manage/:guildId/birthday/config', 'birthday_config', { enabled: 0 }, { enabled: '1', birthday_role_id: KICKS }],
    ]) {
        off(table, row);
        assert.match(await said(key, MOD, body), /do not have yourself \(Kick Members\)/, `${key}: switched on`);
        assert.deepEqual(wrote(), [], `${key}: nothing is saved`);
        const owner = await said(key, STAFF, body);
        if (KEPT_OUT.test(key)) assert.match(owner, /does not give that to a member it keeps out/, `${key}: not even the owner`);
        else assert.doesNotMatch(owner, REFUSED, `${key}: the owner may`);
        tables = SET;
        assert.doesNotMatch(await said(key, HELPER, body), REFUSED, `${key}: it was on already`);
    }
    // An ordinary role: anybody who can open the page may switch it off and on again.
    off('verify_config', { enabled: 0, verified_role_id: PLAIN });
    assert.doesNotMatch(await said('POST /manage/:guildId/security/joingate', HELPER, { enabled: '1' }), REFUSED);
});

test('letting other people have a role with staff permissions gives it anew', async () => {
    const autoroles = (body) => said('POST /manage/:guildId/update-autoroles', MOD, { is_enabled: '1', roles_to_assign: KICKS, ...body });
    assert.match(await autoroles({}), /Kick Members/, 'without the role one had to have');
    assert.match(await autoroles({ require_roles: [PLAIN, OTHER] }), /Kick Members/);
    assert.doesNotMatch(await autoroles({ require_roles: PLAIN, delay_minutes: 10 }), REFUSED);
    const rule = (body) => said('PATCH /api/guilds/:guildId/auto-track/configs/:autoId', MOD, body, '9');
    assert.match(await rule({ role_id: '' }), /Kick Members/, 'for anybody who streams');
    assert.match(await rule({ min_level: 1 }), /Kick Members/);
    for (const more of [{ track_youtube: 1 }, { track_kick: '1' }]) assert.match(await rule(more), /Kick Members/, JSON.stringify(more));
    assert.doesNotMatch(await rule({ min_level: 6, delete_on_end: 1, track_youtube: 0 }), REFUSED);
    assert.match(await said('POST /api/guilds/:guildId/auto-track/configs', MOD, { announcement_channel_id: OURS, live_role_id: KICKS, min_level: 5, track_kick: 1 }), /Kick Members/);
    const toggle = (by) => said('PATCH /api/guilds/:guildId/auto-track/configs/:autoId/toggle', by, {}, '9');
    assert.doesNotMatch(await toggle(HELPER), REFUSED, 'off');
    tables = { ...SET, guild_streamer_auto_track: [{ ...SET.guild_streamer_auto_track(['9'], '')[0], enabled: 0 }] };
    assert.match(await toggle(MOD), /Kick Members/, 'on');
    assert.doesNotMatch(await toggle(STAFF), REFUSED);
});

test('a panel that is moved, posted or shown in onboarding: other people can take its roles, so all of them are asked about', async () => {
    const elsewhere = '400000000000000009';
    const ways = {
        'moved to another channel': (by, panel) => said('PUT /api/guilds/:guildId/reaction-roles/panels/:panelId', by, { channel_id: elsewhere }, panel),
        'moved with its roles in the request': (by, panel) => said('PUT /api/guilds/:guildId/reaction-roles/panels/:panelId', by, { channel_id: elsewhere, mappings: panel === '3' ? [{ role_id: KICKS }] : [{ role_id: PLAIN }] }, panel),
        'on another message': (by, panel) => said('PATCH /api/guilds/:guildId/reaction-roles/:panelId', by, { message_id: '900000000000000009' }, panel),
        'shown in onboarding': (by, panel) => said('POST /api/guilds/:guildId/reaction-roles/panels/:panelId/onboarding', by, { on: true }, panel),
        posted: (by, panel) => said('POST /api/guilds/:guildId/reaction-roles/:panelId/post', by, {}, panel),
        'posted again': (by, panel) => said('POST /manage/:guildId/repost-rr-panel', by, { panelId: panel }),
    };
    for (const [what, go] of Object.entries(ways)) {
        site.w.ours.length = 0;
        assert.match(await go(MOD, '3'), /do not have yourself \(Kick Members\)/, what);
        assert.deepEqual([wrote(), site.w.ours], [[], []], `${what}: no row and no message is touched`);
        assert.doesNotMatch(await go(STAFF, '3'), REFUSED, `${what}: the owner`);
        assert.doesNotMatch(await go(HELPER, '7'), REFUSED, `${what}: a panel with ordinary roles`);
    }
    const onboarding = 'POST /api/guilds/:guildId/reaction-roles/panels/:panelId/onboarding';
    assert.doesNotMatch(await said(onboarding, HELPER, { on: false }, '3'), REFUSED, 'taking it out of onboarding');
    assert.doesNotMatch(await said('PUT /api/guilds/:guildId/reaction-roles/panels/:panelId', HELPER, { channel_id: OURS, panel_name: 'New name' }, '3'), REFUSED, 'the channel it is in');
});

test('saving a panel\'s roles keeps the level a role needs', async () => {
    for (const [key, body] of [
        ['PUT /api/guilds/:guildId/reaction-roles/panels/:panelId', { mappings: [{ role_id: KICKS, label: 'a' }, { role_id: OTHER, label: 'b' }] }],
        ['PATCH /api/guilds/:guildId/reaction-roles/:panelId', { roles: [{ role_id: KICKS, emoji_id: 'x' }, { role_id: OTHER, emoji_id: 'y' }] }],
    ]) {
        values = [];
        await said(key, STAFF, body, '3');
        const rows = values.filter(([q]) => /INTO reaction_role_mappings .*min_level/.test(q)).flatMap(([, args]) => (Array.isArray(args[0]) ? args[0] : [args]));
        assert.deepEqual(rows.map((r) => [r[1], r.at(-1)]), [[KICKS, 20], [OTHER, null]], key);
    }
});

test('posting the verification message lets everybody who sees it have the role', async () => {
    const post = (by) => said('POST /api/guilds/:guildId/verification/panel', by, { channelId: OURS });
    assert.match(await post(MOD), /Kick Members/);
    assert.doesNotMatch(await post(STAFF), REFUSED);
    tables = { ...SET, verify_config: [{ ...SET.verify_config[0], enabled: 0 }] };
    assert.match(await post(MOD), /Kick Members/, 'also while verification is off');
    tables = { ...SET, verify_config: [{ ...SET.verify_config[0], verified_role_id: PLAIN }] };
    assert.doesNotMatch(await post(HELPER), REFUSED);
});

test('the older single role for new members: its own setting, and back when the newer ones are switched off', async () => {
    assert.match(await said('PATCH /api/guilds/:guildId/welcome', HELPER, { auto_role_id: KICKS }), REFUSED, 'set among the auto roles, not here');
    tables = { ...SET, welcome_settings: [{ auto_role_id: KICKS }] };
    assert.doesNotMatch(await said('PATCH /api/guilds/:guildId/welcome', HELPER, { auto_role_id: KICKS }), REFUSED);
    const switchOff = () => said('POST /manage/:guildId/update-autoroles', MOD, { roles_to_assign: KICKS, require_roles: PLAIN });
    assert.match(await switchOff(), /Kick Members/, 'the older role would count again');
    tables = { ...tables, autoroles_config: [] };
    assert.doesNotMatch(await said('POST /manage/:guildId/update-autoroles', MOD, {}), REFUSED, 'it counted before');
    tables = SET;
    assert.doesNotMatch(await switchOff(), REFUSED, 'there is none');
});

// Features that are off, with "Kicks" stored from an earlier time.
const managed = (settings) => ({ guild_feature_config: [{ config: JSON.stringify({ enabled: 0, ...settings }) }] });
const OFF_WITH_A_ROLE = {
    birthdays: { birthday_config: [{ birthday_role_id: KICKS, enabled: 0 }] },
    verification: { verify_config: [{ ...SET.verify_config[0], enabled: 0 }] },
    leveling: { level_config: [{ guild_id: HERE, enabled: 0 }], level_role_rewards: [{ role_id: PLAIN }, { role_id: KICKS }] },
    economy: { economy_config: [{ guild_id: HERE, enabled: 0 }], shop_items: [{ role_id: KICKS }] },
    loyalty: { ...managed(), loyalty_rewards: [{ role_id: KICKS }] },
    community_goals: { ...managed(), community_goals: [{ reward_json: JSON.stringify({ coins: 5, xp: 0, role_id: KICKS }) }] },
    word_games: managed({ leaderboard_role_id: KICKS }),
};
const { invalidateGuild } = await import('../core/feature-config.js');
const { receiveForTest } = await import('../core/cache-bus.js');
/** What the modules remember for a minute, as when another process changed it. */
const forget = () => { invalidateGuild(HERE); for (const f of ['loyalty', 'communitygoals']) receiveForTest(JSON.stringify({ o: 'x', n: 'core/feature-config.js#invalidate', a: [f, HERE] })); };

test('a feature\'s own page asks the same when its save switches it on, and only then', async () => {
    const pages = {
        leveling: [['POST /manage/:guildId/update-leveling', (on) => ({ leveling_enabled: on ? 'on' : undefined })], ['POST /api/guilds/:guildId/initialize/quick/leveling', () => ({}), 'only on']],
        economy: [['POST /manage/:guildId/economy/config', (on) => ({ enabled: on ? 'on' : undefined, currency_name: 'coins' })]],
        loyalty: [['PUT /api/guilds/:guildId/feature-config/loyalty', (on) => ({ enabled: on })]],
        community_goals: [['PUT /api/guilds/:guildId/feature-config/communitygoals', (on) => ({ enabled: on })]],
        word_games: [['PUT /api/guilds/:guildId/feature-config/wordgames', (on) => ({ enabled: on })]],
    };
    const on = (rows) => JSON.parse(JSON.stringify(rows).replace(/("enabled(?:\\\\)?\\?"):0/g, '$1:1'));
    for (const [feature, routes] of Object.entries(pages)) {
        for (const [key, body, onlyOn] of routes) {
            tables = { ...SET, ...OFF_WITH_A_ROLE[feature] };
            forget();
            assert.match(await said(key, MOD, body(true)), /do not have yourself \(Kick Members\)/, `${key}: switched on`);
            assert.equal(site.statements.some((q) => /INTO (level_config|economy_config|guild_feature_config)/.test(q)), false, `${key}: nothing is saved`);
            if (!onlyOn) assert.doesNotMatch(await said(key, MOD, body(false)), REFUSED, `${key}: it stays off`);
            forget();
            assert.doesNotMatch(await said(key, STAFF, body(true)), REFUSED, `${key}: the owner`);
            tables = { ...SET, ...on(OFF_WITH_A_ROLE[feature]) };
            forget();
            assert.doesNotMatch(await said(key, HELPER, body(true)), REFUSED, `${key}: it was on already`);
        }
    }
    // Settings that cannot be read are not "on already": nothing is saved.
    tables = { ...SET, ...OFF_WITH_A_ROLE.loyalty, guild_feature_config: () => { throw new Error('read failed'); } };
    forget();
    assert.match(await said(pages.loyalty[0][0], HELPER, { enabled: true }), /^500 .*Failed to save settings/);
    assert.equal(site.statements.some((q) => /INTO guild_feature_config/.test(q)), false);
});

test('switching a feature on in the catalogue gives the roles it has stored, so it asks as its own page does', async () => {
    const flip = (feature, by, enabled = true) => said(`POST /api/guilds/:guildId/feature-catalog/${feature}`, by, { enabled });
    const stored = OFF_WITH_A_ROLE;
    for (const [feature, rows] of Object.entries(stored)) {
        tables = { ...SET, ...rows };
        forget();
        assert.match(await flip(feature, MOD), /do not have yourself \(Kick Members\)/, feature);
        assert.deepEqual(wrote(), [], `${feature}: it stays off`);
        assert.doesNotMatch(await flip(feature, STAFF), REFUSED, `${feature}: the owner`);
        assert.doesNotMatch(await flip(feature, MOD, false), REFUSED, `${feature}: off`);
    }
    tables = { ...SET, birthday_config: [{ birthday_role_id: PLAIN, enabled: 0 }] };
    assert.doesNotMatch(await flip('birthdays', HELPER), REFUSED, 'an ordinary role');
    assert.doesNotMatch(await flip('suggestions', HELPER), REFUSED, 'a feature that gives no role');
});

test('a pasted list of roles: the lines somebody may not add are named, the others go on the panel', async () => {
    const paste = async (by, dryRun) => {
        site.statements.length = 0;
        const r = JSON.parse((await site.ask('POST', `/api/guilds/${HERE}/reaction-roles/panels/1/mappings/bulk`, { user: person(by), body: { text: 'Regular\nBans', dryRun } })).text);
        return [r, site.statements.filter((q) => /^INSERT INTO reaction_role_mappings/.test(q)).length];
    };
    const [seen] = await paste(MOD, true);
    assert.deepEqual([seen.add.map((e) => e.role_name), seen.errors.map((e) => e.text)], [['Regular'], ['Bans']]);
    assert.match(seen.errors[0].error, /Ban Members/);
    const [no, none] = await paste(HELPER, false);
    assert.match(no.errors[0].error, /Manage Roles/);
    assert.equal(none, 0);
    const [done, one] = await paste(MOD, false);
    assert.deepEqual([done.added, one], [1, 1]);
});

test('a server the bot does not know is never a yes', async () => {
    const req = { params: { guildId: HERE }, user: { id: STAFF }, guildObject: null };
    assert.match(await refuseGiven(req, 'mute role', { mute: PLAIN }), /could not look at this server just now, so nothing was saved/);
    assert.equal(await refuseGiven(req, 'mute role', { mute: KICKS }), null, 'nothing new');
    assert.match(await refuseGiven(req, 'birthday role', {}, { anew: true }), /could not look at this server just now/, 'whether the stored role has staff permissions is not known either');
});

test('the role ids in a setting are found in whatever it is kept in', async () => {
    assert.deepEqual(roleIdsIn([PLAIN, [BANS], null, '']), [PLAIN, BANS]);
    assert.deepEqual(roleIdsIn(JSON.stringify([PLAIN])), [PLAIN]);
    assert.deepEqual([undefined, null, '', 'everyone', 0, []].flatMap(roleIdsIn), []);
    assert.match(await refuseNewRewards(guild, STAFF, { any: '599999999999999999' }), /no longer exists/);
});

test('"Revert" in the change history puts no role back that somebody could not choose', async () => {
    const r = await saveFeatureConfig(HERE, 'wordgames', { leaderboard_role_id: BANS }, { user: person(MOD), raw: true, revertOf: 1 });
    assert.deepEqual([r.status, /Ban Members/.test(r.json.error)], [400, true]);
});

test('the page is told what to say next to such a list, for the person who looks', async () => {
    const ask = async (by) => JSON.parse((await site.ask('GET', `/api/guilds/${HERE}/given-roles`, { user: person(by) })).text);
    assert.match((await ask(HELPER)).mine, /You need the Manage Roles permission/);
    const mod = await ask(MOD);
    assert.equal(mod.mine, null);
    assert.deepEqual(Object.keys(mod.roles).sort(), [BANS, BOSS, KICKS], 'nothing about ordinary roles');
    assert.match(mod.roles[BANS].no, /do not have yourself \(Ban Members\)/);
    assert.equal(mod.roles[BANS].power, 'Check this: "Bans" comes with Ban Members. Everybody who gets the role can do that.');
    const owner = await ask(STAFF);
    assert.deepEqual([owner.roles[BOSS].no, owner.roles[BANS].never], [null, null]);
    assert.match(owner.roles[BOSS].never, /does not give out a role like that/);
    // What every member may do anyway is no warning.
    guild.roles.everyone.permissions = flags(P.MentionEveryone);
    guild.roles.cache.set(OTHER, { ...guild.roles.cache.get(OTHER), permissions: flags(P.MentionEveryone) });
    assert.equal((await ask(STAFF)).roles[OTHER], undefined);
});

test('restoring a backup takes Administrator, as /admin backup restore does: it gives roles back to the members who had them', async () => {
    for (const path of ['restore-backup', 'restore-backup/resume']) {
        const ask = async (by) => JSON.parse((await site.ask('POST', `/manage/${HERE}/${path}`, { user: person(by), body: { backupId: '1', planHash: 'x' }, headers: { 'x-requested-with': 'XMLHttpRequest' } })).text).error;
        for (const by of [HELPER, MOD]) assert.match(await ask(by), /Only the server owner, or somebody with the Administrator permission, can restore a backup/, path);
        assert.match(await ask(STAFF), /was not found|no unfinished restore/, path);
    }
});

test('a route that saves a role the bot gives asks who may choose it, before it writes anything', () => {
    // Everything that keeps such a role: columns, tables with a role_id, and the functions that write them.
    const GIVES = /\b(live_role_id|presence_live_role_id|auto_role_id|roles_to_assign|bot_roles|verified_role_id|unverified_role_id|muted_role_id|quarantine_role_id|spammer_role_id|vip_role_id|mod_role_id|birthday_role_id|temp_role_id|access_role_ids|boost_role_id|flagRoleId|saveRoleSync|saveVerifyConfig)\b|INTO (reaction_role_mappings|level_role_rewards|shop_items|loyalty_rewards|kofi_tiers|statrole_configs)\b/;
    const ASKS = /refuseGiven\(|refuseReward\(|refuseNewRewards\(|refuseAutoTrack\(|roleProblem\(/;
    const WRITES = /(?:execute|query)\(\s*[`'"]\s*(?:INSERT|UPDATE|DELETE|REPLACE)/;
    // (A route that hands the whole form to a function of its own is not seen here: booster thanks, stat roles, the verification wizard and
    // guest trials ask in core/.)
    const files = ['dashboard/server.js', ...fs.readdirSync('dashboard/routes', { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => `dashboard/routes/${f.replaceAll('\\', '/')}`)];
    const open = [], late = [];
    for (const file of files) {
        const blocks = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n').split(/\n(?=[ \t]*(?:app|router)\.(?:get|post|put|patch|delete|use)\()/).slice(1);
        for (const all of blocks) {
            const end = all.indexOf(`\n${/^[ \t]*/.exec(all)[0]}}`);   // the route itself, not what stands between it and the next one
            const block = (end > 0 ? all.slice(0, end) : all).replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, '');
            const head = block.trim();
            if (!/^(app|router)\.(post|put|patch)\(/.test(head) || !GIVES.test(block.replace(/SELECT[^;]*?FROM/g, ''))) continue;
            const name = `${file}: ${head.split('\n')[0]}`;
            if (!ASKS.test(block)) open.push(name);
            else if (WRITES.test(block) && block.search(WRITES) < block.search(ASKS)) late.push(name);
        }
    }
    assert.deepEqual(open, [], 'ask with the values you are about to write: refuseGiven in dashboard/services/given-roles.js');
    assert.deepEqual(late, [], 'ask before the first thing is written');
});
