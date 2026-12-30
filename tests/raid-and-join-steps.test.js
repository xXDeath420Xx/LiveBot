import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';
import configCache from '../utils/configCache.js';
import { attachForTest, receiveForTest } from '../core/cache-bus.js';

/*
 * A member removed as they join must not be greeted: raid detection and the shared ban list used to act and the join
 * steps carried on, so in a raid every raider got the welcome, the roles and the welcome DM. "False positive" on a raid
 * alert gives back what raid detection took, bans included. And a lockdown started on the website reaches the bot that
 * sees the joins at once: they are separate processes, and each remembered "no lockdown" for half a minute.
 */
const G = '100000000000000601';
let RAID = null;          // raid_detection_config row
let GLOBAL_BAN = null;    // global_ban_config row
let LOCKDOWNS = [];
let slowLookup = null;    // a promise the lockdown lookup waits for
let reads = [];
const writes = [];
const realExecute = pool.execute;
const realQuery = pool.query;
async function answer(sql, args = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT/i.test(q)) reads.push(q);
    if (/FROM raid_detection_config WHERE guild_id = \?/.test(q)) return [RAID ? [RAID] : []];
    if (/FROM global_ban_config WHERE guild_id = \?/.test(q)) return [GLOBAL_BAN ? [GLOBAL_BAN] : []];
    if (/FROM raid_lockdowns WHERE guild_id = \? AND status = 'active'/.test(q)) {
        const now = LOCKDOWNS.filter((l) => l.status === 'active');
        if (slowLookup) await slowLookup;
        return [now];
    }
    if (/FROM raid_lockdowns WHERE id = \?/.test(q)) return [LOCKDOWNS.filter((l) => l.id === args[0])];
    if (/^SELECT/i.test(q)) return [[]];
    if (/^INSERT INTO raid_lockdowns/.test(q)) {
        LOCKDOWNS.push({ id: 71, guild_id: G, status: 'active', action: args[1], trigger_kind: args[2], started_at: args[6], ends_at: args[7], pause_invites: 0, blocked_users: '[]' });
        return [{ insertId: 71, affectedRows: 1 }];
    }
    if (/^UPDATE raid_lockdowns SET status = 'ended'/.test(q)) { LOCKDOWNS.forEach((l) => { l.status = 'ended'; l.ended_at = new Date(); }); return [{ affectedRows: 1 }]; }
    writes.push({ q, args });
    return [{ affectedRows: 1, insertId: 5 }];
}
pool.execute = answer;
pool.query = answer;
const sentOnBus = [];
await attachForTest({ pub: { publish: async (channel, raw) => { sentOnBus.push(JSON.parse(raw)); }, quit: async () => {} }, sub: null });
after(async () => { pool.execute = realExecute; pool.query = realQuery; await pool.end().catch(() => {}); });

const { default: RaidDetectionManager, undoneText } = await import('../core/raid-detection-manager.js');
const { default: GlobalBanManager } = await import('../core/global-ban-manager.js');
const { getActive, startLockdown, endLockdown, extendLockdown } = await import('../core/raid-lockdown.js');
const { default: guildMemberAdd } = await import('../events/guildMemberAdd.js');

const fromAnotherProcess = (name) => receiveForTest(JSON.stringify({ o: 'the-website', n: name, a: [G] }));
const LOCKDOWN_CHANGED = 'core/raid-lockdown.js#activeLockdown';

beforeEach(() => {
    RAID = null; GLOBAL_BAN = null; LOCKDOWNS = []; slowLookup = null; reads = []; writes.length = 0; sentOnBus.length = 0;
    configCache.invalidate('raid_detection_config', G);
    configCache.invalidate('global_ban_config', G);
    fromAnotherProcess(LOCKDOWN_CHANGED);
});

