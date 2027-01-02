import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';

/*
 * Roles that cannot verify (verify_config.held_role_ids, migration 797). A member with one of them who presses the verify
 * button is told that a moderator is holding their verification. Nothing is granted, no try is counted, the fail action does
 * not run, and it is one row of its own in the activity log. The time limit and the "still unverified after N days" rule
 * leave them alone. Everybody else verifies as before. No database, no Discord: a small table in memory and plain objects.
 * What the settings route refuses is in tests/verify-held-roles-save.test.js.
 */
const [VERIFIED, UNVERIFIED, HOLD, OTHER, GONE] = ['500000000000000021', '500000000000000022', '500000000000000023', '500000000000000024', '500000000000000025'];
const [OWNER, BOT] = ['300000000000000001', '100000000000000001'];
const DAY = 86_400_000;

const db = { config: new Map(), deadlines: new Map(), events: [], saved: [], noColumn: false };
const real = { execute: pool.execute, query: pool.query };
const done = (affectedRows) => [{ affectedRows, insertId: 0 }, []];
pool.execute = pool.query = async (sql, args = []) => {
    const q = String(sql?.sql || sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT \* FROM verify_config/.test(q)) {
        const row = db.config.get(args[0]);
        if (!row) return [[], []];
        const { held_role_ids: _list, ...old } = row;
        return [[db.noColumn ? old : row], []];
    }
    if (/^SELECT guild_id FROM verify_config WHERE enabled = 1 AND unverified_kick_days > 0/.test(q)) {
        return [[...db.config.values()].filter((r) => r.enabled && r.unverified_kick_days > 0 && r.unverified_role_id).map((r) => ({ guild_id: r.guild_id })), []];
    }
    if (/^UPDATE verify_config SET/.test(q)) {
        if (db.noColumn && /held_role_ids/.test(q)) throw Object.assign(new Error("Unknown column 'held_role_ids' in 'SET'"), { code: 'ER_BAD_FIELD_ERROR' });
        const columns = /SET (.*) WHERE/.exec(q)[1].split(', ').map((c) => c.split(' = ')[0]);
        const row = db.config.get(args.at(-1));
        columns.forEach((c, i) => { if (row) row[c] = args[i]; });
        db.saved.push(columns);
        return done(row ? 1 : 0);
    }
    if (/^INSERT INTO join_gate_events/.test(q)) { db.events.push({ guildId: args[0], userId: args[1], action: args[3], detail: args[6] }); return done(1); }
    if (/temp_access_members/.test(q)) {
        if (/^INSERT INTO/.test(q)) {
            const k = `${args[0]}:${args[1]}`;
            if (db.deadlines.get(k)?.status !== 'pending') db.deadlines.set(k, { id: 1, guild_id: args[0], user_id: args[1], kind: 'verify', status: 'pending', attempts: 0, note: args[4], started_ms: Date.now(), expires_ms: args[3] == null ? null : Date.now() + args[3] * 1000 });
            return done(1);
        }
        if (/^SELECT id, guild_id, user_id, kind, status, attempts, note/.test(q) && /user_id = \?/.test(q)) {
            const row = db.deadlines.get(`${args[0]}:${args[1]}`);
            return [row ? [{ ...row }] : [], []];
        }
        if (/^UPDATE temp_access_members SET attempts = attempts \+ 1/.test(q)) {
            const row = db.deadlines.get(`${args[0]}:${args[1]}`);
            if (row?.status !== 'pending') return done(0);
            row.attempts++;
            return done(1);
        }
        if (/^UPDATE temp_access_members SET status = \?, resolved_at = NOW\(\), note = \? WHERE guild_id = \? AND user_id = \?/.test(q)) {
            const row = db.deadlines.get(`${args[2]}:${args[3]}`);
            if (row?.status !== 'pending') return done(0);
            Object.assign(row, { status: args[0], note: args[1] });
            return done(1);
        }
    }
    return /^(SELECT|SHOW|WITH)/i.test(q) ? [[], []] : done(0);
};
// The code in the picture: every digit a 7, so a test can answer it.
const randomInt = crypto.randomInt;
crypto.randomInt = () => 7;
const CODE = '777777';
after(async () => { crypto.randomInt = randomInt; Object.assign(pool, real); await pool.end().catch(() => {}); });

