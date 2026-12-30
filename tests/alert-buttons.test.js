// The buttons under a self-bot alert and a raid alert: only what the person who presses could do in Discord too, nobody the server has
// marked, and one decision per alert, also when two moderators press in the same moment.
import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import { miniSql } from './fixtures/mini-mysql.js';

const G = '100000000000000001', ELSEWHERE = '100000000000000002', OWNER = '300000000000000001', SHIELD = '500000000000000001', MANAGER = '500000000000000002';
const TARGET = '300000000000000010', MOD = '300000000000000020', MOD2 = '300000000000000021';
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
let db;
beforeEach(() => {
    db = miniSql({
        selfbot_detections: { rows: [{ id: 7, guild_id: G, user_id: TARGET, action_taken: 'alert' }] },
        raid_incidents: { defaults: { affected_users: '[]', action_taken: 'ban', resolved_at: null, resolved_by: null, notes: null }, rows: [{ id: 12, guild_id: G }, { id: 13, guild_id: ELSEWHERE }] },
        moderation_config: { rows: [{ guild_id: G, protected_role_ids: JSON.stringify([SHIELD]) }] },
        protection_allowlist: { rows: [{ guild_id: G, kind: 'manager', target_id: MANAGER, via_role_id: null }] },
        guilds: { rows: [{ guild_id: G, protection_paused: 0 }] },
    });
    Object.assign(pool, { execute: db.execute, query: db.execute, getConnection: db.getConnection });
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { default: SelfbotDetectionManager } = await import('../core/selfbot-detection-manager.js');
const { default: RaidDetectionManager } = await import('../core/raid-detection-manager.js');

/** people: { id: { position, roles, can } }; everybody else has left. */
function server(people = {}) {
    const did = [], banned = new Map(), members = new Collection();
    const guild = {
        id: G, name: 'Test', ownerId: OWNER, client: { user: { id: '9' } }, roles: { cache: new Collection() }, channels: { cache: new Collection(), fetch: async () => null },
        bans: {
            create: async (who) => { const id = String(who.id ?? who); await null; did.push(`ban ${id}`); members.delete(id); },
            fetch: async (id) => { if (!banned.has(id)) throw new Error('Unknown Ban'); return { reason: banned.get(id) }; },
        },
        members: {
            cache: members, me: { id: '9', permissions: new PermissionsBitField([P.BanMembers, P.KickMembers, P.ModerateMembers]), roles: { highest: { position: 50, name: 'Bot' } } },
            fetch: async (id) => { if (!members.has(id)) throw new Error('Unknown Member'); return members.get(id); },
            unban: async (id) => { banned.delete(id); did.push(`unban ${id}`); },
        },
    };
    for (const [id, { position = 1, roles = [], can = [], ...more }] of Object.entries(people)) {
        const permissions = new PermissionsBitField(can);
        members.set(id, {
            id, guild, user: { id, tag: `u${id.slice(-2)}`, bot: false }, permissions, kickable: true, bannable: true, communicationDisabledUntil: null,
            roles: { cache: new Collection(roles.map((r) => [r, { id: r, name: 'Marked' }])), highest: { position, name: 'x' } },
            kick: async () => { await null; did.push(`kick ${id}`); members.delete(id); }, ban: async () => guild.bans.create(id), timeout: async () => { did.push(`untimeout ${id}`); }, ...more,
        });
    }
    return { guild, did, banned };
}

/** What `by` reads when they press `customId`, and what became of the card. */
async function press(manager, guild, customId, by) {
    const said = [], card = [];
    const member = guild.members.cache.get(by);
    await manager.handleButtonInteraction({
        customId, guild, guildId: G, user: { id: by, tag: 'mod' }, member, memberPermissions: member.permissions,
        deferReply: async () => {}, reply: async (m) => said.push(m.content), editReply: async (m) => said.push(m.content ?? m),
        message: { embeds: [{ title: 'Alert', fields: [] }], edit: async (m) => card.push(m.components.length) },
    });
    return { said: said.join(' '), closed: card.length > 0 };
}
const selfbot = (guild) => { const m = new SelfbotDetectionManager(guild.client); m.intervals.forEach(clearInterval); return m; };
const raid = (guild) => { const m = new RaidDetectionManager(guild.client); clearInterval(m.cleanupInterval); return m; };
const mod = (can, position = 20) => ({ position, can });

test('self-bot alert: Kick and Ban need the same right as in Discord, and only that one', async () => {
    const { guild, did } = server({ [TARGET]: {}, [MOD]: mod([P.ModerateMembers]), [MOD2]: mod([P.BanMembers]) });
    assert.match((await press(selfbot(guild), guild, `selfbot_kick_${TARGET}_7`, MOD)).said, /need the Kick Members permission/);
    assert.match((await press(selfbot(guild), guild, `selfbot_ban_${TARGET}_7`, MOD)).said, /need the Ban Members permission/);
    assert.deepEqual(did, []);
    const out = await press(selfbot(guild), guild, `selfbot_ban_${TARGET}_7`, MOD2);
    assert.deepEqual([did, out.closed], [[`ban ${TARGET}`], true]);
    assert.equal(db.rows('selfbot_detections')[0].action_taken, 'alert, then banned by staff');
});

test('self-bot alert: nobody of the same rank, no owner, nobody the server has marked, and the card stays open', async () => {
    const all = [P.KickMembers, P.BanMembers, P.ModerateMembers];
    for (const [who, why] of [[{ position: 20 }, /same rank/], [{ roles: [SHIELD] }, /protected role "Marked"/], [{ roles: [MANAGER] }, /bot-manager role/], [{ position: 60 }, /same rank/]]) {
        const { guild, did } = server({ [TARGET]: who, [MOD]: mod(all), [MOD2]: mod([P.Administrator]) });
        for (const by of [MOD, MOD2]) {
            const out = await press(selfbot(guild), guild, `selfbot_ban_${TARGET}_7`, by);
            assert.match(out.said, why);
            assert.deepEqual([did, out.closed, db.rows('selfbot_detections')[0].action_taken], [[], false, 'alert']);
        }
    }
    const { guild, did } = server({ [OWNER]: {}, [MOD]: mod(all) });
    assert.match((await press(selfbot(guild), guild, `selfbot_kick_${OWNER}_7`, MOD)).said, /own this server/);
    assert.deepEqual(did, []);
});

test('self-bot alert: somebody who has left can still be banned, by those who may ban', async () => {
    const { guild, did } = server({ [MOD]: mod([P.ModerateMembers]), [MOD2]: mod([P.BanMembers]) });
    assert.match((await press(selfbot(guild), guild, `selfbot_ban_${TARGET}_7`, MOD)).said, /Ban Members/);
    await press(selfbot(guild), guild, `selfbot_ban_${TARGET}_7`, MOD2);
    assert.deepEqual(did, [`ban ${TARGET}`]);
});

test('self-bot alert: two presses at once count once; an alert of another member or server decides nothing', async () => {
    const { guild, did } = server({ [TARGET]: {}, [MOD]: mod([P.BanMembers, P.ModerateMembers]), [MOD2]: mod([P.BanMembers]) });
    const manager = selfbot(guild);
    const both = await Promise.all([press(manager, guild, `selfbot_ban_${TARGET}_7`, MOD), press(manager, guild, `selfbot_ban_${TARGET}_7`, MOD2)]);
    assert.equal(both.filter((b) => /Already done/.test(b.said)).length, 1);
    assert.deepEqual(did, [`ban ${TARGET}`]);
    assert.match((await press(manager, guild, `selfbot_false_${TARGET}_7`, MOD)).said, /Already done/);
    assert.match((await press(manager, guild, `selfbot_false_${MOD2}_7`, MOD)).said, /no longer valid/);
});

test('self-bot alert: when Discord refuses, the alert can be used again', async () => {
    const { guild } = server({ [TARGET]: { kick: async () => { throw new Error('Missing Permissions'); } }, [MOD]: mod([P.KickMembers]) });
    const out = await press(selfbot(guild), guild, `selfbot_kick_${TARGET}_7`, MOD);
    assert.match(out.said, /Discord refused/);
    assert.deepEqual([out.closed, db.rows('selfbot_detections')[0].action_taken], [false, 'alert']);
});

const raiders = (...ids) => db.execute('UPDATE raid_incidents SET affected_users = ? WHERE id = 12', [JSON.stringify(ids)]);
const incident = (id = 12) => db.rows('raid_incidents').find((r) => r.id === id);

test('raid alert: whoever may not be touched is left out one by one, and the answer says how many and why', async () => {
    const [a, b, c, d, gone] = ['31', '32', '33', '34', '35'].map((n) => `3000000000000000${n}`);
    await raiders(a, b, c, d, gone, OWNER);
    const { guild, did } = server({ [a]: {}, [b]: { position: 20 }, [c]: { roles: [SHIELD] }, [d]: { roles: [MANAGER] }, [OWNER]: {}, [MOD]: mod([P.ModerateMembers]), [MOD2]: mod([P.KickMembers]) });
    assert.match((await press(raid(guild), guild, 'raid_kick_all_12', MOD)).said, /Kick Members/);
    const out = await press(raid(guild), guild, 'raid_kick_all_12', MOD2);
    assert.deepEqual(did, [`kick ${a}`]);
    assert.equal(out.said, 'Kicked 1 of 6. Left out: 1 with your rank or a higher one, 3 protected here, 1 not in the server any more.');
    assert.deepEqual([out.closed, incident().resolved_by, incident().action_taken], [true, MOD2, 'Escalated to kick: 1 users']);
});

test('raid alert: when the bot itself may not kick, that is what is said, and the alert stays open', async () => {
    await raiders(TARGET);
    const { guild, did } = server({ [TARGET]: {}, [MOD]: mod([P.KickMembers]) });
    guild.members.me.permissions = new PermissionsBitField([P.BanMembers]);
    const out = await press(raid(guild), guild, 'raid_kick_all_12', MOD);
    assert.match(out.said, /I am missing the \*\*Kick Members\*\* permission/);
    assert.deepEqual([did, out.closed, incident().resolved_at], [[], false, null]);
});

test('raid alert: two presses at once count once, and the second reads who was first', async () => {
    await raiders(TARGET);
    const { guild, did } = server({ [TARGET]: {}, [MOD]: mod([P.BanMembers]), [MOD2]: mod([P.BanMembers, P.ModerateMembers]) });
    const manager = raid(guild);
    const both = await Promise.all([press(manager, guild, 'raid_ban_all_12', MOD), press(manager, guild, 'raid_ban_all_12', MOD2)]);
    assert.deepEqual(did, [`ban ${TARGET}`]);
    assert.equal(both.filter((x) => new RegExp(`Already done: <@${incident().resolved_by}>`).test(x.said)).length, 1);
    assert.match((await press(manager, guild, 'raid_resolve_12', MOD2)).said, /Already done/);
});

test('raid alert: nobody removed means the alert stays open; a raid of another server is never touched', async () => {
    await raiders(TARGET);
    const { guild } = server({ [TARGET]: { position: 30 }, [MOD]: mod([P.BanMembers, P.ModerateMembers]) });
    const out = await press(raid(guild), guild, 'raid_ban_all_12', MOD);
    assert.match(out.said, /^Nobody was banned\. Left out: 1 with your rank/);
    assert.deepEqual([out.closed, incident().resolved_at], [false, null]);
    const manager = raid(guild);
    manager.activeRaids.set(G, { incidentId: 12, affectedUsers: [TARGET] });
    for (const what of ['resolve', 'ban_all', 'false_positive']) assert.match((await press(manager, guild, `raid_${what}_13`, MOD)).said, /no longer valid/);
    assert.equal(incident(13).resolved_at, null);
});

test('False positive: a ban is lifted only for somebody who may lift one, and the alert waits for them', async () => {
    const reason = 'Raid Detection: Suspicious join pattern';
    await raiders(TARGET);
    const { guild, did, banned } = server({ [MOD]: mod([P.ModerateMembers]), [MOD2]: mod([P.ModerateMembers, P.BanMembers]) });
    banned.set(TARGET, reason);
    const first = await press(raid(guild), guild, 'raid_false_positive_12', MOD);
    assert.match(first.said, /1 ban stays: lifting a ban needs the Ban Members permission/);
    assert.deepEqual([did, first.closed, incident().resolved_at], [[], false, null]);
    const second = await press(raid(guild), guild, 'raid_false_positive_12', MOD2);
    assert.deepEqual([did, second.closed], [[`unban ${TARGET}`], true]);
    assert.equal(incident().action_taken, 'False Positive');
});
