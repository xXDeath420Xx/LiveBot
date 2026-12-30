import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { restoreSettings } from '../core/backup-settings.js';
import { forgetRejoinRoles, ownColumns } from '../core/backup-guards.js';
import { SETTINGS } from '../core/backup-tables.js';
import { DELETE_PLAN } from '../core/privacy-tables.js';
import { giveRolesBack, previewRestore, setRunDir, startRestore } from '../core/backup-restore.js';
import { fakeGuild } from './fixtures/fake-discord-guild.js';
import { fakeJobs } from './fixtures/fake-long-jobs.js';
import { fakeSettingsDb } from './fixtures/fake-settings-db.js';

/*
 * What a restore never undoes: somebody who had their data deleted does not come back with an old backup, and "also remove"
 * lifts no block. The preview says what is added and what stays.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-guards-'));
setRunDir(dir);
process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });

const G = '100000000000000001';
const [ANA, BEN, CARA, DAN] = ['400000000000000001', '400000000000000002', '400000000000000003', '400000000000000004'];
const [MOD, HELD, MUTED] = ['200000000000000001', '200000000000000002', '200000000000000003'];
const [CHAT, GATE, NEWER] = ['300000000000000001', '300000000000000002', '300000000000000003'];
const VIEW = '1024', SEND = '2048';

const deps = (db, extra = {}) => ({ pool: db, jobs: fakeJobs(), pace: 0, sleep: async () => {}, refreshPanel: async () => 'updated', ...extra });
const backupRow = (snapshot) => ({ id: 1, snapshot_name: 'Before', snapshot_json: JSON.stringify(snapshot) });
const madeOn = (day) => ({ key: ['id'], rows: [{ id: 1, guild_id: G, created_at: `${day}T04:00:00Z` }] });
async function restore(guild, db, snapshot, options = {}, extra = {}) {
    const r = await startRestore({ guild, backupRow: backupRow(snapshot), options, source: 'test', deps: deps(db), ...extra });
    assert.equal(r.ok, true, r.error);
    const run = await r.done;
    assert.equal(run.status, 'done', JSON.stringify(run.failed));
    return { ...r, run };
}

// ── deletions ──

const birthday = (user, month, day) => ({ user_id: user, guild_id: G, month, day });
const birthdays = (rows, more = {}) => fakeSettingsDb({ user_birthdays: { key: ['user_id', 'guild_id'], columns: ['month', 'day'], rows }, guild_settings: { key: ['guild_id'], columns: ['backup_restore_data'], rows: [] }, server_backups: madeOn('2026-10-04'), ...more });
const withBirthdays = (...rows) => ({ version: 5, discord: { roles: [{ id: MOD, name: 'Mod', position: 3, permissions: '0' }], channels: [{ id: CHAT, name: 'chat', type: 0, position: 0 }], memberRoles: { [MOD]: [ANA, BEN] } }, botConfig: { user_birthdays: rows } });

test('a birthday that was deleted stays deleted, also when it was the only one in the server', async () => {
    const saved = [birthday(ANA, 5, 4), birthday(BEN, 7, 1)];
    const none = birthdays([]);
    const corrected = birthdays([birthday(ANA, 5, 5)]);
    for (const db of [none, corrected]) for (const replace of [false, true]) {
        assert.equal((await restoreSettings(db, G, 'user_birthdays', saved, { replace, backupId: 1 })).own, 'left');
    }
    assert.deepEqual(none.rows('user_birthdays'), [], 'an empty table does not mean that the bot had been gone');
    assert.deepEqual(corrected.rows('user_birthdays'), [birthday(ANA, 5, 5)]);
});

test('after the bot was gone for good birthdays come back once, without the people who had their data deleted since the backup', async () => {
    const db = birthdays([], {
        guilds: { key: ['guild_id'], rows: [{ guild_id: G, data_purged_at: '2026-11-20T03:00:00Z' }] },
        privacy_actions_log: { key: ['id'], rows: [
            { id: 1, user_id: BEN, action_type: 'delete', timestamp: '2026-10-05T10:00:00Z' },
            { id: 2, user_id: ANA, action_type: 'export', timestamp: '2026-10-06T10:00:00Z' },
            { id: 3, user_id: CARA, action_type: 'delete', timestamp: '2026-09-01T10:00:00Z' }] },
    });
    db.rows('user_birthdays').push(birthday(DAN, 9, 9));   // entered since the bot is back
    const guild = () => fakeGuild({ id: G, roles: [], channels: [{ id: CHAT, name: 'chat' }], members: [{ id: ANA }, { id: BEN }, { id: CARA }, { id: DAN }] });
    const snapshot = withBirthdays(birthday(ANA, 5, 4), birthday(BEN, 7, 1), birthday(CARA, 2, 2), birthday(DAN, 1, 1));
    const server = guild();
    const { summary } = await restore(server, db, snapshot, {}, { graceDays: 30 });

    const has = () => Object.fromEntries(db.rows('user_birthdays').map(r => [r.user_id, `${r.month}/${r.day}`]));
    assert.deepEqual(has(), { [DAN]: '9/9', [ANA]: '5/4', [CARA]: '2/2' }, 'Cara entered hers after an earlier deletion');
    assert.ok(summary.notes.includes('Everything kept for this server was deleted after the backup was made, so 3 birthdays come back too.'), summary.notes.join('\n'));
    assert.ok(summary.notes.includes('1 person had their data deleted since the backup was made. What it has of them is left out.'), summary.notes.join('\n'));
    // Their roles are known from the backup too: Ben gets none back, not now and not when he rejoins.
    const mod = server.roleByName('Mod').id;
    assert.deepEqual([ANA, BEN].map(id => server.members.cache.get(id).roles.cache.has(mod)), [true, false]);
    assert.deepEqual(JSON.parse(db.rows('guild_settings')[0].backup_restore_data).map(m => m.userId), [ANA]);

    // Ana removes her birthday, and somebody restores the same backup again.
    db.rows('user_birthdays').splice(db.rows('user_birthdays').findIndex(r => r.user_id === ANA), 1);
    const again = await restore(server, db, snapshot);
    assert.deepEqual(has(), { [DAN]: '9/9', [CARA]: '2/2' });
    assert.ok(again.summary.notes.includes('Birthdays stay as the members have them now.'), again.summary.notes.join('\n'));
});

test('somebody who deletes their data while a restore runs is left out as well', async () => {
    setRunDir(path.join(dir, 'another server'));   // birthdays were brought back once in the test before
    const db = birthdays([], { guilds: { key: ['guild_id'], rows: [{ guild_id: G, data_purged_at: '2026-11-20T03:00:00Z' }] } });
    const guild = fakeGuild({ id: G, roles: [], channels: [{ id: CHAT, name: 'chat' }] });
    const onProgress = (run, step) => { if (step.kind === 'createRole') db.rows('privacy_actions_log').push({ id: 1, user_id: BEN, action_type: 'delete', timestamp: '2026-12-29T10:00:00Z' }); };
    await restore(guild, db, withBirthdays(birthday(ANA, 5, 4), birthday(BEN, 7, 1)), {}, { deps: deps(db, { onProgress }) });
    assert.deepEqual(db.rows('user_birthdays').map(r => r.user_id), [ANA]);
});

test('/privacy delete also reaches the roles a restored backup keeps for people who rejoin', async () => {
    const list = JSON.stringify([{ userId: ANA, roles: [MOD] }, { userId: BEN, roles: [MOD] }]);
    const db = fakeSettingsDb({ guild_settings: { key: ['guild_id'], rows: [{ guild_id: G, backup_restore_data: list }, { guild_id: '100000000000000002', backup_restore_data: null }] } });
    assert.equal(await forgetRejoinRoles(db, BEN), 1);
    assert.deepEqual(JSON.parse(db.rows('guild_settings')[0].backup_restore_data), [{ userId: ANA, roles: [MOD] }]);
    assert.equal(await forgetRejoinRoles(db, BEN), 0);
});

test('every table /privacy delete deletes from is marked as the members\' own, and no other', () => {
    const own = Object.keys(SETTINGS).filter(t => SETTINGS[t].own);
    assert.deepEqual(own, Object.keys(SETTINGS).filter(t => DELETE_PLAN.some(s => s.table === t)));
    for (const t of own) assert.ok(ownColumns(t).length && SETTINGS[t].entries, t);
});

test('a streamer comes back, but not which member they are when that member had their data deleted since', async () => {
    const streamer = (id, who) => ({ subscription_id: id, guild_id: G, streamer_id: id, linked_user_id: who, link_source: who && 'claim' });
    const saved = [streamer(1, ANA), streamer(2, BEN), streamer(3, BEN), streamer(4, null)];
    for (const [replace, deleted] of [[false, true], [true, true], [false, false]]) {
        const db = fakeSettingsDb({
            // Ben is out of the second one since, and the third is known to be Cara by now.
            subscriptions: { key: ['subscription_id'], columns: ['streamer_id', 'linked_user_id', 'link_source'], rows: [streamer(2, null), streamer(3, CARA)] },
            guild_settings: { key: ['guild_id'], columns: ['backup_restore_data'], rows: [] }, server_backups: madeOn('2026-10-04'), guilds: { key: ['guild_id'], rows: [{ guild_id: G }] },
            privacy_actions_log: { key: ['id'], rows: deleted ? [{ id: 1, user_id: BEN, action_type: 'delete', timestamp: '2026-10-05T10:00:00Z' }] : [] },
        });
        const who = () => Object.fromEntries(db.rows('subscriptions').map(r => [r.streamer_id, [r.linked_user_id ?? null, r.link_source ?? null]]));
        await restoreSettings(db, G, 'subscriptions', saved, { replace, backupId: 1 });
        const claimed = (id) => [id, 'claim'], nobody = [null, null];
        assert.deepEqual(who(), deleted ? { 1: claimed(ANA), 2: nobody, 3: claimed(CARA), 4: nobody } : { 1: claimed(ANA), 2: claimed(BEN), 3: claimed(BEN), 4: nobody });
        const guild = fakeGuild({ id: G, roles: [], channels: [{ id: CHAT, name: 'chat' }] });
        const seen = await previewRestore({ guild, backupRow: backupRow({ version: 5, discord: { roles: [], channels: [], memberRoles: {} }, botConfig: { subscriptions: saved } }), options: {}, deps: deps(db) });
        assert.equal(JSON.stringify(seen.summary.notes).includes('1 person had their data deleted since the backup was made.'), deleted, JSON.stringify(seen.summary.notes));
    }
});

// ── blocks ──

test('"also remove" lifts no block: the backup\'s entries are added, and what is there now stays as it is', async () => {
    const db = fakeSettingsDb({
        modmail_blocked_users: { key: ['id'], unique: [['guild_id', 'user_id']], columns: ['reason'], rows: [{ id: 8, guild_id: G, user_id: BEN, reason: 'spam, twice' }, { id: 9, guild_id: G, user_id: CARA, reason: 'threats' }] },
        link_policy_domains: { key: ['id'], unique: [['guild_id', 'domain']], columns: ['kind'], rows: [{ id: 3, guild_id: G, domain: 'bad.example', kind: 'block' }] },
        automod_patterns: { key: ['id'], columns: ['action', 'enabled', 'removed_at'], rows: [
            { id: 1, guild_id: G, target: 'name', pattern_type: 'contains', pattern: 'free nitro', action: 'ban', enabled: 1, removed_at: null },
            { id: 2, guild_id: G, target: 'name', pattern_type: 'contains', pattern: 'support team', action: null, enabled: 0, removed_at: '2026-12-01 10:00:00' },
            { id: 5, guild_id: G, target: 'name', pattern_type: 'contains', pattern: 'giveaway', action: null, enabled: 1, removed_at: null }] },
    });
    const put = (table, rows) => restoreSettings(db, G, table, rows, { replace: true });
    // Ana was unblocked since, Ben was blocked again since, Cara is new.
    await put('modmail_blocked_users', [{ id: 1, guild_id: G, user_id: ANA, reason: 'abuse' }, { id: 2, guild_id: G, user_id: BEN, reason: 'spam' }]);
    assert.deepEqual(db.rows('modmail_blocked_users').map(r => [r.user_id, r.reason]), [[BEN, 'spam, twice'], [CARA, 'threats'], [ANA, 'abuse']]);
    await put('link_policy_domains', [{ id: 1, guild_id: G, domain: 'Bad.example', kind: 'allow' }]);
    assert.deepEqual(db.rows('link_policy_domains').map(r => r.kind), ['block'], 'allowed then, blocked since');
    // A name filter that was removed or switched off since does nothing now, so the backup's comes back.
    await put('automod_patterns', [
        { id: 1, guild_id: G, target: 'name', pattern_type: 'contains', pattern: 'free nitro', action: 'log', enabled: 0, removed_at: '2026-11-01 10:00:00' },
        { id: 2, guild_id: G, target: 'name', pattern_type: 'contains', pattern: 'support team', action: 'kick', enabled: 1, removed_at: null }]);
    assert.deepEqual(db.rows('automod_patterns').map(r => [r.pattern, r.action, r.enabled, r.removed_at]), [['free nitro', 'ban', 1, null], ['support team', 'kick', 1, null], ['giveaway', null, 1, null]]);
});

test('filtered words and exceptions of both are kept, also when the rule was made again; a protection that is on stays on', async () => {
    const db = fakeSettingsDb({
        automod_rules: { key: ['id'], rows: [{ id: 9, guild_id: G, filter_type: 'word_filter', is_enabled: 1, config: JSON.stringify({ words: ['Apple', 'pear'], allow: [], native_rule_id: 'now', warn_message: 'new' }), action: 'delete' }] },
        phishing_config: { key: ['guild_id'], rows: [{ guild_id: G, enabled: 1, qr_enabled: 0, action: 'ban', whitelist_domains: '["new.example"]', exempt_channels: null }] },
    });
    await restoreSettings(db, G, 'automod_rules', [{ id: 5, guild_id: G, filter_type: 'word_filter', is_enabled: 0, config: JSON.stringify({ words: ['apple', 'plum'], allow: ['plump'], native_rule_id: 'then', warn_message: 'old' }), action: 'delete' }], { replace: true });
    const rules = db.rows('automod_rules');
    assert.deepEqual(rules.map(r => [r.id, r.is_enabled]), [[9, 1]], 'one rule: the word filter reads only the first one of a server');
    assert.deepEqual(JSON.parse(rules[0].config), { words: ['apple', 'plum', 'pear'], allow: ['plump'], native_rule_id: 'now', warn_message: 'old' }, 'Discord\'s own rule is the one in use');
    await restoreSettings(db, G, 'phishing_config', [{ guild_id: G, enabled: 0, qr_enabled: 1, action: 'delete', whitelist_domains: '["old.example"]', exempt_channels: `["${CHAT}"]` }], { replace: true });
    assert.deepEqual(db.rows('phishing_config'), [{ guild_id: G, enabled: 1, qr_enabled: 1, action: 'delete', whitelist_domains: '["old.example","new.example"]', exempt_channels: `["${CHAT}"]` }], 'everything else is as in the backup');
});

/** A server where, since the backup, a quarantine and a gate were set up and a channel was locked. */
function troubled() {
    const guild = fakeGuild({
        id: G, members: [{ id: ANA }, { id: BEN, roles: [HELD] }, { id: CARA }],
        roles: [{ id: MOD, name: 'Mod', position: 6 }, { id: HELD, name: 'Quarantine', position: 5 }, { id: MUTED, name: 'Muted', position: 4 }, { id: '200000000000000009', name: 'Raider', position: 3 }],
        channels: [
            { id: CHAT, name: 'chat', overwrites: [{ id: G, type: 0, allow: '0', deny: SEND }, { id: HELD, type: 0, allow: '0', deny: VIEW }, { id: MUTED, type: 0, allow: '0', deny: SEND },
                { id: CARA, type: 1, allow: '0', deny: VIEW }, { id: ANA, type: 1, allow: VIEW, deny: '0' }, { id: '200000000000000009', type: 0, allow: SEND, deny: '0' }] },
            { id: GATE, name: 'verify' }, { id: NEWER, name: 'raid-chat' }],
    });
    guild.verificationLevel = 3;
    const db = fakeSettingsDb({
        quarantine_config: { key: ['guild_id'], rows: [{ guild_id: G, is_enabled: 1, quarantine_role_id: HELD }] },
        moderation_config: { key: ['guild_id'], rows: [{ guild_id: G, muted_role_id: MUTED, protected_role_ids: null }] },
        verify_config: { key: ['guild_id'], rows: [{ guild_id: G, enabled: 1, gate_channel_id: GATE, unverified_role_id: HELD, verified_role_id: null, mode: 'captcha' }] },
        guild_streamer_blocklist: { key: ['id'], unique: [['guild_id', 'platform', 'username']], rows: [{ id: 7, guild_id: G, platform: 'twitch', username: 'since' }] },
        quarantined_users: { key: ['guild_id', 'user_id'], rows: [{ guild_id: G, user_id: BEN, previous_roles: JSON.stringify(['200000000000000005']) }] },
        lockdowns: { key: ['id'], rows: [{ id: 1, guild_id: G, channel_id: CHAT }] },
        server_backups: madeOn('2026-10-04'),
    });
    const snapshot = {
        version: 5,
        discord: {
            roles: [{ id: MOD, name: 'Mod', position: 2, permissions: '0' }, { id: '200000000000000005', name: 'Regular', position: 1, permissions: '0' }],
            channels: [{ id: CHAT, name: 'chat', type: 0, position: 0, permissionOverwrites: [{ id: G, type: 0, allow: SEND, deny: '0' }, { id: CARA, type: 1, allow: VIEW, deny: '0' }] }],
            memberRoles: { '200000000000000005': [ANA, BEN] }, settings: { verificationLevel: 1 },
        },
        botConfig: {
            quarantine_config: [{ guild_id: G, is_enabled: 0, quarantine_role_id: null }], moderation_config: [{ guild_id: G, muted_role_id: '200000000000000077', protected_role_ids: `["${MOD}"]` }],
            verify_config: [{ guild_id: G, enabled: 1, gate_channel_id: '300000000000000077', unverified_role_id: null, verified_role_id: null, mode: 'button' }],
            guild_streamer_blocklist: [{ id: 1, guild_id: G, platform: 'twitch', username: 'then' }, { id: 2, guild_id: G, platform: 'kick', username: 'then' }],
        },
    };
    return { guild, db, snapshot };
}