const v = await import('../core/verification.js');
const {
    normaliseConfig, validateSettings, checkHeldRoles, heldRoleOf, summariseStats, VERIFY_EVENT_LABEL, MAX_HELD_ROLES,
} = await import('../core/verification-logic.js');
const { normaliseEvent, categoryOf } = await import('../core/verification-log-logic.js');
const { MAX_BYPASS_ROLES } = await import('../core/auto-prune-logic.js');
const { SETTINGS } = await import('../core/backup-tables.js');
const migration = await import('../migrations/797_verify_held_roles.js');

let servers = 0, people = 0;
/** A server with verification on and "Checking" as the role that cannot verify, unless `held` says otherwise. */
function server({ held = [HOLD], ...row } = {}) {
    const id = `2000000000000001${String(++servers).padStart(2, '0')}`;
    const roles = new Collection([[VERIFIED, 'Verified'], [UNVERIFIED, 'Unverified'], [HOLD, 'Checking'], [OTHER, 'Regular']]
        .map(([rid, name], i) => [rid, { id: rid, name, position: i + 1, managed: false }]));
    const members = new Collection();
    const me = { id: BOT, permissions: { has: () => true, bitfield: 8n }, roles: { highest: { position: 100, name: 'Bot' } } };
    const guild = {
        id, name: 'Test server', ownerId: OWNER, roles: { cache: roles, everyone: { id } }, channels: { cache: new Collection() },
        members: { me, cache: members, fetchMe: async () => me, fetch: async (who) => (who === undefined ? members : members.get(who) ?? Promise.reject(new Error('Unknown Member'))) },
        client: { users: { cache: new Collection() } },
    };
    db.config.set(id, {
        guild_id: id, enabled: 1, verified_role_id: VERIFIED, unverified_role_id: UNVERIFIED, gate_channel_id: null, gate_message_id: '900000000000000001',
        mode: 'button', captcha_attempts: 3, captcha_window_minutes: 5, fail_action: 'kick', fail_timeout_minutes: 60, fail_dm: 0, unverified_kick_days: 0,
        held_role_ids: held ? JSON.stringify(held) : null, ...row,
    });
    return guild;
}
/** A member of it. `did` lists what was done to them: ['add', roleId], ['remove', roleId], ['kick'], ['timeout'], ['dm']. */
function join(guild, roleIds = [UNVERIFIED], { daysAgo = 0, bot = false } = {}) {
    const id = `3000000000000002${String(++people).padStart(2, '0')}`;
    const did = [];
    const cache = new Collection(roleIds.map((r) => [r, guild.roles.cache.get(r) ?? { id: r }]));
    const member = {
        id, guild, did, user: { id, bot, username: 'kestrel', tag: 'kestrel', createdTimestamp: Date.now() - 400 * DAY }, joinedTimestamp: Date.now() - daysAgo * DAY,
        permissions: { has: () => false },
        roles: {
            cache, highest: { position: 1, name: 'Regular', id: OTHER },
            add: async (role) => { const rid = role.id ?? role; did.push(['add', rid]); cache.set(rid, guild.roles.cache.get(rid)); },
            remove: async (role) => { const rid = role.id ?? role; did.push(['remove', rid]); cache.delete(rid); },
        },
        kick: async () => { did.push(['kick']); guild.members.cache.delete(id); }, timeout: async () => { did.push(['timeout']); }, send: async () => { did.push(['dm']); },
    };
    guild.members.cache.set(id, member);
    return member;
}
/** One press or answer by them. `said` is what they were shown, in order; `open` what anybody else could have seen (nothing, here). */
function press(member, { customId = 'verify_accept', code = '' } = {}) {
    const i = {
        guild: member.guild, guildId: member.guild.id, user: member.user, customId, replied: false, deferred: false, said: [], open: [],
        reply: async (m) => { i.replied = true; i.said.push(m.content); if (m.flags !== 64) i.open.push(m.content); },
        deferReply: async (m) => { i.deferred = true; if (m?.flags !== 64) i.open.push('deferred'); }, editReply: async (m) => { i.said.push(m.content); },
        update: async (m) => { i.said.push(m.content); }, deferUpdate: async () => { i.deferred = true; }, showModal: async () => {},
        fields: { getTextInputValue: () => code }, isFromMessage: () => true,
    };
    return i;
}
const events = (member) => db.events.filter((e) => e.guildId === member.guild.id && e.userId === member.id).map((e) => e.action);
const clock = (member) => db.deadlines.get(`${member.guild.id}:${member.id}`) ?? null;
const answer = async (member, code) => { const i = press(member, { customId: `vcapm:${member.guild.id}`, code }); await v.handleAnswerModal(i); return i; };
const HELD = "A moderator is holding your verification for now. Ask the server's staff if you think that is a mistake.";

