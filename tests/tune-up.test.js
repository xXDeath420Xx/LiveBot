// Server tune-up (core/tune-up): findings with evidence, build layouts, apply + undo round trips, weekly re-scan.
// Ids are made up (100000000000000xxx); nothing here talks to Discord or a database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findings, notes, permsForEntry, usageByRole, activityWindowDays, newFindings, findingKeys, P, DAY_MS } from '../core/tune-up/tune-up-logic.js';
import { layouts, buildPlan, markExisting, cleanAnswers, normName } from '../core/tune-up/build-layouts.js';
import { applyOne, undoOne, applyFindings, undoRun, exactOverwrite, undoPermissions, blockingRun } from '../core/tune-up/tune-up-apply.js';
import { settingsFrom, isDue, checkGuild } from '../core/tune-up/tune-up-watch.js';

const G = '100000000000000001';
const NOW = Date.UTC(2026, 11, 28);
const OLD = NOW - 400 * DAY_MS;
const id = (n) => `1000000000000001${String(n).padStart(2, '0')}`;

function model(over = {}) {
    return {
        guildId: G, name: 'Test server', ownerId: id(99), memberCount: 120, community: false, membersComplete: true,
        everyone: { id: G, permissions: (P.ViewChannel | P.SendMessages).toString() },
        bot: { id: id(98), topPosition: 50, perms: P.Administrator.toString() },
        roles: [{ id: G, name: '@everyone', position: 0, permissions: '0', managed: false, members: 120, createdAt: OLD }],
        channels: [
            { id: id(1), name: 'Chat', type: 4, parentId: null, position: 0, createdAt: OLD, overwrites: [] },
            { id: id(2), name: 'general', type: 0, parentId: id(1), position: 0, createdAt: OLD, overwrites: [] },
            { id: id(3), name: 'old-memes', type: 0, parentId: id(1), position: 1, createdAt: OLD, overwrites: [] },
        ],
        settings: { verificationLevel: 1, explicitContentFilter: 2, defaultMessageNotifications: 1 },
        welcomeScreen: null, automod: null, audit: { available: true, days: 45, byRole: {} },
        ...over,
    };
}
const evidence = (counts = { [id(2)]: 500 }, over = {}) => ({ activity: { windowDays: 90, counts: new Map(Object.entries(counts)) }, referenced: new Set(), now: NOW, ...over });
const kinds = (list) => list.map(f => f.kind);

test('a channel with no messages in 90 days is suggested for the archive, with its evidence', () => {
    const list = findings(model(), evidence());
    const f = list.find(x => x.kind === 'archive_channel');
    assert.equal(f.target.id, id(3));
    assert.ok(f.evidence[0].includes('0 messages in the last 90 days'));
    assert.equal(f.before.parentId, id(1));
    assert.ok(/^[0-9a-f]{12}$/.test(f.fp));
    assert.ok(!list.some(x => x.kind === 'archive_channel' && x.target.id === id(2)), 'the busy channel is not suggested');
});

test('channels the bot settings use, system channels and new channels are never archived', () => {
    const m = model({ settings: { ...model().settings, rulesChannelId: id(3) } });
    assert.ok(!findings(m, evidence()).some(f => f.kind === 'archive_channel'));
    assert.ok(!findings(model(), evidence(undefined, { referenced: new Set([id(3)]) })).some(f => f.kind === 'archive_channel'));
    const fresh = model(); fresh.channels[2].createdAt = NOW - 5 * DAY_MS;
    assert.ok(!findings(fresh, evidence()).some(f => f.kind === 'archive_channel'));
});

test('too little tracking: no channel is called silent, and a note says why', () => {
    assert.equal(activityWindowDays(NOW - 10 * DAY_MS, NOW), 0);
    assert.equal(activityWindowDays(NOW - 45 * DAY_MS, NOW), 45);
    assert.equal(activityWindowDays(NOW - 300 * DAY_MS, NOW), 90);
    const ev = { activity: { windowDays: 0, counts: new Map() }, referenced: new Set(), now: NOW };
    assert.ok(!findings(model(), ev).some(f => f.kind === 'archive_channel'));
    assert.ok(notes(model(), ev).some(n => n.kind === 'no_activity'));
});