test('a protection with a choice for its switch stays on too: the backup says off, the server chose something since', async () => {
    const db = fakeSettingsDb({
        phishing_config: { key: ['guild_id'], rows: [{ guild_id: G, enabled: 1, discord_marks_explicit: 'delete', discord_marks_gore: 'off', discord_marks_self_harm: 'alert' }] },
        link_policy_config: { key: ['guild_id'], rows: [{ guild_id: G, enabled: 0, rickroll_enabled: 1, unknown_action: 'delete' }] },
    });
    await restoreSettings(db, G, 'phishing_config', [{ guild_id: G, enabled: 1, discord_marks_explicit: 'off', discord_marks_gore: 'alert', discord_marks_self_harm: 'delete' }], { replace: true });
    await restoreSettings(db, G, 'link_policy_config', [{ guild_id: G, enabled: 0, rickroll_enabled: 0, unknown_action: 'review' }], { replace: true });
    assert.deepEqual(db.rows('phishing_config'), [{ guild_id: G, enabled: 1, discord_marks_explicit: 'delete', discord_marks_gore: 'alert', discord_marks_self_harm: 'delete' }], 'off lifts nothing; another choice is the backup\'s');
    assert.deepEqual(db.rows('link_policy_config'), [{ guild_id: G, enabled: 0, rickroll_enabled: 1, unknown_action: 'review' }]);
});