test('what they are told is plain, and the same everywhere', () => {
    assert.equal(v.HELD_REPLY, HELD);
    assert.doesNotMatch(v.HELD_REPLY, /!|\p{Extended_Pictographic}/u);
});

test('the button: a member with the role is told to wait, in private, and nothing else happens', async () => {
    const guild = server();
    const member = join(guild, [UNVERIFIED, HOLD]);
    const first = press(member);
    await v.handleVerifyButton(first);
    assert.deepEqual([first.said, first.open], [[HELD], []]);
    assert.deepEqual(member.did, [], 'no role given or taken, nobody removed');
    assert.deepEqual(events(member), ['verify_role_held'], 'a row of its own, and no failed try');
    assert.match(db.events.find((e) => e.userId === member.id).detail, /pressed Verify; has @Checking, which cannot verify/);
    assert.equal(clock(member), null, 'no clock was started');
    // Pressing again says the same; the log keeps one row per ten minutes.
    const again = press(member);
    await v.handleVerifyButton(again);
    assert.deepEqual(again.said, [HELD]);
    assert.deepEqual(events(member), ['verify_role_held']);
    assert.deepEqual(member.did, []);
});

test('the CAPTCHA: a member with the role gets no code, no clock and no try', async () => {
    const guild = server({ mode: 'captcha', captcha_attempts: 1 });
    const member = join(guild, [UNVERIFIED, HOLD]);
    const i = press(member);
    await v.handleVerifyButton(i);
    assert.deepEqual([i.said, i.open, i.deferred], [[HELD], [], false]);
    assert.equal(clock(member), null);
    // An answer sent anyway (an old keypad) finds no code.
    const late = await answer(member, CODE);
    assert.match(late.said.at(-1), /expired/);
    assert.deepEqual(member.did, []);
    assert.deepEqual(events(member), ['verify_role_held']);
});

test('the role given while the code is on their screen: the right answer does not verify them', async () => {
    const guild = server({ mode: 'captcha' });
    const member = join(guild);
    const start = press(member);
    await v.handleVerifyButton(start);
    assert.match(start.said[0], /6-digit code/);
    assert.equal(clock(member).status, 'pending');
    member.roles.cache.set(HOLD, guild.roles.cache.get(HOLD));   // staff give the role now
    const i = await answer(member, CODE);
    assert.deepEqual(i.said, [HELD]);
    assert.deepEqual(member.did, [], 'not verified');
    assert.deepEqual(events(member), ['verify_role_held']);
    assert.match(db.events.find((e) => e.userId === member.id).detail, /answered the CAPTCHA/);
    assert.deepEqual([clock(member).status, clock(member).attempts], ['pending', 0]);
});

test('the role given while the code is on their screen: a wrong answer on the last try is not counted or punished', async () => {
    const guild = server({ mode: 'captcha', captcha_attempts: 1 });
    const member = join(guild);
    await v.handleVerifyButton(press(member));
    member.roles.cache.set(HOLD, guild.roles.cache.get(HOLD));
    const i = await answer(member, '000000');
    assert.deepEqual(i.said, [HELD]);
    assert.deepEqual(member.did, [], 'the fail action (kick) did not run');
    assert.deepEqual(events(member), ['verify_role_held'], 'no wrong code, no failure');
    assert.deepEqual([clock(member).status, clock(member).attempts], ['pending', 0]);

    // The same answer from a member without the role is their last try: counted, failed, kicked.
    const other = join(guild);
    await v.handleVerifyButton(press(other));
    await answer(other, '000000');
    assert.deepEqual(events(other), ['verify_failed', 'verify_kicked']);
    assert.deepEqual(other.did, [['kick']]);
    assert.equal(clock(other).status, 'failed');
});

