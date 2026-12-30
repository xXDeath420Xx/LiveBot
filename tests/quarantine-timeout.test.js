/* A quarantine where the role has staff permissions: a timeout stands in for it (core/quarantine.js), and it is a quarantine all the same. */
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

const joinGate = await import('../core/join-gate.js');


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

const { runModerationHousekeeping } = await import('../jobs/timed-moderation-job.js');
const alt = await import('../core/alt-detection.js');
const WATCHED = '100000000000000050', ACTOR = '100000000000000060';

/** Somebody who joins with nearly the name of an account that was banned here, in a server that quarantines such accounts. */
async function joins(...powers) {
    const s = server(...powers);
    db.join_gate_config = [{ guild_id: G, alt_enabled: 1, alt_high_action: 'quarantine', alt_medium_action: 'log' }];
    db.alt_watchlist = (args) => (args[0] === G ? [{ id: 1, guild_id: G, user_id: WATCHED, source: 'ban', reason: 'raids', removed_at: new Date(Date.now() - DAY), username: 'Nightshade.Vex', display_name: 'Nightshade' }] : []);
    joinGate.invalidate?.(G); alt._reset();
    Object.assign(s.them.user, { username: 'nightshade_vex2', globalName: null, avatar: null, createdTimestamp: Date.now() - 6 * 3_600_000 });
    s.them.joinedTimestamp = Date.now();
    s.verdict = await alt.checkAltOnJoin(s.them, db.join_gate_config[0]);
    return s;
}

test('an alt that gets the timeout instead of the quarantine role is in quarantine: no welcome, no roles from before', async () => {
    // core/raid-lockdown.js actOnMember answers "timed_out"; core/alt-detection.js:379 stops the join only for "quarantined".
    assert.equal((await joins()).verdict, 'alt_quarantined', 'with an ordinary role');
    const s = await joins(P.Administrator);
    assert.deepEqual(s.did, ['timeout 28 days']);
    assert.equal(s.verdict, 'alt_quarantined', 'with the timeout');
});

test('"Not an alt" ends the timeout that stood in for the role', async () => {
    // core/alt-detection.js dismissFlag undoes only the outcome "quarantined", so they stay timed out for up to 28 days.
    const s = await joins(P.Administrator);
    db.alt_flags = [{ id: 5, guild_id: G, user_id: THEM, matched_user_id: WATCHED, action: 'quarantine', outcome: 'timed_out', status: 'open' }];
    db.quarantined_users = [{ guild_id: G, user_id: THEM, previous_roles: '[]', quarantined_at: new Date() }];
    const out = await alt.dismissFlag(s.guild, 5, ACTOR);
    assert.deepEqual([s.did.at(-1), out.undone], ['timeout ends', 'released']);
});

test('Discord\'s timeout is over after 28 days, the quarantine is not: it is renewed, or staff are told', async () => {
    const s = server(P.Administrator);
    s.guild.client.guilds = { cache: new Collection([[G, s.guild]]) };
    globalThis.botManager = { getClientForGuild: () => s.guild.client, getAllClients: () => [s.guild.client], clients: new Map([['x', s.guild.client]]), remoteClients: new Map() };
    try {
        s.them.communicationDisabledUntilTimestamp = Date.now() + 9.6 * 3_600_000;
        db.quarantined_users = [{ guild_id: G, user_id: THEM, previous_roles: JSON.stringify([PLAIN]), quarantined_at: new Date(Date.now() - 27.6 * DAY) }];
        await runModerationHousekeeping();
        assert.deepEqual(s.did, ['timeout 28 days']);
        assert.ok(wrote.some((q) => /^UPDATE quarantined_users SET quarantined_at = NOW\(\)/.test(q)), 'the next one is counted from here');
    } finally { delete globalThis.botManager; }
});

test('a short mute of somebody staff let go by hand is not made into 28 days', async () => {
    // Staff ended the timeout in Discord and the record stays. A mute on its last days must not be taken for it, on any day.
    const s = server(P.Administrator);
    s.guild.client.guilds = { cache: new Collection([[G, s.guild]]) };
    globalThis.botManager = { getClientForGuild: () => s.guild.client, getAllClients: () => [s.guild.client], clients: new Map([['x', s.guild.client]]), remoteClients: new Map() };
    try {
        s.them.communicationDisabledUntilTimestamp = Date.now() + 3_600_000;
        for (const days of [10, 27.5]) {
            db.quarantined_users = [{ guild_id: G, user_id: THEM, previous_roles: '[]', quarantined_at: new Date(Date.now() - days * DAY) }];
            await runModerationHousekeeping();
            assert.deepEqual(s.did, [], `day ${days}`);
        }
    } finally { delete globalThis.botManager; }
});

test('somebody staff let go a moment ago is not shut out again, whatever the bot still remembers', async () => {
    const s = server(P.Administrator);
    s.guild.client.guilds = { cache: new Collection([[G, s.guild]]) };
    globalThis.botManager = { getClientForGuild: () => s.guild.client, getAllClients: () => [s.guild.client], clients: new Map([['x', s.guild.client]]), remoteClients: new Map() };
    try {
        db.quarantined_users = [{ guild_id: G, user_id: THEM, previous_roles: '[]', quarantined_at: new Date(Date.now() - 27.6 * DAY) }];
        const remembered = Object.assign(Object.create(s.them), { communicationDisabledUntilTimestamp: Date.now() + 9.6 * 3_600_000 });
        s.guild.members.fetch = async (who) => (who.force ? s.them : remembered);   // as discord.js does
        await runModerationHousekeeping();
        assert.deepEqual(s.did, []);
    } finally { delete globalThis.botManager; }
});