let seq = 0;
function world() {
    const members = new Map();
    const banned = new Map();
    const me = { id: '2', permissions: { has: () => true }, roles: { highest: { position: 50, name: 'Bot' } } };
    const guild = {
        id: G, name: 'Test server', ownerId: '1', memberCount: 500,
        channels: { cache: new Collection(), fetch: async () => null }, roles: { cache: new Collection() },
        members: {
            me, cache: new Collection(),
            fetch: async (id) => { const m = members.get(id); if (!m) throw new Error('Unknown Member'); return m; },
            unban: async (id) => { if (!banned.delete(id)) throw new Error('Unknown Ban'); },
        },
        bans: { fetch: async (id) => { if (!banned.has(id)) throw new Error('Unknown Ban'); return { reason: banned.get(id) }; } },
    };
    const client = { isDefaultBot: false, botId: '9', user: { id: '2' }, guilds: { fetch: async () => guild } };
    guild.client = client;
    const join = (id = `1000000000000007${String(++seq).padStart(2, '0')}`) => {
        const user = { id, bot: false, tag: `u${id}`, username: `u${id}`, globalName: null, createdTimestamp: Date.now() - 3600_000, flags: { bitfield: 0 }, send: async () => {} };
        const member = {
            id, guild, user, client, displayName: user.username, joinedTimestamp: Date.now(), joinedAt: new Date(), pending: false,
            roles: { cache: new Collection(), highest: { position: 1, name: 'x' }, add: async () => {} }, permissions: { has: () => false },
            kickable: true, bannable: true, moderatable: true, communicationDisabledUntil: null,
            kick: async () => { members.delete(id); },
            ban: async ({ reason }) => { members.delete(id); banned.set(id, reason); },
            timeout: async (ms) => { member.communicationDisabledUntil = ms ? new Date(Date.now() + ms) : null; },
        };
        members.set(id, member);
        return member;
    };
    return { guild, client, join, members, banned };
}
function detector(client) {
    const raid = new RaidDetectionManager(client);
    clearInterval(raid.cleanupInterval);
    return raid;
}
const raidOn = (action) => ({ guild_id: G, enabled: 1, action, join_threshold: 3, join_timeframe_seconds: 60, new_account_ratio: 0.5, new_account_age_hours: 24, mute_duration_minutes: 60, purge_messages: 0 });
/** How far the join steps got: the welcome settings are read by the last of them. */
const greeted = () => reads.some((q) => /FROM welcome_settings WHERE guild_id/.test(q) && /^SELECT \*/.test(q));

test('raid detection says who it acted on, also the ones who joined before the raid was recognised', async () => {
    RAID = raidOn('kick');
    const w = world();
    const raid = detector(w.client);
    const [a, b, c, d] = [w.join(), w.join(), w.join(), w.join()];
    assert.equal(await raid.trackJoin(a), null);
    assert.equal(await raid.trackJoin(b), null);
    assert.equal(raid.wasActedOn(G, a.id), false);
    assert.equal(await raid.trackJoin(c), 'stop', 'the join that makes it a raid');
    assert.equal(await raid.trackJoin(d), 'stop', 'and every one after it');
    assert.equal(raid.wasActedOn(G, a.id), true);
    assert.equal(w.members.size, 0);
});

test('alert only: nobody is removed, so everybody carries on', async () => {
    RAID = raidOn('alert');
    const w = world();
    const raid = detector(w.client);
    for (let i = 0; i < 5; i++) assert.equal(await raid.trackJoin(w.join()), null);
    assert.equal(w.members.size, 5);
});

test('the join steps: a member of a raid gets no welcome', async () => {
    RAID = raidOn('kick');
    const w = world();
    w.client.raidDetectionManager = detector(w.client);
    await guildMemberAdd.execute(w.join());
    await guildMemberAdd.execute(w.join());
    assert.equal(greeted(), true, 'the first ones are ordinary joins');
    reads = [];
    await guildMemberAdd.execute(w.join());
    assert.equal(greeted(), false);
    // Joined first, still on the way through the steps when the raid was recognised.
    const early = w.join();
    w.client.raidDetectionManager.trackJoin = async () => { w.client.raidDetectionManager.noteActedOn(G, early.id); return null; };
    await guildMemberAdd.execute(early);
    assert.equal(greeted(), false);
});

