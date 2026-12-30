import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { AuditLogEvent } from 'discord.js';
import pool from '../utils/db.js';

/*
 * Anti-nuke counted what somebody deletes, not the hundreds of channels or roles an attacker creates. They have their own
 * limits now, far above setting up a server by hand. In servers that had anti-nuke before, reaching one only alerts until an
 * admin chooses more, so nobody loses their roles by a rule nobody there has seen.
 */
const G = '100000000000000801';
const OWNER = '200000000000000801';
const RAIDER = '200000000000000802';
const TRUSTED = '200000000000000803';
const OUR_BOT = '900000000000000801';
const OUR_OTHER_BOT = '900000000000000802';
let row;             // anti_nuke_config
const realExecute = pool.execute;
const realQuery = pool.query;
async function answer(sql, args = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/FROM anti_nuke_config/.test(q)) return [row ? [row] : []];
    if (/FROM anti_nuke_whitelist/.test(q)) return [args[1] === TRUSTED ? [{ 1: 1 }] : []];
    if (/FROM custom_bots/.test(q)) return [[{ bot_id: OUR_OTHER_BOT, client_id: null }]];
    return /^SELECT/i.test(q) ? [[]] : [{ affectedRows: 0 }];
}
pool.execute = answer;
pool.query = answer;
const { default: AntiNukeManager } = await import('../core/anti-nuke-manager.js');
const { thresholdsFrom, forCreations, effectiveConfig } = await import('../core/anti-nuke-logic.js');
const { antiNukeChanges } = await import('../core/anti-nuke-settings.js');
const { default: auditEvent } = await import('../events/guildAuditLogEntryCreate.js');
const { default: migration } = await import('../migrations/651_anti_nuke_creations.js');
const managers = [];
after(async () => { for (const m of managers) m.stop(); pool.execute = realExecute; pool.query = realQuery; await pool.end().catch(() => {}); });
beforeEach(() => { row = { enabled: 1, action_on_trigger: 'strip', create_action: 'same', lockdown_on_trigger: 0, notify_owner: 1, max_channel_creates: 50, max_role_creates: 50 }; });

function server() {
    const removed = [];
    const admin = { id: '300000000000000801', name: 'Admin', position: 5, permissions: { bitfield: 8n } };
    const member = { id: RAIDER, roles: { cache: new Map([[admin.id, admin]]), highest: admin, remove: async (id) => { removed.push(id); } } };
    const me = { id: OUR_BOT, roles: { highest: { position: 10 } }, permissions: { has: () => true } };
    const client = { user: { id: OUR_BOT }, isDefaultBot: false, guilds: { cache: new Map() }, users: { fetch: async (id) => ({ id, tag: 'x' }) } };
    const guild = { id: G, name: 'Test', ownerId: OWNER, client, members: { me, fetch: async () => member }, channels: { fetch: async () => null, cache: new Map() }, fetchOwner: async () => null };
    const manager = new AntiNukeManager(client);
    managers.push(manager);
    manager._holdForTest = async () => false;
    manager.alerts = [];
    manager._sendAlert = async (g, executor, what, count, config, outcome) => { manager.alerts.push({ who: executor.id, what, count, action: config.action_on_trigger, outcome }); };
    client.antiNukeManager = manager;
    /** The audit log says that `who` created `n` channels (or roles). */
    const creates = async (who, n, action = AuditLogEvent.ChannelCreate) => {
        for (let i = 0; i < n; i++) await auditEvent.execute({ action, executor: { id: who, tag: 'x' }, executorId: who, target: { id: String(i) }, targetId: String(i), changes: [] }, guild);
    };
    return { guild, manager, removed, creates };
}

test('setting up a server by hand stays far below the limit; the 50th channel gets the response the server chose', async () => {
    const { manager, removed, creates } = server();
    await creates(RAIDER, 49);
    assert.equal(manager.alerts.length, 0);
    await creates(RAIDER, 1);
    assert.deepEqual(removed, ['300000000000000801']);
    assert.deepEqual(manager.alerts.map((a) => [a.what, a.count, a.action]), [['channel creation', 50, 'strip']]);
});

test('roles have a limit of their own', async () => {
    row.max_role_creates = 5;
    const { manager, creates } = server();
    await creates(RAIDER, 4, AuditLogEvent.RoleCreate);
    await creates(RAIDER, 10);
    assert.equal(manager.alerts.length, 0);
    await creates(RAIDER, 1, AuditLogEvent.RoleCreate);
    assert.deepEqual(manager.alerts.map((a) => [a.what, a.count]), [['role creation', 5]]);
});