test('nobody is let out: roles, channels and denies that hold people back stay, also with "also remove"', async () => {
    const { guild, db, snapshot } = troubled();
    const { run } = await restore(guild, db, snapshot, { removeExtras: true });
    assert.deepEqual(guild.orderedRoleNames().sort(), ['Mod', 'Muted', 'Quarantine', 'Regular'], 'only the role nothing hangs on is removed');
    assert.deepEqual(guild.childrenOf(null).sort(), ['chat', 'verify']);
    const chat = Object.fromEntries([...guild.channels.cache.get(CHAT).permissionOverwrites.cache.values()].map(o => [o.id, [String(o.allow.bitfield), String(o.deny.bitfield)]]));
    assert.deepEqual(chat, { [G]: ['0', SEND], [HELD]: ['0', VIEW], [MUTED]: ['0', SEND], [CARA]: ['0', VIEW] }, 'locked, muted, in quarantine and shut out as before; Ana\'s own access is gone');
    assert.equal(guild.verificationLevel, 3);
    // Ben is in quarantine: his roles wait for the release, and name the role that was made again.
    const regular = guild.roleByName('Regular').id;
    assert.deepEqual([ANA, BEN].map(id => guild.members.cache.get(id).roles.cache.has(regular)), [true, false]);
    assert.deepEqual(JSON.parse(db.rows('quarantined_users')[0].previous_roles), [regular]);
    // The settings go on naming the roles and the channel that are in use.
    assert.deepEqual([db.rows('quarantine_config')[0].is_enabled, db.rows('quarantine_config')[0].quarantine_role_id], [1, HELD]);
    assert.deepEqual([db.rows('moderation_config')[0].muted_role_id, db.rows('moderation_config')[0].protected_role_ids], [MUTED, `["${MOD}"]`]);
    assert.deepEqual([db.rows('verify_config')[0].gate_channel_id, db.rows('verify_config')[0].unverified_role_id, db.rows('verify_config')[0].mode], [GATE, HELD, 'button']);
    assert.equal(run.failed.length, 0);
});