test('empty roles: suggested only when nothing uses them and the member list is complete', () => {
    const r = { id: id(10), name: 'Old event', position: 3, permissions: '0', managed: false, members: 0, createdAt: OLD };
    assert.ok(findings(model({ roles: [...model().roles, r] }), evidence()).some(f => f.kind === 'delete_role'));
    assert.ok(!findings(model({ roles: [...model().roles, r], membersComplete: false }), evidence()).some(f => f.kind === 'delete_role'));
    assert.ok(!findings(model({ roles: [...model().roles, { ...r, special: true }] }), evidence()).some(f => f.kind === 'delete_role'), 'booster / linked roles fill themselves');
    const used = model({ roles: [...model().roles, r] });
    used.channels[1].overwrites = [{ id: id(10), type: 0, allow: '0', deny: P.SendMessages.toString() }];
    assert.ok(!findings(used, evidence()).some(f => f.kind === 'delete_role'), 'a role used in a channel overwrite (a mute role) is kept');
    const above = findings(model({ roles: [...model().roles, { ...r, position: 60 }] }), evidence()).find(f => f.kind === 'delete_role');
    assert.match(above.blocked, /above the bot/);
});

test('@everyone powers and pings', () => {
    const m = model({ everyone: { id: G, permissions: (P.ViewChannel | P.MentionEveryone | P.BanMembers).toString() } });
    const list = findings(m, evidence());
    const pow = list.find(f => f.kind === 'everyone_powers');
    assert.ok(pow.ownerOnly);
    assert.equal(BigInt(pow.after.permissions) & P.BanMembers, 0n);
    assert.ok(list.some(f => f.kind === 'everyone_mentions'));
});

test('audit log entries map to the permission they needed', () => {
    assert.deepEqual(permsForEntry({ action: 22 }), ['BanMembers']);
    assert.deepEqual(permsForEntry({ action: 24, changes: [{ key: 'communication_disabled_until' }, { key: 'nick' }] }).sort(), ['ManageNicknames', 'ModerateMembers']);
    assert.deepEqual(permsForEntry({ action: 110 }), [], 'making a thread needs no staff power');
    const usage = usageByRole([{ executorId: id(50), action: 72 }, { executorId: id(50), action: 72 }, { executorId: id(51), action: 22 }, { executorId: id(60), action: 22 }],
        new Map([[id(50), new Set([id(20)])], [id(51), new Set([id(20)])], [id(60), new Set([id(20)])]]), [id(20)], new Set([id(60)]));
    assert.deepEqual(usage[id(20)], { ManageMessages: 2, BanMembers: 1 }, 'bots are not counted');
});

test('an Administrator role is offered what it had plus what its members used, owner only, never pre-ticked', () => {
    const admin = { id: id(20), name: 'Mods', position: 10, permissions: (P.Administrator | P.KickMembers).toString(), managed: false, members: 3, createdAt: OLD };
    const f = findings(model({ roles: [...model().roles, admin], audit: { available: true, days: 45, byRole: { [id(20)]: { BanMembers: 4 } } } }), evidence()).find(x => x.kind === 'admin_role');
    assert.equal(f.ownerOnly, true);
    assert.equal(f.recommended, false);
    const after = BigInt(f.after.permissions);
    assert.equal(after & P.Administrator, 0n);
    assert.equal(after & P.KickMembers, P.KickMembers);
    assert.equal(after & P.BanMembers, P.BanMembers);
    assert.ok(f.evidence.some(e => e.includes('Ban members (4)')));
    assert.ok(!findings(model({ roles: [...model().roles, admin], audit: { available: false } }), evidence()).some(x => x.kind === 'admin_role'), 'no audit log, no guess');
});

test('server settings, AutoMod and the welcome screen', () => {
    const m = model({ settings: { verificationLevel: 0, explicitContentFilter: 0, defaultMessageNotifications: 0 }, automod: [], community: true, welcomeScreen: { enabled: false, channels: [] } });
    const k = kinds(findings(m, evidence()));
    for (const want of ['verification_level', 'content_filter', 'default_notifications', 'automod_mentions', 'automod_spam', 'automod_slurs', 'welcome_screen']) assert.ok(k.includes(want), want);
    const ws = findings(m, evidence()).find(f => f.kind === 'welcome_screen');
    assert.deepEqual(ws.after.channels.map(c => c.channelId), [id(2)], 'only channels with messages are offered');
    assert.ok(!kinds(findings(model({ automod: [{ triggerType: 3 }, { triggerType: 4 }, { triggerType: 5 }] }), evidence())).some(x => x.startsWith('automod')));
});