test('grantVerified refuses them itself, whoever calls it', async () => {
    const guild = server();
    const cfg = await v.getVerifyConfig(guild.id);
    const member = join(guild, [UNVERIFIED, HOLD]);
    for (const method of ['button', 'captcha']) {
        assert.deepEqual(await v.grantVerified(member, cfg, { method }), { ok: false, held: true, message: HELD });
    }
    assert.deepEqual(member.did, []);
    assert.deepEqual(events(member), ['verify_role_held']);
    assert.equal(v.heldRoleFor(member, cfg), HOLD);

    const free = join(guild);
    assert.deepEqual(await v.grantVerified(free, cfg, { method: 'button' }), { ok: true });
    assert.deepEqual(free.did, [['add', VERIFIED], ['remove', UNVERIFIED]]);
    assert.deepEqual(events(free), ['verify_passed']);
    assert.equal(v.heldRoleFor(join(guild, [HOLD], { bot: true }), cfg), null, 'a bot never verifies, so it is never held');
});

test('a member without the role verifies as before, with the button and with the CAPTCHA', async () => {
    const button = join(server(), [UNVERIFIED, OTHER]);
    const a = press(button);
    await v.handleVerifyButton(a);
    assert.match(a.said[0], /Verified\. Enjoy the server/);
    assert.deepEqual(button.did, [['add', VERIFIED], ['remove', UNVERIFIED]]);
    assert.deepEqual(events(button), ['verify_passed']);

    const captcha = join(server({ mode: 'captcha' }), [UNVERIFIED, OTHER]);
    await v.handleVerifyButton(press(captcha));
    const wrong = await answer(captcha, '123456');
    assert.match(wrong.said.at(-1), /Wrong code/);
    assert.equal(clock(captcha).attempts, 1);
    const right = await answer(captcha, CODE);
    assert.match(right.said.at(-1), /Verified/);
    assert.deepEqual(captcha.did, [['add', VERIFIED], ['remove', UNVERIFIED]]);
    assert.deepEqual(events(captcha), ['verify_wrong', 'verify_passed']);
    assert.equal(clock(captcha).status, 'passed');
});

test('somebody who is verified already and is given the role keeps everything', async () => {
    const guild = server();
    const member = join(guild, [VERIFIED]);
    const before = { ...member, roles: { ...member.roles, cache: new Collection(member.roles.cache) } };
    member.roles.cache.set(HOLD, guild.roles.cache.get(HOLD));
    await v.onMemberUpdate(before, member);
    const i = press(member);
    await v.handleVerifyButton(i);
    assert.match(i.said[0], /already verified/);
    assert.deepEqual(member.did, [], 'no role is taken away by the bot');
    assert.deepEqual(events(member), []);
});

test('the time limit does not remove a member with the role', async () => {
    const guild = server({ mode: 'captcha', captcha_window_minutes: 5 });
    const member = join(guild, [UNVERIFIED, HOLD]);
    const other = join(guild);
    for (const m of [member, other]) db.deadlines.set(`${guild.id}:${m.id}`, { id: 1, guild_id: guild.id, user_id: m.id, kind: 'verify', status: 'pending', attempts: 0, note: 'joined', started_ms: Date.now() - 600_000, expires_ms: Date.now() - 300_000 });
    assert.equal(await v.resolveVerifyDeadline(guild, { user_id: member.id }), false);
    assert.deepEqual(member.did, []);
    assert.deepEqual(events(member), [], 'not "timed out", and no punishment');
    assert.deepEqual([clock(member).status, clock(member).note], ['exempt', 'has a role that cannot verify']);
    // Without the role the limit works as it did.
    assert.equal(await v.resolveVerifyDeadline(guild, { user_id: other.id }), true);
    assert.deepEqual(other.did, [['kick']]);
    assert.deepEqual(events(other), ['verify_expired', 'verify_kicked']);
    // When the role is taken off them, a press starts a new clock.
    member.roles.cache.delete(HOLD);
    await v.handleVerifyButton(press(member));
    assert.equal(clock(member).status, 'pending');
});

