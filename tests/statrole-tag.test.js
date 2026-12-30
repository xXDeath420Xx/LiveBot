import './fixtures/test-log-dir.js';
/*
 * A role for members who wear the server's tag (stat roles, rule "Wears the server tag"). Discord's own payloads go through discord.js, so this
 * covers what really arrives when somebody puts a tag on or takes it off, whether the bot had them in memory or not. No database, no Discord.
 */
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Client, Events, Partials, PermissionFlagsBits as P } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { normaliseRuleRows, describeRule, wearsTag, tagServers } = await import('../core/statrole-rules.js');
const { invalidateRules, sweepGuild } = await import('../core/statrole-manager.js');
const { default: userUpdate } = await import('../events/userUpdate.js');
const { default: guildMemberUpdate } = await import('../events/guildMemberUpdate.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

const id = (n) => `1000000000000000${String(n).padStart(2, '0')}`;
const G = id(1), OTHER = id(2), BOT = id(3), ANN = id(4), BEN = id(5), TAG_ROLE = id(10), BOT_ROLE = id(11), LEVEL_ROLE = id(12);
const tag = (guild, on = true) => ({ identity_guild_id: guild, identity_enabled: on, tag: 'MPLE', badge: 'x' });
const user = (uid, primary_guild = null) => ({ id: uid, username: `user${uid.slice(-1)}`, discriminator: '0', global_name: null, avatar: null, public_flags: 0, primary_guild });
const memberOf = (uid, primary_guild, roles = []) => ({ user: user(uid, primary_guild), nick: null, avatar: null, roles, joined_at: '2026-01-01T00:00:00.000Z', flags: 0, pending: false });

let rules, grants, did;
const real = { execute: pool.execute, query: pool.query };
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
beforeEach(() => {
    rules = [{ role_id: TAG_ROLE, stat_type: 'server_tag', required_amount: 1, remove_below: 1 }];
    grants = new Set(); did = [];
    const run = async (sql, p = []) => {
        const q = sql.replace(/\s+/g, ' ').trim();
        if (/FROM statrole_configs/.test(q)) return [p[0] === G ? rules : []];
        if (/^SELECT role_id FROM statrole_grants/.test(q)) return [[...grants].filter((g) => g.startsWith(p[1])).map((g) => ({ role_id: g.split(' ')[1] }))];
        if (/^SELECT user_id, role_id FROM statrole_grants/.test(q)) return [[...grants].map((g) => ({ user_id: g.split(' ')[0], role_id: g.split(' ')[1] }))];
        if (/^INSERT INTO statrole_grants/.test(q)) grants.add(`${p[1]} ${p[2]}`);
        if (/^DELETE FROM statrole_grants/.test(q)) grants.delete(`${p[1]} ${p[2]}`);
        if (/FROM user_levels/.test(q)) return [[]];
        return [[]];
    };
    Object.assign(pool, { execute: run, query: run });
    invalidateRules(G);
});

/** A bot in one server, as Discord describes it; role changes are noted instead of sent. */
function bot(people) {
    const client = new Client({ intents: [], partials: [Partials.GuildMember, Partials.User] });
    client.user = { id: BOT, username: 'bot' };
    const role = (rid, position, permissions = 0n) => ({ id: rid, name: `role ${rid.slice(-2)}`, position, permissions: String(permissions), color: 0, hoist: false, managed: false, mentionable: false });
    const guild = client.guilds._add({ id: G, name: 'Fixture server', owner_id: id(99), member_count: people.length + 1, channels: [], emojis: [], stickers: [], features: [], premium_tier: 0,
        roles: [role(G, 0), role(TAG_ROLE, 1), role(LEVEL_ROLE, 2), role(BOT_ROLE, 3, P.ManageRoles)], members: [memberOf(BOT, null, [BOT_ROLE]), ...people] });
    client.isDefaultBot = false;
    const all = new Map(people.map((m) => [m.user.id, m]));
    guild.members.fetch = async (q) => {
        const get = (uid) => (all.has(uid) ? guild.members._add(all.get(uid)) : null);
        if (typeof q === 'string') { const m = guild.members.cache.get(q) ?? get(q); if (!m) throw new Error('Unknown Member'); return m; }
        return new Map((Array.isArray(q?.user) ? q.user : [...all.keys()]).map((uid) => [uid, get(uid)]).filter(([, m]) => m));
    };
    const roles = Object.getPrototypeOf(guild.members.cache.first()?.roles ?? guild.members._add(memberOf(id(98))).roles);
    roles.add = async function (r) { did.push(['+', this.member.id, r.id]); this.member._roles.push(r.id); };
    roles.remove = async function (r) { did.push(['-', this.member.id, r.id]); this.member._roles = this.member._roles.filter((x) => x !== r.id); };
    return { client, guild, all };
}
const settle = () => new Promise((r) => setTimeout(r, 40));
/** The gateway's GUILD_MEMBER_UPDATE through the library, and our handlers for what it emits. */
async function memberUpdate({ client }, data) {
    const require = createRequire(import.meta.url), handled = [];
    const Action = require(path.join(path.dirname(require.resolve('discord.js')), 'client/actions/GuildMemberUpdate.js'));
    client.on(Events.UserUpdate, (a, b) => { handled.push('userUpdate'); userUpdate.execute(a, b); });
    client.on(Events.GuildMemberUpdate, (a, b) => { handled.push('guildMemberUpdate'); guildMemberUpdate.execute(a, b); });
    new Action(client).handle({ guild_id: G, ...data }, { status: 0 });
    await settle();
    client.removeAllListeners();
    return handled;
}
// The mapping that says this bot looks after this server.
const mapped = () => { const run = pool.execute; pool.execute = async (sql, p) => (/guild_bot_mapping/.test(sql) ? [[{ bot_id: BOT }]] : run(sql, p)); };

test('wearing the tag means this server\'s, and switched on', () => {
    const u = (g, on) => ({ primaryGuild: g && { identityGuildId: g, identityEnabled: on } });
    assert.deepEqual([wearsTag(u(G, true), G), wearsTag(u(OTHER, true), G), wearsTag(u(G, false), G), wearsTag(u(G, null), G), wearsTag(u(null), G)], [1, 0, 0, 0, 0]);
    assert.deepEqual([wearsTag({}, G), wearsTag({ partial: true, primaryGuild: null }, G), wearsTag(null, G)], [undefined, undefined, undefined], 'not known is not "no"');
    assert.deepEqual(tagServers(u(OTHER, true), u(G, true)), [OTHER, G]);
    assert.deepEqual(tagServers(u(G, true), u(G, false)), [G]);
    assert.deepEqual([tagServers(u(G, true), u(G, true)), tagServers(u(null), u(null)), tagServers(null, u(null))], [[], [], []]);
});

test('the rule needs a role and nothing else', () => {
    const { rules: saved, errors } = normaliseRuleRows([{ role_id: TAG_ROLE, stat_type: 'server_tag', remove_below: '1' }]);
    assert.deepEqual([saved, errors], [[{ role_id: TAG_ROLE, stat_type: 'server_tag', required_amount: 1, remove_below: 1 }], []]);
    assert.equal(describeRule(saved[0]), 'wearing the server tag');
});

test('putting the tag on gives the role, taking it off takes it back: somebody the bot remembers', async () => {
    mapped();
    const b = bot([memberOf(ANN, null)]);
    assert.deepEqual(await memberUpdate(b, memberOf(ANN, tag(G))), ['userUpdate']);
    assert.deepEqual(did, [['+', ANN, TAG_ROLE]]);
    assert.deepEqual(await memberUpdate(b, memberOf(ANN, tag(OTHER), [TAG_ROLE])), ['userUpdate']);
    assert.deepEqual(did[1], ['-', ANN, TAG_ROLE]);
    await memberUpdate(b, { ...memberOf(ANN, tag(OTHER)), nick: 'new nickname' });
    assert.equal(did.length, 2, 'other changes are not its business');
});

test('the same for somebody the bot did not have in memory', async () => {
    mapped();
    const b = bot([]);
    b.all.set(BEN, memberOf(BEN, tag(G)));
    assert.deepEqual(await memberUpdate(b, memberOf(BEN, tag(G))), ['guildMemberUpdate']);
    assert.deepEqual(did, [['+', BEN, TAG_ROLE]]);
});

test('only the bot\'s own gifts are taken back, only when the rule says so, and other rules are left alone', async () => {
    mapped();
    const b = bot([memberOf(ANN, tag(G), [TAG_ROLE])]);
    await memberUpdate(b, memberOf(ANN, tag(G, false), [TAG_ROLE]));
    assert.deepEqual(did, [], 'staff gave it by hand');
    grants.add(`${ANN} ${TAG_ROLE}`);
    rules[0].remove_below = 0; invalidateRules(G);
    await memberUpdate(b, memberOf(ANN, tag(G), [TAG_ROLE]));
    await memberUpdate(b, memberOf(ANN, tag(G, false), [TAG_ROLE]));
    assert.deepEqual(did, []);
    // The same role also for level 5, which nobody looked up just now: it stays.
    rules = [{ role_id: TAG_ROLE, stat_type: 'server_tag', required_amount: 1, remove_below: 1 }, { role_id: TAG_ROLE, stat_type: 'level', required_amount: 5, remove_below: 1 }]; invalidateRules(G);
    await memberUpdate(b, memberOf(ANN, tag(G), [TAG_ROLE]));
    await memberUpdate(b, memberOf(ANN, tag(G, false), [TAG_ROLE]));
    assert.deepEqual(did, []);
});

test('the bot stops right after Discord gave the role: it still goes with the tag', async () => {
    mapped();
    const b = bot([memberOf(ANN, null)]), run = pool.execute;
    pool.execute = async (sql, p) => { if (did.length && /INSERT INTO statrole_grants/.test(sql)) throw new Error('stopped'); return run(sql, p); };
    await memberUpdate(b, memberOf(ANN, tag(G)));
    pool.execute = run;
    await memberUpdate(b, memberOf(ANN, tag(OTHER), [TAG_ROLE]));
    assert.deepEqual(did, [['+', ANN, TAG_ROLE], ['-', ANN, TAG_ROLE]]);
});

test('Discord refuses to give it: no record, so the same role from staff later stays theirs', async () => {
    mapped();
    const b = bot([memberOf(ANN, null)]);
    Object.getPrototypeOf(b.guild.members.cache.get(ANN).roles).add = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); };
    await memberUpdate(b, memberOf(ANN, tag(G)));
    assert.equal(grants.size, 0);
    await memberUpdate(b, memberOf(ANN, tag(G, false), [TAG_ROLE]));
    assert.deepEqual(did, []);
});