test('loose channels are grouped into a home; empty categories are offered for deletion', () => {
    const m = model();
    m.channels.push({ id: id(30), name: 'a', type: 0, parentId: null, position: 5, createdAt: OLD, overwrites: [] },
        { id: id(31), name: 'b', type: 0, parentId: null, position: 6, createdAt: OLD, overwrites: [] },
        { id: id(32), name: 'Talk', type: 2, parentId: null, position: 7, createdAt: OLD, overwrites: [] },
        { id: id(33), name: 'Empty', type: 4, parentId: null, position: 8, createdAt: OLD, overwrites: [] });
    const list = findings(m, evidence({ [id(2)]: 1, [id(3)]: 1, [id(30)]: 1, [id(31)]: 1 }));
    const sort = list.filter(f => f.kind === 'sort_channels');
    assert.deepEqual(sort.map(f => f.params.categoryName).sort(), ['Chat', 'Voice']);
    assert.equal(sort.find(f => f.params.categoryName === 'Chat').params.categoryId, id(1), 'an existing Chat category is reused');
    assert.ok(list.some(f => f.kind === 'delete_category' && f.target.id === id(33)));
});

test('weekly re-scan reports only what is new', () => {
    const list = findings(model(), evidence());
    assert.equal(newFindings(list, findingKeys(list)).length, 0);
    assert.equal(newFindings(list, []).length, list.length);
    assert.equal(settingsFrom(null).weekly, false, 'off by default');
    assert.equal(isDue({ weekly: false }, NOW), false);
    assert.equal(isDue({ weekly: true, lastScanAt: new Date(NOW - 8 * DAY_MS).toISOString() }, NOW), true);
    assert.equal(isDue({ weekly: true, lastScanAt: new Date(NOW - 2 * DAY_MS).toISOString() }, NOW), false);
});

// ── build ──────────────────────────────────────────────────────────────────

test('answers give up to three distinct layouts; staff roles never get Administrator', () => {
    const { layouts: list } = layouts({ purpose: 'streamer', size: 'medium', voice: 'some', extras: ['rules', 'stream_alerts', 'self_roles'] });
    assert.ok(list.length >= 2 && list.length <= 3);
    assert.equal(new Set(list.map(l => l.key)).size, list.length);
    for (const l of list) for (const r of l.roles) assert.equal(BigInt(r.permissions) & P.Administrator, 0n);
    assert.ok(list[1].roles.some(r => r.name === 'Live pings'));
    assert.deepEqual(cleanAnswers({ purpose: 'nope', extras: ['rules', 'bogus'] }).extras, ['rules']);
});

test('build makes only what is missing and leaves out what was unticked', () => {
    const { layouts: list } = layouts({ purpose: 'gaming', size: 'small', voice: 'lots', extras: ['rules'] });
    const l = list[0];
    const existing = { channels: [{ id: id(1), name: 'Chat', type: 4 }, { id: id(2), name: '💬・General', type: 0, parentId: id(1) }], roles: [{ id: id(5), name: 'moderator' }] };
    assert.equal(normName('💬・General'), 'general');
    const marked = markExisting(l, existing);
    assert.equal(marked.categories.find(c => c.name === 'Chat').existingId, id(1));
    const plan = buildPlan(l, existing, ['ch:voice:lounge']);
    assert.ok(!plan.create.some(s => s.name === 'general'), 'general already exists');
    assert.ok(!plan.create.some(s => s.type === 'role' && s.name === 'Moderator'), 'Moderator already exists');
    assert.ok(!plan.create.some(s => s.name === 'Lounge'), 'unticked');
    assert.deepEqual(plan.existingRoles, [{ key: 'moderator', id: id(5) }]);
    const order = plan.create.map(s => s.type);
    assert.ok(order.lastIndexOf('role') < Math.max(order.indexOf('category'), 0) || !order.includes('role'));
});