test('"still unverified after N days" does not remove a member with the role', async () => {
    const guild = server({ unverified_kick_days: 7 });
    const member = join(guild, [UNVERIFIED, HOLD], { daysAgo: 30 });
    const other = join(guild, [UNVERIFIED], { daysAgo: 30 });
    const fresh = join(guild, [UNVERIFIED], { daysAgo: 1 });
    await v.sweepUnverifiedDays((id) => (id === guild.id ? guild : null));
    assert.deepEqual([member.did, fresh.did], [[], []]);
    assert.deepEqual(other.did, [['dm'], ['kick']]);
    assert.deepEqual([events(member), events(other)], [[], ['verify_kicked']]);
    // Nobody but members with the role: nothing is done at all.
    const quiet = server({ unverified_kick_days: 7 });
    const only = join(quiet, [UNVERIFIED, HOLD], { daysAgo: 30 });
    await v.sweepUnverifiedDays((id) => (id === quiet.id ? quiet : null));
    assert.deepEqual(only.did, []);
});

test('a role that was deleted is ignored, and so are the roles nobody could verify with', async () => {
    const guild = server({ held: [GONE, VERIFIED, UNVERIFIED] });
    const member = join(guild, [UNVERIFIED, GONE]);   // the member object still lists the deleted role
    const i = press(member);
    await v.handleVerifyButton(i);
    assert.match(i.said[0], /Verified\. Enjoy the server/);
    assert.deepEqual(member.did, [['add', VERIFIED], ['remove', UNVERIFIED]]);

    const cfg = { heldRoleIds: [GONE, guild.id, VERIFIED, UNVERIFIED, HOLD], verifiedRoleId: VERIFIED, unverifiedRoleId: UNVERIFIED };
    const exists = (id) => id !== GONE;
    assert.equal(heldRoleOf([guild.id, GONE, VERIFIED, UNVERIFIED], cfg, { everyoneId: guild.id, exists }), null);
    assert.equal(heldRoleOf([guild.id, UNVERIFIED, HOLD], cfg, { everyoneId: guild.id, exists }), HOLD);
    assert.equal(heldRoleOf([HOLD], { heldRoleIds: [] }), null);
    assert.equal(heldRoleOf([HOLD], null), null);
});

test('a database without the column: nobody is held, and a save keeps the rest', async () => {
    db.noColumn = true;
    try {
        const guild = server();
        const cfg = await v.getVerifyConfig(guild.id);
        assert.deepEqual(cfg.heldRoleIds, []);
        const member = join(guild, [UNVERIFIED, HOLD]);
        const i = press(member);
        await v.handleVerifyButton(i);
        assert.match(i.said[0], /Verified\. Enjoy the server/);

        db.saved.length = 0;
        const after = await v.saveVerifyConfig(guild.id, { unverified_kick_days: 3, held_role_ids: JSON.stringify([HOLD]) });
        assert.deepEqual(db.saved, [['unverified_kick_days']], 'tried with the list, then saved without it');
        assert.deepEqual([after.unverifiedKickDays, after.heldRoleIds], [3, []]);
        db.saved.length = 0;
        await v.saveVerifyConfig(guild.id, { held_role_ids: JSON.stringify([HOLD]) });
        assert.deepEqual(db.saved, []);
    } finally { db.noColumn = false; }
    // With the column the same save keeps the list.
    const guild = server({ held: null });
    const saved = await v.saveVerifyConfig(guild.id, { held_role_ids: JSON.stringify([HOLD]) });
    assert.deepEqual(saved.heldRoleIds, [HOLD]);
    // Any other error is not swallowed.
    const execute = pool.execute;
    pool.execute = async (sql, args) => { if (/^UPDATE verify_config/.test(String(sql))) throw Object.assign(new Error('gone away'), { code: 'PROTOCOL_CONNECTION_LOST' }); return execute(sql, args); };
    try { await assert.rejects(v.saveVerifyConfig(guild.id, { held_role_ids: null }), /gone away/); } finally { pool.execute = execute; }
});