test('the shared ban list: removed means no welcome, an alert does not', async () => {
    const w = world();
    const list = new GlobalBanManager(w.client);
    w.client.globalBanManager = list;
    list.confidenceOf = () => 100;
    const record = { entryId: 3, category: 'scam', severity: 'critical' };
    const member = w.join();
    list.banCache.set(member.id, record);
    GLOBAL_BAN = { guild_id: G, enabled: 1, check_on_join: 1, mode: 'alert', confidence_threshold: 50, action_critical: 'ban' };
    assert.equal(await list.checkMember(member), 'alerted');
    await guildMemberAdd.execute(member);
    assert.equal(greeted(), true);

    GLOBAL_BAN = { ...GLOBAL_BAN, mode: 'protect' };
    configCache.invalidate('global_ban_config', G);
    reads = [];
    await guildMemberAdd.execute(w.join(member.id));
    assert.equal(w.banned.has(member.id), true);
    assert.equal(greeted(), false);

    // The bot cannot ban them: they are still here, so they are treated like anybody else.
    const stuck = w.join();
    stuck.bannable = false;
    list.banCache.set(stuck.id, record);
    assert.equal(await list.checkMember(stuck), 'alerted');
});

test('"False positive" lifts the timeouts and the bans of that raid, and nobody else\'s', async () => {
    RAID = raidOn('ban');
    const w = world();
    const raid = detector(w.client);
    const people = [w.join(), w.join(), w.join()];
    for (const m of people) await raid.trackJoin(m);
    assert.equal(w.banned.size, 3);
    w.banned.set(people[0].id, 'Scammer (a moderator)');
    const muted = w.join();
    await muted.timeout(60_000);
    raid.activeRaids.get(G).affectedUsers.push(muted.id, '100000000000000799');
    let said = null;
    await raid.handleButtonInteraction({
        guild: w.guild, guildId: G, user: { id: '1', tag: 'mod' }, customId: 'raid_false_positive_5', member: { permissions: { has: () => true } },
        deferReply: async () => {}, editReply: async (t) => { said = t; }, message: { embeds: [{ title: 'RAID', fields: [] }], edit: async () => {} },
    });
    assert.deepEqual([...w.banned.values()], ['Scammer (a moderator)'], 'a moderator\'s own ban stays');
    assert.equal(muted.communicationDisabledUntil, null);
    assert.match(said, /1 timeout lifted, 2 members unbanned\. 1 member is not in the server any more and can join again/);
    assert.ok(writes.some((x) => /action_taken = 'False Positive'/.test(x.q) && /2 members unbanned/.test(x.args[0])));
    assert.equal(undoneText({}), 'There was nothing to undo.');
});

test('a lockdown started on the website: the bot that said "none" a second ago knows at once', async () => {
    assert.equal(await getActive(G), null);
    LOCKDOWNS = [{ id: 70, guild_id: G, status: 'active', action: 'kick', started_at: new Date(), ends_at: new Date(Date.now() + 3600_000) }];
    assert.equal(await getActive(G), null, 'remembered, as before');
    assert.equal(fromAnotherProcess(LOCKDOWN_CHANGED), 'applied');
    assert.equal((await getActive(G))?.id, 70);
    LOCKDOWNS = [];
    fromAnotherProcess(LOCKDOWN_CHANGED);
    assert.equal(await getActive(G), null, 'and nobody is removed after End');
});

test('a lookup already under way when the lockdown starts does not bring "none" back', async () => {
    let go;
    slowLookup = new Promise((r) => { go = r; });
    const asked = getActive(G);
    LOCKDOWNS = [{ id: 70, guild_id: G, status: 'active', action: 'kick', started_at: new Date(), ends_at: new Date(Date.now() + 3600_000) }];
    fromAnotherProcess(LOCKDOWN_CHANGED);
    go();
    slowLookup = null;
    await asked;
    assert.equal((await getActive(G))?.id, 70);
});

test('start, change and end are all told to the other processes', async () => {
    const flush = () => new Promise((r) => setImmediate(r));
    const told = () => sentOnBus.filter((m) => m.n === LOCKDOWN_CHANGED && m.a[0] === G).length;
    const { guild } = world();
    assert.equal((await startLockdown(guild, { action: 'kick', durationMs: 600_000 })).ok, true);
    await flush();
    assert.equal(told(), 1);
    assert.equal((await extendLockdown(guild, Date.now() + 1200_000)).ok, true);
    await flush();
    assert.equal(told(), 2);
    assert.equal((await endLockdown(guild)).ok, true);
    await flush();
    assert.equal(told(), 3);
});