// ── apply and undo against a fake server ───────────────────────────────────

class Coll extends Map {
    find(fn) { for (const v of this.values()) if (fn(v)) return v; return undefined; }
    filter(fn) { const c = new Coll(); for (const [k, v] of this) if (fn(v)) c.set(k, v); return c; }
    some(fn) { for (const v of this.values()) if (fn(v)) return true; return false; }
}
const bitsObj = (b) => ({ bitfield: BigInt(b) });
function fakeGuild() {
    const g = { id: G, features: [], verificationLevel: 0, explicitContentFilter: 0, defaultMessageNotifications: 0, rulesChannelId: null };
    g.roles = { cache: new Coll() };
    g.channels = { cache: new Coll() };
    let seq = 200;
    const role = (rid, name, perms, members = 0) => {
        const r = { id: rid, name, color: 0, hoist: false, mentionable: false, position: 2, icon: null, unicodeEmoji: null, permissions: bitsObj(perms), members: { size: members } };
        r.setPermissions = async (p) => { r.permissions = bitsObj(p); };
        r.delete = async () => { g.roles.cache.delete(rid); };
        g.roles.cache.set(rid, r);
        return r;
    };
    g.roles.everyone = role(G, '@everyone', P.ViewChannel | P.SendMessages | P.MentionEveryone, 10);
    g.roles.create = async (d) => role(id(seq++), d.name, d.permissions ?? 0n);
    const channel = (cid, name, type, parentId = null) => {
        const ows = new Coll();
        const c = { id: cid, name, type, parentId, position: 1, lastMessageId: null, permissionOverwrites: { cache: ows } };
        c.edit = async (d) => { if ('parent' in d) c.parentId = d.parent ?? null; };
        c.setPosition = async (p) => { c.position = p; };
        c.delete = async () => { g.channels.cache.delete(cid); };
        c.permissionOverwrites.edit = async (oid, opts) => {
            const cur = ows.get(oid) || { id: oid, allow: bitsObj(0), deny: bitsObj(0) };
            let a = cur.allow.bitfield, d = cur.deny.bitfield;
            for (const [k, v] of Object.entries(opts)) { const bit = P[k] ?? (k === 'SendMessagesInThreads' ? 1n << 38n : k === 'CreatePublicThreads' ? 1n << 35n : k === 'CreatePrivateThreads' ? 1n << 36n : null); if (bit == null) continue;
                a &= ~bit; d &= ~bit; if (v === true) a |= bit; if (v === false) d |= bit; }
            ows.set(oid, { id: oid, allow: bitsObj(a), deny: bitsObj(d) });
        };
        c.permissionOverwrites.delete = async (oid) => { ows.delete(oid); };
        g.channels.cache.set(cid, c);
        return c;
    };
    g.channels.create = async (d) => channel(id(seq++), d.name, d.type, d.parent ?? null);
    g.setVerificationLevel = async (v) => { g.verificationLevel = v; };
    g._role = role; g._channel = channel;
    return g;
}

test('archive and undo: the channel goes back to its category and its @everyone overwrite is exactly as before', async () => {
    const g = fakeGuild();
    g._channel(id(1), 'Chat', 4);
    const c = g._channel(id(3), 'old-memes', 0, id(1));
    await c.permissionOverwrites.edit(G, { AddReactions: false });
    const before = { ...c.permissionOverwrites.cache.get(G) };
    const ctx = { items: [], categories: new Map() };
    const undo = await applyOne(g, { kind: 'archive_channel', params: { channelId: id(3), archiveCategoryId: null, archiveName: 'Archive' } }, ctx);
    const arch = g.channels.cache.find(x => x.name === 'Archive');
    assert.equal(c.parentId, arch.id);
    assert.equal(c.permissionOverwrites.cache.get(G).deny.bitfield & P.SendMessages, P.SendMessages);
    assert.equal(ctx.items[0].kind, 'create_category', 'the archive category it made is recorded for undo');
    assert.equal((await undoOne(g, { kind: 'archive_channel', undo })).status, 'undone');
    assert.equal(c.parentId, id(1));
    assert.equal(c.permissionOverwrites.cache.get(G).deny.bitfield, before.deny.bitfield);
    assert.equal((await undoOne(g, ctx.items[0])).status, 'undone', 'the now-empty archive category is removed');
    assert.ok(!g.channels.cache.find(x => x.name === 'Archive'));
});