test('the setting: a list of role ids, as many as the bypass roles', () => {
    assert.equal(MAX_HELD_ROLES, MAX_BYPASS_ROLES);
    assert.deepEqual(normaliseConfig({ guild_id: '1', verified_role_id: VERIFIED }).heldRoleIds, [], 'a row from before the column');
    assert.deepEqual(normaliseConfig({ guild_id: '1', verified_role_id: VERIFIED, held_role_ids: null }).heldRoleIds, []);
    assert.deepEqual(normaliseConfig({ guild_id: '1', verified_role_id: VERIFIED, held_role_ids: JSON.stringify([HOLD, HOLD, 'x', OTHER]) }).heldRoleIds, [HOLD, OTHER]);
    assert.deepEqual(normaliseConfig({ guild_id: '1', verified_role_id: VERIFIED, held_role_ids: '{not json' }).heldRoleIds, []);

    assert.deepEqual(validateSettings({ heldRoleIds: [HOLD, OTHER, HOLD] }), { patch: { held_role_ids: JSON.stringify([HOLD, OTHER]) }, errors: [] });
    assert.deepEqual(validateSettings({ heldRoleIds: [] }), { patch: { held_role_ids: null }, errors: [] });
    assert.deepEqual(validateSettings({ enabled: true }).patch, { enabled: 1 }, 'a save that does not name the list leaves it alone');
    assert.match(validateSettings({ heldRoleIds: HOLD }).errors[0], /must be a list/);
    const many = Array.from({ length: MAX_HELD_ROLES + 1 }, (_, i) => `6000000000000000${String(i).padStart(2, '0')}`);
    assert.match(validateSettings({ heldRoleIds: many }).errors[0], /Up to 25 roles/);
    assert.equal(validateSettings({ heldRoleIds: many.slice(1) }).errors.length, 0);
});

test('what a save refuses: @everyone, a role a bot owns, the verified role and the unverified role', () => {
    const EVERYONE = '200000000000000199', MANAGED = '500000000000000026';
    const roles = new Map([[VERIFIED, { name: 'Verified' }], [UNVERIFIED, { name: 'Unverified' }], [HOLD, { name: 'Checking' }], [OTHER, { name: 'Regular' }], [MANAGED, { name: 'Helper app', managed: true }]]);
    const check = (ids, over = {}) => checkHeldRoles(ids, { everyoneId: EVERYONE, verifiedRoleId: VERIFIED, unverifiedRoleId: UNVERIFIED, roles, ...over });
    assert.deepEqual(check([HOLD, OTHER]), { list: [HOLD, OTHER], errors: [] });
    assert.match(check([HOLD, EVERYONE]).errors[0], /@everyone cannot be on the list/);
    assert.match(check([MANAGED]).errors[0], /@Helper app belongs to a bot or an integration/);
    assert.match(check([VERIFIED]).errors[0], /The verified role cannot be on the list/);
    assert.match(check([UNVERIFIED]).errors[0], /The unverified role cannot be on the list/);
    assert.equal(check([EVERYONE, MANAGED, VERIFIED, UNVERIFIED]).errors.length, 4);
    assert.deepEqual(check([GONE, HOLD, 'junk']), { list: [HOLD], errors: [] }, 'a deleted role is left out without a word');
    assert.deepEqual(check([UNVERIFIED], { unverifiedRoleId: null }), { list: [UNVERIFIED], errors: [] }, 'no unverified role is set, so that role is an ordinary one');
    assert.deepEqual(check('not a list'), { list: [], errors: [] });
});