test('without "also remove" a lock, a mute and a deny for one person are not lifted either', async () => {
    const { guild, db, snapshot } = troubled();
    await restore(guild, db, snapshot);
    const at = (id) => guild.channels.cache.get(CHAT).permissionOverwrites.cache.get(id);
    assert.deepEqual([G, CARA, HELD].map(id => [String(at(id).allow.bitfield), String(at(id).deny.bitfield)]), [['0', SEND], ['0', VIEW], ['0', VIEW]]);
    assert.equal(guild.roleByName('Raider').name, 'Raider');
});

test('somebody who rejoins gets the roles of a restored backup back, but not out of quarantine and not after the time chosen', async () => {
    const got = async ({ quarantined = [], until = '2099-01-01' } = {}) => {
        const given = [];
        const changed = [];
        const guild = { id: G, name: 'Test', roles: { cache: new Map([[MOD, { id: MOD }]]) } };
        const member = { id: ANA, guild, user: { username: 'ana' }, roles: { add: async (roles) => given.push(...roles.map(r => r.id)) }, setNickname: async (n) => given.push(n) };
        await giveRolesBack(member, { execute: async (sql, p) => {
            if (/^UPDATE guild_settings/.test(sql)) { changed.push(p[0]); return [{}]; }
            if (/quarantined_users/.test(sql)) return [quarantined.includes(p[1]) ? [{ 1: 1 }] : []];
            return [[{ list: JSON.stringify([{ userId: BEN, roles: [HELD] }, { userId: ANA, nickname: 'Annie', roles: [MOD, '200000000000000099'] }]), until }]];
        } });
        return [given, changed];
    };
    assert.deepEqual(await got(), [[MOD, 'Annie'], []], 'a role that is gone is skipped');
    assert.deepEqual(await got({ quarantined: [ANA] }), [[], []]);
    assert.deepEqual(await got({ until: '2026-12-01' }), [[], [G]], 'the list is emptied when its time is over');
});

test('the preview says what is added and what stays, and changes nothing', async () => {
    const { guild, db, snapshot } = troubled();
    const { summary } = await previewRestore({ guild, backupRow: backupRow(snapshot), options: { removeExtras: true }, deps: deps(db) });
    assert.deepEqual(summary.protection.sort(), [
        '1 member is in quarantine and gets no roles back before the release.',
        'Blocked streamers: 2 entries are added from the backup, 1 newer one stays.',
        'Discord\'s verification level for this server is stricter now than in the backup, and stays so.',
        'In 1 channel a mute, a lock or a deny for one person stays.',
        'Moderation: 1 entry is added from the backup.',
        'Not in the backup, but needed for mutes, quarantine, verification or flags, and therefore kept: role "Quarantine", role "Muted", #verify.',
        'On now but off in the backup, so it stays on: quarantine.',
    ]);
    assert.deepEqual(summary.remove, ['Delete #raid-chat (not in the backup)', 'Delete role "Raider" (not in the backup)']);
    assert.ok(!summary.update.some(l => /verificationLevel/.test(l)), summary.update.join('\n'));
    assert.equal(guild.calls.length, 0);
    assert.equal(db.rows('guild_streamer_blocklist').length, 1);
});