test('permission undo gives back only what the run took, keeping later changes', async () => {
    const g = fakeGuild();
    const undo = await applyOne(g, { kind: 'everyone_mentions', params: { remove: ['MentionEveryone'] } }, { items: [], categories: new Map() });
    assert.equal(g.roles.everyone.permissions.bitfield & P.MentionEveryone, 0n);
    await g.roles.everyone.setPermissions(g.roles.everyone.permissions.bitfield | P.AddReactions);   // someone changed it later
    await undoOne(g, { kind: 'everyone_mentions', undo });
    const now = g.roles.everyone.permissions.bitfield;
    assert.equal(now & P.MentionEveryone, P.MentionEveryone);
    assert.equal(now & P.AddReactions, P.AddReactions, 'the later change survives');
    assert.equal(undoPermissions(P.Administrator | P.BanMembers, P.Administrator, P.BanMembers), P.Administrator.toString());
    const ex = exactOverwrite(P.ViewChannel.toString(), P.SendMessages.toString());
    assert.equal(ex.ViewChannel, true); assert.equal(ex.SendMessages, false); assert.equal(ex.BanMembers, null);
});

test('a deleted empty role is made again by undo', async () => {
    const g = fakeGuild();
    g._role(id(10), 'Old event', P.AddReactions);
    const undo = await applyOne(g, { kind: 'delete_role', params: { roleId: id(10) } }, { items: [], categories: new Map() });
    assert.ok(!g.roles.cache.has(id(10)));
    const r = await undoOne(g, { kind: 'delete_role', undo });
    assert.equal(r.status, 'undone');
    assert.ok(g.roles.cache.find(x => x.name === 'Old event'));
});

test('undo gives a deleted role its picture back, or says that it is gone', async (t) => {
    const asked = [], made = [];
    let answer = () => new Response('the picture');
    t.mock.method(globalThis, 'fetch', async (url) => { asked.push(url); return answer(); });
    const hash = 'ab'.repeat(16);
    const run = async (icon, unicodeEmoji = null) => {
        const g = fakeGuild();
        const create = g.roles.create;
        g.roles.create = async (d) => { made.push(d); return create(d); };
        Object.assign(g._role(id(10), 'Old event', P.AddReactions), { icon, unicodeEmoji });
        const params = { roleId: id(10) };
        const undo = await applyOne(g, { kind: 'delete_role', params }, { items: [], categories: new Map() });
        return (await undoOne(g, { kind: 'delete_role', params, undo })).note;
    };
    assert.doesNotMatch(await run(hash), /picture/);
    assert.deepEqual(asked, [`https://cdn.discordapp.com/role-icons/${id(10)}/${hash}.png?size=256`]);
    assert.ok(Buffer.isBuffer(made[0].icon) && made[0].icon.toString() === 'the picture', 'the picture itself: a name would be looked for among our files');
    answer = () => new Response('', { status: 404 });
    assert.match(await run(hash), /without its picture$/);
    assert.match(await run('../../package.json'), /without its picture$/);
    assert.doesNotMatch(await run(null, '\u{1F389}'), /picture/);
    assert.deepEqual(made.slice(1).map((d) => [d.icon, d.unicodeEmoji]), [[undefined, undefined], [undefined, undefined], [undefined, '\u{1F389}']]);
    assert.equal(asked.length, 2, 'only a name that Discord gives is asked for');
});

function fakeDb() {
    const runs = [];
    return {
        runs,
        async execute(sql, params) {
            if (sql.startsWith('INSERT INTO server_tuneup_runs')) { runs.push({ id: runs.length + 1, guild_id: params[0], kind: params[1], created_by: params[2], backup_id: params[3], items: params[4], summary: params[5], undone_at: null }); return [{ insertId: runs.length }]; }
            if (sql.startsWith('UPDATE server_tuneup_runs SET undone_at')) { const r = runs.find(x => x.id === params[1] && !x.undone_at); if (r) r.undone_at = new Date(); return [{ affectedRows: r ? 1 : 0 }]; }
            if (sql.startsWith('UPDATE server_tuneup_runs SET undo_items')) { runs.find(x => x.id === params[1]).undo_items = params[0]; return [{}]; }
            return [{}];
        },
        async query(sql, params) {
            if (sql.includes('WHERE id = ? AND guild_id = ?')) return [[runs.find(r => r.id === params[0])].filter(Boolean)];
            if (sql.includes('id > ?')) return [runs.filter(r => r.id > params[1] && !r.undone_at)];
            return [[]];
        },
    };
}