test('the log, the numbers and the summary know it', () => {
    assert.equal(VERIFY_EVENT_LABEL.verify_role_held, 'Not verified: has a role that cannot verify');
    assert.equal(categoryOf('verify_role_held'), 'verification');
    const row = normaliseEvent({ id: 1, user_id: OWNER, username: 'kestrel', action: 'verify_role_held', detail: 'pressed Verify; has @Checking, which cannot verify', dm_delivered: 0, ts: 1_700_000_000 });
    assert.deepEqual([row.pill, row.tone, row.failure, row.dm, row.category], ['Held by role', 'neutral', false, null, 'verification']);
    const s = summariseStats([{ action: 'verify_role_held', n: 3 }, { action: 'verify_held', n: 1 }, { action: 'verify_passed', n: 1 }]);
    assert.deepEqual([s.roleHeld, s.held, s.failed, s.rate], [3, 1, 0, 1], 'not a failure: the verification rate is not touched');

    const cfg = (over) => normaliseConfig({ guild_id: '1', verified_role_id: VERIFIED, enabled: 1, gate_message_id: '900000000000000001', ...over });
    assert.equal(v.describeConfig(cfg({})), 'I agree button');
    assert.equal(v.describeConfig(cfg({ held_role_ids: JSON.stringify([HOLD]) })), 'I agree button · 1 role cannot verify');
    assert.equal(v.describeConfig(cfg({ mode: 'captcha', fail_action: 'none', held_role_ids: JSON.stringify([HOLD, OTHER]) })), 'CAPTCHA · 3 tries · 5 min · fails: log only · 2 roles cannot verify');
    assert.equal(v.describeConfig(cfg({ enabled: 0, held_role_ids: JSON.stringify([HOLD]) })), 'Off');
    assert.match(SETTINGS.verify_config.lists, /\bheld_role_ids\b/, 'in the backup, and a restore takes nothing off the list');
});

test('migration 797 adds the column and the log value once, and keeps every value that was there', async () => {
    const fake = (type) => {
        const sql = [];
        return { sql, query: async (q) => { sql.push(q); return [/information_schema/.test(q) ? [{ t: type }] : [], []]; } };
    };
    const old = fake("enum('kicked_new','failed','verify_held','future_value_x')");
    await migration.up(old);
    assert.equal(old.sql[0], 'ALTER TABLE verify_config ADD COLUMN IF NOT EXISTS held_role_ids TEXT DEFAULT NULL');
    assert.equal(old.sql[2], "ALTER TABLE join_gate_events MODIFY action ENUM('kicked_new','failed','verify_held','future_value_x','verify_role_held') NULL DEFAULT NULL");
    const again = fake("enum('kicked_new','failed','verify_held','future_value_x','verify_role_held')");
    await migration.up(again);
    assert.ok(!again.sql.some((q) => /MODIFY/.test(q)), 'nothing to add the second time');
    const none = fake('');
    await migration.up(none);
    assert.ok(!none.sql.some((q) => /MODIFY/.test(q)), 'a database without that log table is left alone');
    await migration.down(again);
    assert.ok(again.sql.includes("ALTER TABLE join_gate_events MODIFY action ENUM('kicked_new','failed','verify_held','future_value_x') NULL DEFAULT NULL"));
    assert.ok(again.sql.includes('ALTER TABLE verify_config DROP COLUMN IF EXISTS held_role_ids'));
    const text = fs.readFileSync(new URL('../migrations/797_verify_held_roles.js', import.meta.url), 'utf8');
    assert.doesNotMatch(text, /\d{15,}/, 'no ids in a migration');
});

test('the page has the picker, says what it does, and sends the list with the other settings', () => {
    const page = fs.readFileSync(new URL('../dashboard/views/partials/manage/verification.ejs', import.meta.url), 'utf8');
    for (const id of ['cfk-vf-held-label', 'cfk-vf-held', 'cfk-vf-held-pick', 'cfk-vf-held-add']) assert.equal(page.split(`id="${id}"`).length, 2, id);
    const row = page.slice(page.indexOf('id="cfk-vf-held-label"'), page.indexOf('id="cfk-vf-held-add"'));
    assert.match(row, />Cannot verify</);
    assert.match(row, /A member who is verified already keeps that when given one of these roles/);
    assert.doesNotMatch(row, /!|\p{Extended_Pictographic}/u);
    assert.match(page, /heldRoleIds: heldRoles,/);
    assert.ok(page.indexOf('id="vfUnverified"') < page.indexOf('id="cfk-vf-held"') && page.indexOf('id="cfk-vf-held"') < page.indexOf('id="vfCaptchaBox"'), 'with the other role settings');
});