test('the regular check finds who put it on or took it off while the bot was away', async () => {
    const { guild } = bot([memberOf(ANN, tag(G)), memberOf(BEN, null, [TAG_ROLE])]);
    grants.add(`${BEN} ${TAG_ROLE}`);
    assert.equal(await sweepGuild(guild), 2);
    assert.deepEqual(did.sort(), [['+', ANN, TAG_ROLE], ['-', BEN, TAG_ROLE]]);
});

test('the page offers the rule without a value to fill in, and says when the server has no tag', async () => {
    const views = path.resolve('dashboard/views'), engine = createViewEngine({ viewsDir: views, cache: false });
    const page = (features) => engine.renderFile(path.join(views, 'partials/manage/stat-roles.ejs'), { guild: { id: G, features }, roles: [{ id: TAG_ROLE, name: 'Tag friends', position: 1 }],
        statroles: [{ role_id: TAG_ROLE, stat_type: 'server_tag', required_amount: 1, remove_below: 1 }] });
    const html = await page(['GUILD_TAGS']);
    assert.match(html, /@Tag friends for wearing the server tag/);
    assert.match(html, /<div class="cf-input-unit" hidden>\s*<input type="number"[^>]* disabled>/);
    assert.match(html, /<option value="server_tag" selected>Wears the server tag<\/option>/);
    assert.match(html, /Checked at once and every 6 hours/);
    assert.match(await page([]), /This server has no tag on Discord yet/);
    assert.doesNotMatch(html, /undefined|NaN/);
});