test('the highest limits the page takes are reached too', async () => {
    Object.assign(row, { max_channel_creates: 500, max_role_creates: 250 });
    const { manager, creates } = server();
    await creates(RAIDER, 499);
    await creates(RAIDER, 249, AuditLogEvent.RoleCreate);
    assert.equal(manager.alerts.length, 0);
    await creates(RAIDER, 1, AuditLogEvent.RoleCreate);
    manager.punishmentInProgress.clear();   // otherwise there are 10 seconds between two responses to one person
    await creates(RAIDER, 1);
    assert.deepEqual(manager.alerts.map((a) => [a.what, a.count]), [['role creation', 250], ['channel creation', 500]]);
});

test('a server that had anti-nuke before: only an alert, once, and no lockdown', async () => {
    row.create_action = 'alert';
    row.lockdown_on_trigger = 1;
    const { manager, removed, creates } = server();
    manager._lockdown = async () => { throw new Error('a lockdown nobody chose'); };
    await creates(RAIDER, 120);
    assert.deepEqual(removed, []);
    assert.equal(manager.alerts.length, 1, 'not one for every channel after the 50th');
    assert.match(manager.alerts[0].outcome.done.join(' '), /only alert here/);
    assert.match(manager.alerts[0].outcome.problems.join(' '), /When channels or roles are created in bulk/);
    assert.equal(manager.alerts[0].outcome.lockdown, null);
});

test('what the same person deletes meanwhile is still acted on at once', async () => {
    row.create_action = 'alert';
    const { guild, manager, removed, creates } = server();
    await creates(RAIDER, 60);
    for (let i = 0; i < 3; i++) await manager.trackChannelDelete(guild, {}, { id: RAIDER, tag: 'x' });
    assert.deepEqual(removed, ['300000000000000801']);
    assert.deepEqual(manager.alerts.map((a) => [a.what, a.action]), [['channel creation', 'alert'], ['channel deletion', 'strip']]);
});

test('never counted: this bot and our other bots (a restore, a layout, the setup wizard), the owner, the trusted list', async () => {
    const { manager, removed, creates } = server();
    for (const who of [OUR_BOT, OUR_OTHER_BOT, OWNER, TRUSTED]) await creates(who, 200);
    assert.equal(manager.alerts.length, 0);
    assert.deepEqual(removed, []);
    assert.equal(manager.getActionCount(G, OUR_OTHER_BOT, 'channelCreates'), 0);
});

test('without the new settings (before the migration, or a server we protect by default) it only alerts', () => {
    assert.equal(forCreations({ action_on_trigger: 'ban', lockdown_on_trigger: 1 }).action_on_trigger, 'alert');
    assert.equal(forCreations(effectiveConfig(null, { ownerId: '1', botOwnerId: '1' })).action_on_trigger, 'alert');
    assert.equal(forCreations({ action_on_trigger: 'ban', create_action: 'same' }).action_on_trigger, 'ban');
    const t = thresholdsFrom({ max_channel_creates: 501, max_role_creates: 250 });
    assert.deepEqual([t.channelCreates, t.roleCreates], [50, 250], 'Discord has 500 channels and 250 roles in a server at most');
});

test('a change of these settings is in the server log', () => {
    assert.deepEqual(antiNukeChanges({ enabled: 1, create_action: 'alert' }, { enabled: 1, create_action: 'same', max_channel_creates: 80 }),
        ['Channels created: 50 or more, now 80 or more', 'When channels or roles are created in bulk: only alert, now the same response']);
});

test('the migration: everybody who has a row only gets alerts, new servers the same response; a later choice is kept', async () => {
    const columns = new Set();
    const ran = [];
    const db = { query: async (sql, args) => {
        if (/information_schema/.test(sql)) return [columns.has(args[0]) ? [{ 1: 1 }] : []];
        ran.push(sql);
        const added = /ADD COLUMN (\w+)/.exec(sql);
        if (added) columns.add(added[1]);
        return [{}];
    } };
    await migration.up(db);
    assert.deepEqual(ran.slice(-2), [
        "ALTER TABLE anti_nuke_config ADD COLUMN create_action VARCHAR(10) NOT NULL DEFAULT 'alert'",
        "ALTER TABLE anti_nuke_config ALTER COLUMN create_action SET DEFAULT 'same'",
    ], 'the first fills the rows there are, the second is for new ones');
    ran.length = 0;
    await migration.up(db);
    assert.deepEqual(ran, ["ALTER TABLE anti_nuke_config ALTER COLUMN create_action SET DEFAULT 'same'"], 'a second run touches no row');
});
