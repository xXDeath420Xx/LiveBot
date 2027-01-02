// Quarantine, mute and flag roles keep somebody out or mark them. One with staff permissions would let them in everywhere, so the bot does
// not give it (core/reward-roles.js keptOutProblem), also when the role got such a permission after it was chosen: quarantine becomes a
// timeout, a mute stays the timeout it is, and whoever did it, the mod log and the overview say why.
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
const G = '100000000000000001', OWNER = '100000000000000010', MOD = '100000000000000020', THEM = '100000000000000030', LOG = '100000000000000400';
const [KEEP, PLAIN] = ['100000000000000200', '100000000000000300'];
const DAY = 86_400_000;
const perms = (...flags) => new PermissionsBitField(flags);
let db, wrote;
const run = async (sql, args = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^(INSERT|UPDATE|DELETE)/i.test(q)) { wrote.push(q); return [{ affectedRows: 1, insertId: 1 }, []]; }
    const table = / FROM `?(\w+)/.exec(q)?.[1];
    return [typeof db[table] === 'function' ? db[table](args) : db[table] ?? [], []];
};
pool.execute = pool.query = run;
pool.getConnection = async () => ({ execute: run, query: async () => [[{ last: 1 }], []], beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} });
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { keptOutProblem, refuseReward } = await import('../core/reward-roles.js');
const { shutOut, releaseFromQuarantine } = await import('../core/quarantine.js');
const { actOnMember } = await import('../core/raid-lockdown.js');
const { applyMuteRole } = await import('../core/mute-role.js');
const { collectNeeds } = await import('../core/perm-drift.js');
const { ensureFlagRole } = await import('../core/avatar-protection.js');
const joinGate = await import('../core/join-gate.js');
const { handleSetupButton, handleSetupChannelSelect, handleSetupRoleSelect } = await import('../interactions/setup-wizard-handler.js');
const { default: systems } = await import('../commands/admin/systems.js');
const { default: mod } = await import('../commands/admin/admin-mod-handler.js').then((m) => ({ default: m }));

const ADMIN_LINE = 'The quarantine role has Administrator, so I did not give it. Choose another one on the Quarantine page.';

/** A server whose role for keeping people out has these permissions. `did`: what was done to THEM; `log`: the mod log. */
function server(...powers) {
    const did = [], log = [];
    const guild = { id: G, name: 'Test', ownerId: OWNER, client: { user: { id: '9', tag: 'bot' } } };
    const role = (id, name, position, flags) => ({ id, name, position, managed: false, editable: true, permissions: perms(...flags), guild, toString: () => `<@&${id}>` });
    guild.roles = { cache: new Collection([[KEEP, role(KEEP, 'Out', 5, powers)], [PLAIN, role(PLAIN, 'Regular', 4, [])]]), everyone: { id: G, permissions: perms(P.MentionEveryone) } };
    const person = (id, position, ...flags) => {
        const has = new Set(id === THEM ? [PLAIN] : []);
        return {
            id, guild, client: guild.client, displayName: 'x', permissions: perms(...flags), user: { id, tag: 'them', username: 'them', bot: false, send: async () => {} },
            bannable: true, kickable: true, moderatable: true, communicationDisabledUntilTimestamp: null,
            roles: {
                highest: { position, id: 'x', name: 'x' },
                cache: { has: (r) => has.has(r), keys: () => has.keys(), get size() { return has.size; }, filter: (f) => new Collection([...has].map((r) => [r, guild.roles.cache.get(r)]).filter(([, r]) => f(r))) },
                add: async (r) => { for (const one of [r].flat()) { did.push(`+ ${one.name}`); has.add(one.id); } },
                remove: async (r) => { did.push('- roles'); for (const one of r.keys?.() ?? [r.id ?? r]) has.delete(one); },
            },
            async timeout(ms) { did.push(ms === null ? 'timeout ends' : `timeout ${Math.round(ms / DAY)} days`); this.communicationDisabledUntilTimestamp = ms === null ? null : Date.now() + ms; },
            kick: async () => did.push('kick'),
        };
    };
    const me = person('9', 90, P.ManageRoles, P.ModerateMembers, P.KickMembers);
    const people = { [THEM]: person(THEM, 3), [MOD]: person(MOD, 20, P.ManageGuild, P.ManageRoles, P.ModerateMembers) };
    guild.members = { me, cache: new Collection(Object.entries(people)), fetch: async (who) => people[typeof who === 'object' ? who.user : who] ?? Promise.reject(Object.assign(new Error('Unknown Member'), { code: 10007 })) };
    const channel = { id: LOG, type: ChannelType.GuildText, isTextBased: () => true, permissionsFor: () => perms(P.Administrator), send: async (m) => { log.push(m.embeds?.map((e) => JSON.stringify(e)).join() ?? m.content); return { id: '1' }; } };
    guild.channels = { cache: new Collection([[LOG, channel]]), fetch: async () => channel };
    return { guild, did, log, me, them: people[THEM] };
}
beforeEach(() => {
    wrote = [];
    db = { quarantine_config: [{ is_enabled: 1, quarantine_role_id: KEEP }], moderation_config: [{ mod_log_channel_id: LOG, muted_role_id: KEEP }] };
});

test('the rule: any staff permission, but not what everybody in the server can do anyway', async () => {
    const role = (...powers) => server(...powers).guild.roles.cache.get(KEEP);
    assert.equal(keptOutProblem(role(), 'mute'), null);
    assert.equal(keptOutProblem(role(P.SendMessages, P.MentionEveryone), 'mute'), null, 'everybody may mention everyone here');
    assert.equal(keptOutProblem(role(P.Administrator), 'quarantine').line, ADMIN_LINE);
    assert.match(keptOutProblem(role(P.KickMembers, P.ManageMessages), 'mute').line, /^The mute role has Kick Members, Manage Messages, so I did not give it\. Choose another one on the Moderation page\.$/);
    assert.equal(keptOutProblem(undefined, 'mute'), null);
    const { guild } = server(P.KickMembers);
    assert.match(await refuseReward(guild, OWNER, KEEP, { keptOut: true }), /"Out" comes with Kick Members\. The bot does not give that to a member it keeps out/, 'not even the owner can choose it');
    assert.equal(await refuseReward(guild, OWNER, PLAIN, { keptOut: true }), null);
});

test('quarantine: a role that got staff permissions after it was chosen is not given any more', async () => {
    const { guild, them, did } = server();
    const role = guild.roles.cache.get(KEEP);
    assert.equal(await shutOut(them, role, 'x'), null);
    role.permissions = perms(P.BanMembers);
    assert.match((await shutOut(them, role, 'x')).line, /has Ban Members/);
    assert.deepEqual(did, ['+ Out', 'timeout 28 days']);
});

/** /admin mod quarantine as a moderator; what they read. */
async function quarantine(s) {
    const said = [];
    const asker = await s.guild.members.fetch(MOD);
    const options = { user: s.them.user, enable: true, reason: null };
    await mod.handleQuarantine({
        guild: s.guild, guildId: G, user: asker.user, member: asker, memberPermissions: asker.permissions, client: s.guild.client,
        options: { getUser: (n) => options[n], getBoolean: (n) => options[n], getString: (n) => options[n] ?? null },
        deferReply: async () => {}, editReply: async (r) => { said.push(r.content ?? r); },
    });
    return said.join(' ');
}

test('/admin mod quarantine says it, and changes nothing when a timeout is not possible either', async () => {
    const s = server(P.Administrator);
    const reply = await quarantine(s);
    assert.match(reply, /^them has been quarantined with a timeout of 28 days instead of the role\. 1 role\(s\) were saved/);
    assert.ok(reply.endsWith(ADMIN_LINE), reply);
    assert.deepEqual(s.did, ['- roles', 'timeout 28 days']);
    assert.ok(wrote.some((q) => /INTO quarantined_users/.test(q)), 'on the list, so that a release gives the roles back');

    const without = server(P.Administrator);
    without.me.permissions = perms(P.ManageRoles);
    wrote = [];
    assert.match(await quarantine(without), /did not give it.*needs the Timeout Members permission, which I do not have\. Nothing was changed\./);
    assert.deepEqual([without.did, wrote], [[], []]);

    const fine = server();
    assert.match(await quarantine(fine), /^them has been quarantined\. 1 role\(s\)/);
    assert.deepEqual(fine.did, ['- roles', '+ Out']);
});

test('a raid: everybody it was meant for gets the timeout, and the mod log is told once', async () => {
    const s = server(P.Administrator);
    for (let i = 0; i < 3; i++) {
        const out = await actOnMember(s.them, 'quarantine', { source: 'Raid lockdown', reason: 'raid' });
        assert.deepEqual([out.outcome, out.note], ['quarantined', ADMIN_LINE]);
    }
    assert.deepEqual(s.did, ['timeout 28 days', 'timeout 28 days', 'timeout 28 days']);
    const notes = s.log.filter((m) => /Quarantine role not given/.test(m));
    assert.equal(notes.length, 1);
    assert.match(notes[0], /has Administrator, so I did not give it\. Choose another one on the Quarantine page\. Members it was meant for get a timeout of 28 days instead/);
    const fine = server();
    assert.equal((await actOnMember(fine.them, 'quarantine', { source: 'Raid lockdown' })).outcome, 'quarantined');
    assert.deepEqual(fine.did, ['+ Out']);
});

test('the release ends the timeout that stood in for the role, and no other', async () => {
    const release = async (until, at = Date.now() - DAY) => {
        const s = server(P.Administrator);
        s.them.communicationDisabledUntilTimestamp = until;
        db.quarantined_users = [{ previous_roles: JSON.stringify([PLAIN]), quarantined_at: new Date(at) }];
        await releaseFromQuarantine(s.guild, THEM, { reason: 'x' });
        return s.did;
    };
    assert.deepEqual(await release(Date.now() - DAY + 28 * DAY), ['+ Regular', 'timeout ends']);
    assert.deepEqual(await release(Date.now() + 7 * DAY), ['+ Regular'], 'a mute a moderator gave them');
    assert.deepEqual(await release(null), ['+ Regular']);
});

test('a mute: the timeout stays, the role is not given, and whoever mutes reads why', async () => {
    const s = server(P.ManageMessages);
    assert.deepEqual(await applyMuteRole(s.them, KEEP, Date.now() + DAY), { ok: false, reason: 'powers' });
    assert.deepEqual(s.did, []);
    assert.match(s.log.find((m) => /Mute role not given/.test(m)), /The mute role has Manage Messages, so I did not give it\. Choose another one on the Moderation page\. Muted members still get the Discord timeout/);

    const said = [];
    const asker = await s.guild.members.fetch(MOD);
    const options = { user: s.them.user, duration: '1d', reason: 'spam' };
    await mod.handleMute({
        guild: s.guild, guildId: G, user: asker.user, member: asker, memberPermissions: asker.permissions, client: s.guild.client, channel: null,
        options: { getUser: (n) => options[n], getString: (n) => options[n] ?? null },
        deferReply: async () => {}, editReply: async (r) => { said.push(JSON.stringify(r)); },
    });
    assert.match(said.join(), /Successfully muted.*The mute role has Manage Messages, so I did not give it/);
});

test('flagged members: the role is not given, and the card says why', async () => {
    db.join_gate_config = [{ guild_id: G, avatar_enabled: 1, avatar_flag_role_id: KEEP }];
    joinGate.invalidate?.(G);
    await assert.rejects(ensureFlagRole(server(P.Administrator).guild), /The role for flagged avatars has Administrator, so I did not give it\. Choose another one on the Avatar protection page\./);
    assert.equal((await ensureFlagRole(server().guild)).id, KEEP);
});

test('"needs attention" names each of them before the role is needed', async () => {
    db.join_gate_config = [{ avatar_enabled: 1, avatar_flag_role_id: KEEP, name_filters_enabled: 1, name_flag_role_id: KEEP, spammer_enabled: 1, spammer_action: 'kick', spammer_role_id: KEEP }];
    const needs = async (guild) => (await collectNeeds(G, guild)).filter((n) => /:powers$/.test(n.key ?? ''));
    const found = await needs(server(P.Administrator).guild);
    assert.deepEqual(found.map((n) => [n.key, n.page]), [['setup:mute-role:powers', 'moderation'], ['setup:quarantine-role:powers', 'quarantine'], ['setup:avatars-role:powers', 'avatar-protection'], ['setup:names-role:powers', 'name-filters']]);
    assert.deepEqual([found[1].text, found[1].fix], ['The quarantine role has Administrator, so I did not give it.', 'Choose another one on the Quarantine page.']);
    assert.deepEqual(await needs(server().guild), []);
    db.quarantine_config = [{ is_enabled: 0, quarantine_role_id: KEEP }];
    assert.equal((await needs(server(P.Administrator).guild)).some((n) => n.page === 'quarantine'), false, 'quarantine is off');
});

test('/setup: the verified role is one this person could give, and never one with Administrator', async () => {
    const choose = async (by, role, ...powers) => {
        const s = server(...powers), said = [];
        wrote = [];
        const member = await s.guild.members.fetch(MOD);
        await handleSetupRoleSelect({
            inGuild: () => true, guild: s.guild, guildId: G, user: { id: by, tag: 'x' }, member, memberPermissions: perms(P.ManageGuild), customId: 'setup_role_verification', values: [role], client: s.guild.client,
            reply: async (m) => { said.push(m.content); }, update: async () => {}, followUp: async (m) => { said.push(m.content); }, editReply: async (m) => { said.push(m.content); },
            deferUpdate: async function () { this.deferred = true; },
        });
        return [said.join(), wrote.some((q) => /INTO verify_config/.test(q))];
    };
    assert.deepEqual((await choose(MOD, PLAIN))[1], true);
    const [ban, saved] = await choose(MOD, KEEP, P.BanMembers);
    assert.match(ban, /permissions you do not have yourself \(Ban Members\)/);
    assert.equal(saved, false);
    assert.match((await choose(OWNER, KEEP, P.Administrator))[0], /does not give out a role like that/);
    // Verification goes on with it, so an unverified role from before is given again as well.
    db.verify_config = [{ guild_id: G, verified_role_id: PLAIN, unverified_role_id: KEEP, enabled: 0 }];
    assert.match((await choose(MOD, PLAIN, P.BanMembers))[0], /"Out" comes with permissions you do not have yourself/);
    assert.equal((await choose(MOD, PLAIN))[1], true, 'when that one is an ordinary role');
});

test('/setup and /systems auto-track: switching something on gives the role it has stored', async () => {
    const press = async (handler, customId, by, ...powers) => {
        const s = server(...powers), said = [];
        wrote = [];
        await handler({
            inGuild: () => true, guild: s.guild, guildId: G, user: { id: by, tag: 'x' }, memberPermissions: perms(P.ManageGuild), customId, values: [LOG], client: s.guild.client,
            reply: async (m) => { said.push(m.content); }, update: async () => {}, followUp: async (m) => { said.push(m.content); }, editReply: async () => {},
            deferUpdate: async function () { this.deferred = true; },
        });
        return [said.join(), wrote.filter((q) => /INTO (birthday|level)_config/.test(q)).length];
    };
    db.birthday_config = [{ birthday_role_id: KEEP, enabled: 0 }];
    db.level_role_rewards = [{ role_id: KEEP }];
    for (const [handler, customId] of [[handleSetupChannelSelect, 'setup_chan_birthdays'], [handleSetupButton, 'setup_on_leveling']]) {
        const [said, saved] = await press(handler, customId, MOD, P.BanMembers);
        assert.match(said, /do not have yourself \(Ban Members\)/, customId);
        assert.equal(saved, 0, customId);
        assert.equal((await press(handler, customId, MOD))[1], 1, `${customId}: an ordinary role`);
    }

    // A preset switches several on: the one this person may not is named, the others go on.
    db.economy_config = [{ enabled: 0 }];
    db.shop_items = [{ role_id: KEEP }];
    (await import('../utils/configCache.js')).default.invalidateGuild(G);
    const s = server(P.BanMembers), shown = [];
    wrote = [];
    await handleSetupButton({
        inGuild: () => true, guild: s.guild, guildId: G, user: { id: MOD, tag: 'x' }, memberPermissions: perms(P.ManageGuild), customId: 'setup_apply_gaming', client: s.guild.client,
        deferUpdate: async () => {}, editReply: async (m) => { shown.push(JSON.stringify(m)); }, reply: async (m) => { shown.push(m.content); }, followUp: async (m) => { shown.push(m.content); },
    });
    assert.match(shown.join(), /Turned on \*\*\d.*Economy[^•]*comes with permissions you do not have yourself \(Ban Members\)/);
    assert.equal(wrote.some((q) => /INTO economy_config/.test(q)), false);

    const track = async (by, was, youtube = null) => {
        const s = server(P.BanMembers), said = [];
        wrote = [];
        db.guild_streamer_auto_track = [{ auto_id: 1, role_id: null, live_role_id: KEEP, enabled: 1, min_level: 0, track_youtube: 0, track_kick: 0, ...was }];
        await systems.autoTrackSetup({
            guild: s.guild, guildId: G, user: { id: by }, client: { guilds: { cache: new Map() } }, deferReply: async () => {}, editReply: async (m) => { said.push(m.content ?? 'saved'); },
            options: { getChannel: () => ({ id: LOG }), getRole: () => null, getBoolean: (n) => (n === 'youtube' ? youtube : null) },
        });
        return [said.join(), wrote.some((q) => /^UPDATE guild_streamer_auto_track/.test(q))];
    };
    for (const [was, youtube] of [[{ enabled: 0 }, null], [{}, true]]) {
        const [said, saved] = await track(MOD, was, youtube);
        assert.match(said, /do not have yourself \(Ban Members\)/);
        assert.equal(saved, false);
        assert.deepEqual(await track(OWNER, was, youtube), ['saved', true]);
    }
    assert.deepEqual(await track(MOD, {}), ['saved', true], 'only the channel is new');

    // The role named "Streamer" goes to everybody the rule finds as well.
    const { refuseAutoTrack } = await import('../core/given-roles.js');
    const g = server(P.MuteMembers, P.BanMembers).guild, by = (userId) => ({ guild: g, guildId: G, userId });
    g.roles.cache.get(KEEP).name = 'Streamer';
    assert.match(await refuseAutoTrack(by(MOD), null, { role_id: null, enabled: 1 }), /"Streamer" comes with permissions you do not have yourself/);
    assert.equal(await refuseAutoTrack(by(MOD), null, { role_id: null, enabled: 1, grant_streamer_role: 0 }), null, 'not given by this rule');
    const rule = { role_id: null, enabled: 1, grant_streamer_role: 1, live_role_id: null };
    assert.equal(await refuseAutoTrack(by(MOD), rule, { announcement_channel_id: '1' }), null);
    assert.match(await refuseAutoTrack(by(MOD), { ...rule, grant_streamer_role: 0 }, { grant_streamer_role: 1 }), /"Streamer" comes with/);
    assert.equal(await refuseAutoTrack(by(OWNER), null, { role_id: null, enabled: 1 }), null);
});