test('apply: backup first, stale or owner-only findings skipped, and the run undoes', async () => {
    const g = fakeGuild();
    const f = { id: 'verification_level:verification', fp: 'aaaaaaaaaaaa', kind: 'verification_level', title: 'Require a verified email', params: { value: 1 }, ownerOnly: false };
    const owner = { id: 'everyone_powers:x', fp: 'bbbbbbbbbbbb', kind: 'everyone_powers', title: 'powers', params: { remove: ['MentionEveryone'] }, ownerOnly: true };
    const db = fakeDb();
    let backups = 0;
    const r = await applyFindings(g, { db, scanFn: async () => ({ findings: [f, owner] }), backupFn: async () => ++backups,
        selected: [{ id: f.id, fp: f.fp }, { id: owner.id, fp: owner.fp }, { id: 'gone:1', fp: 'x' }], by: id(70), byOwner: false });
    assert.equal(backups, 1);
    assert.equal(g.verificationLevel, 1);
    assert.equal(r.items.find(i => i.id === owner.id).status, 'skipped');
    assert.equal(r.items.find(i => i.id === 'gone:1').status, 'skipped');
    const stale = await applyFindings(g, { db, scanFn: async () => ({ findings: [f] }), backupFn: async () => ++backups, selected: [{ id: f.id, fp: 'changed00000' }] });
    assert.equal(stale.runId, null, 'a finding that changed after the admin looked is not applied');
    assert.equal(backups, 1, 'and no backup is taken for nothing');
    const u = await undoRun(g, { db, runId: r.runId, by: id(70) });
    assert.equal(u.results[0].status, 'undone');
    assert.equal(g.verificationLevel, 0);
    await assert.rejects(undoRun(g, { db, runId: r.runId }), /already undone/);
});

test('apply stops before any change when the backup fails', async () => {
    const g = fakeGuild();
    const f = { id: 'verification_level:verification', fp: 'aaaaaaaaaaaa', kind: 'verification_level', title: 't', params: { value: 1 } };
    await assert.rejects(applyFindings(g, { db: fakeDb(), scanFn: async () => ({ findings: [f] }), backupFn: async () => { throw new Error('disk'); }, selected: [{ id: f.id, fp: f.fp }] }), /nothing was changed/);
    assert.equal(g.verificationLevel, 0);
});

test('undo waits for a newer run that changed the same thing', () => {
    const run = { id: 1, items: [{ status: 'applied', kind: 'admin_role', undo: { roleId: id(20) } }] };
    const newer = [{ id: 2, undoneAt: null, items: [{ status: 'applied', kind: 'admin_role', undo: { roleId: id(20) } }] }];
    assert.equal(blockingRun(run, newer).id, 2);
    assert.equal(blockingRun(run, [{ ...newer[0], undoneAt: new Date() }]), null);
    assert.equal(blockingRun(run, [{ id: 3, undoneAt: null, items: [{ status: 'applied', kind: 'verification_level', undo: { value: 0 } }] }]), null);
});

test('the weekly check never changes anything and posts only new suggestions', async () => {
    const stored = { weekly: true, channelId: null, lastKeys: ['archive_channel:1'], lastScanAt: null };
    const writes = [];
    const db = {
        async execute(sql, params) { if (sql.startsWith('SELECT config')) return [[{ config: JSON.stringify(stored) }]]; writes.push(JSON.parse(params[2])); return [{}]; },
    };
    const g = { id: G, channels: { cache: new Map() } };
    const res = await checkGuild(g, { db, now: NOW, scanFn: async () => ({ findings: [{ id: 'archive_channel:1', title: 'a' }] }) });
    assert.equal(res.posted, false);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].lastKeys, ['archive_channel:1']);
});
