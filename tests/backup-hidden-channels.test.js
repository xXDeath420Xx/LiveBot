import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeGuild } from './fixtures/fake-discord-guild.js';
import { fakeJobs } from './fixtures/fake-long-jobs.js';
import { fakeSettingsDb } from './fixtures/fake-settings-db.js';
import { createSnapshot, lastKnownCopies } from '../utils/backup-utils.js';
import { normalizeSnapshot, planRestore, readGuildState, startRestore, summarizePlan, setRunDir } from '../core/backup-restore.js';
import { compareBackup } from '../core/backup-compare.js';
import { backupFacts, backupGaps } from '../core/backup-facts.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/*
 * MKT-1: a backup never holds Discord's placeholder of a channel the bot cannot see, and a restore, a compare or a
 * re-order never acts on one, also with the copies made from 16 November to 29 December 2026 that do hold it.
 */

const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-hidden-'));
setRunDir(runDir);
process.on('exit', () => { try { fs.rmSync(runDir, { recursive: true, force: true }); } catch { /* best effort */ } });

const G = '100000000000000001';
const CAT = '300000000000000001'; const SECRET_CAT = '300000000000000002';
const GENERAL = '400000000000000001'; const STAFF = '400000000000000002'; const VAULT = '400000000000000003'; const INSIDE = '400000000000000004';
const MOD = '200000000000000001';
const VIEW = '1024';
const PLACEHOLDER = [{ id: G, type: 0, allow: '0', deny: VIEW }];
const real = [{ id: G, type: 0, allow: '0', deny: VIEW }, { id: MOD, type: 0, allow: VIEW, deny: '0' }];

const server = (channels) => {
    const g = fakeGuild({ id: G, roles: [{ id: MOD, name: 'Mod', position: 5 }], channels });
    for (const r of g.roles.cache.values()) r.members = new Map();
    return g;
};
async function* copies(...list) { for (const [createdAt, discord] of list) yield { createdAt, snapshot: { version: 5, discord } }; }
const row = (snapshot) => ({ id: 1, snapshot_name: 'Auto Weekly', snapshot_json: JSON.stringify(snapshot) });
const deps = { pool: fakeSettingsDb({ reaction_role_panels: { key: ['id'], rows: [] }, reaction_role_mappings: { key: ['id'], rows: [] } }), jobs: fakeJobs(), pace: 0, sleep: async () => {} };

test('a hidden channel is saved as the newest earlier backup that really had it, in the place it has now', async () => {
    const g = server([
        { id: CAT, name: 'Info', type: 4, position: 0 },
        { id: GENERAL, name: 'general', parentId: CAT, position: 0 },
        { id: STAFF, type: 0, parentId: CAT, position: 7, hidden: true },
        { id: VAULT, type: 2, parentId: null, position: 1, hidden: true },
    ]);
    const snap = await createSnapshot(g, { earlier: copies(
        ['2026-12-20T04:00:00Z', { categories: [], channels: [{ id: STAFF, name: '___hidden___', type: 0, permissionOverwrites: PLACEHOLDER }] }],
        ['2026-11-22T04:00:00Z', { categories: [], channels: [{ id: STAFF, name: 'staff', type: 0, parentId: null, position: 2, topic: 'Team only', permissionOverwrites: real }] }],
        ['2026-11-15T04:00:00Z', { categories: [], channels: [{ id: STAFF, name: 'older-name', type: 0, permissionOverwrites: [] }] }],
    ) });
    assert.deepEqual(snap.discord.channels.find(c => c.id === STAFF), {
        id: STAFF, name: 'staff', type: 0, parentId: CAT, position: 7, topic: 'Team only', permissionOverwrites: real, asOf: '2026-11-22T04:00:00.000Z',
    });
    assert.equal(snap.discord.channels.some(c => c.id === VAULT), false, 'a channel nobody ever saw is left out');
    assert.deepEqual(snap.discord.hiddenChannels, [{ id: VAULT, type: 2, parentId: null, position: 1 }]);
    assert.deepEqual(snap.meta.hidden, { lastKnown: 1, leftOut: 1 });
    assert.ok(!JSON.stringify(snap).includes('___hidden___'));
});

test('what was carried over keeps its own date the next time, and reading stops once everything is found', async () => {
    let read = 0;
    async function* earlier() {
        read++; yield { createdAt: '2026-12-27T04:00:00Z', snapshot: { discord: { channels: [{ id: STAFF, name: 'staff', asOf: '2026-11-22T04:00:00.000Z' }] } } };
        read++; yield { createdAt: '2026-12-20T04:00:00Z', snapshot: { discord: { channels: [] } } };
    }
    assert.equal((await lastKnownCopies([STAFF], earlier())).get(STAFF).asOf, '2026-11-22T04:00:00.000Z');
    assert.equal(read, 1);
    assert.equal((await lastKnownCopies([], earlier())).size, 0);
    assert.equal(read, 1, 'without a hidden channel no earlier backup is read');
});

// A copy from December 2026: #staff and the category Secret were hidden, #inside is a visible channel in Secret.
const oldCopy = () => ({ version: 5, discord: {
    roles: [{ id: MOD, name: 'Mod', color: '#000000', position: 5, permissions: '0' }], members: [],
    categories: [{ id: CAT, name: 'Info', position: 0, permissionOverwrites: [] }, { id: SECRET_CAT, name: '___hidden___', position: 1, permissionOverwrites: PLACEHOLDER }],
    channels: [
        { id: GENERAL, name: 'general', type: 0, parentId: CAT, position: 0, permissionOverwrites: [] },
        { id: STAFF, name: '___hidden___', type: 0, parentId: CAT, position: 1, permissionOverwrites: PLACEHOLDER },
        { id: INSIDE, name: 'inside', type: 0, parentId: SECRET_CAT, position: 0, permissionOverwrites: [] },
    ],
} });

test('an old copy with placeholders: channels the bot has since been let into are not renamed, locked, moved or deleted', async () => {
    const g = server([
        { id: CAT, name: 'Info', type: 4, position: 0 }, { id: SECRET_CAT, name: 'Secret', type: 4, position: 1, overwrites: real },
        { id: GENERAL, name: 'general', parentId: CAT, position: 0 },
        { id: STAFF, name: 'staff', parentId: CAT, position: 1, overwrites: real },
        { id: INSIDE, name: 'inside', parentId: SECRET_CAT, position: 0 },
        { id: '400000000000000099', name: 'spam', parentId: null, position: 0 },
    ]);
    const norm = normalizeSnapshot(oldCopy(), { guildId: G });
    const plan = planRestore(norm, await readGuildState(g), { removeExtras: true });
    assert.deepEqual(plan.steps.map(s => s.id), ['deleteChannel:400000000000000099'], 'only the real extra goes');
    assert.ok(plan.notes.some(n => n.startsWith('2 private channels stay as they are')));
    assert.ok(!JSON.stringify(summarizePlan(plan)).includes('___hidden___'));
});

test('an old copy with placeholders after the channels were deleted: nothing nameless is made, and the preview says so', async () => {
    const g = server([{ id: CAT, name: 'Info', type: 4, position: 0 }, { id: GENERAL, name: 'general', parentId: CAT, position: 0 }]);
    const r = await startRestore({ guild: g, backupRow: row(oldCopy()), source: 'test', deps });
    const run = await r.done;
    assert.equal(run.status, 'done', JSON.stringify(run.failed));
    assert.deepEqual(g.calls.filter(c => c[0].startsWith('create')), [['createChannel', 'inside']], 'only the channel it knows');
    assert.ok(r.summary.notes.some(n => n.startsWith('2 private channels were deleted since and cannot be brought back')));
});

test('channels hidden now: the restore works around them and does not fail on them', async () => {
    const snap = { version: 5, discord: {
        roles: [{ id: MOD, name: 'Mod', color: '#000000', position: 5, permissions: '0' }], members: [],
        categories: [{ id: CAT, name: 'Info', position: 0, permissionOverwrites: [] }],
        channels: [
            { id: STAFF, name: 'staff', type: 0, parentId: CAT, position: 0, permissionOverwrites: real, asOf: '2026-11-22T04:00:00.000Z' },
            { id: INSIDE, name: 'inside', type: 0, parentId: CAT, position: 1, permissionOverwrites: [] },
            { id: GENERAL, name: 'general', type: 0, parentId: CAT, position: 2, permissionOverwrites: [] },
        ],
    } };
    const g = server([
        { id: CAT, name: 'Info', type: 4, position: 0 }, { id: '300000000000000077', name: 'Extra', type: 4, position: 1 },
        { id: GENERAL, name: 'general', parentId: CAT, position: 1 },
        { id: STAFF, parentId: CAT, position: 2, hidden: true },
        { id: INSIDE, name: 'inside', parentId: CAT, position: 3 },
        { id: VAULT, parentId: '300000000000000077', position: 0, hidden: true },
    ]);
    const r = await startRestore({ guild: g, backupRow: row(snap), options: { removeExtras: true }, source: 'test', deps });
    const run = await r.done;
    assert.equal(run.status, 'done', JSON.stringify(run.failed));
    assert.deepEqual(r.summary.remove, [], 'a category that holds a channel the bot cannot see stays');
    assert.ok(r.summary.skipped.some(s => s.includes('"Extra"')));
    assert.deepEqual([INSIDE, STAFF, GENERAL].map(id => g.channels.cache.get(id).rawPosition), [1, 2, 3], 'the visible two swap places around the hidden one');
    const again = planRestore(normalizeSnapshot(snap, { guildId: G }), await readGuildState(g));
    assert.deepEqual(again.steps, [], 'a second restore finds nothing to do');
});

test('a channel saved as last known is made again with that name and those permissions', async () => {
    const snap = { version: 5, discord: { roles: [{ id: MOD, name: 'Mod', color: '#000000', position: 5, permissions: '0' }], members: [], categories: [],
        channels: [{ id: STAFF, name: 'staff', type: 0, parentId: null, position: 0, permissionOverwrites: real, asOf: '2026-11-22T04:00:00.000Z' }] } };
    const g = server([]);
    const r = await startRestore({ guild: g, backupRow: row(snap), source: 'test', deps });
    assert.equal((await r.done).status, 'done');
    assert.equal(g.channelByName('staff').permissionOverwrites.cache.get(MOD).allow.bitfield, 1024n);
    assert.ok(r.summary.notes.some(n => n.includes('staff (2026-11-22)')));
});

test('compare: hidden channels are counted, never called deleted or new; threads are not channels', async () => {
    const g = server([
        { id: CAT, name: 'Info', type: 4, position: 0 }, { id: SECRET_CAT, type: 4, position: 1, hidden: true },
        { id: GENERAL, name: 'general', parentId: CAT, position: 0 }, { id: STAFF, name: 'staff', parentId: CAT, position: 1 },
        { id: VAULT, parentId: null, position: 0, hidden: true }, { id: INSIDE, name: 'new-one', parentId: CAT, position: 2 },
    ]);
    g.channels.cache.set('77', { id: '77', name: 'a thread', type: 11, isThread: () => true });
    const snap = oldCopy();
    snap.discord.channels = [...snap.discord.channels.filter(c => c.id !== INSIDE), { id: VAULT, name: 'vault', type: 0, permissionOverwrites: [] }, { id: '5', name: 'gone', type: 0, permissionOverwrites: [] }];
    snap.discord.roles[0].color = undefined;
    for (const r of g.roles.cache.values()) r.hexColor = undefined;
    const d = compareBackup(snap, g);
    assert.deepEqual(d.channels, { added: ['new-one'], removed: ['gone'] });
    assert.deepEqual(d.categories, { added: [], removed: [] });
    assert.equal(d.hidden, 3, 'the hidden category, #staff (hidden then) and #vault (hidden now)');
});

test('each backup says what it could not hold', () => {
    assert.deepEqual(backupGaps(backupFacts(oldCopy())), ['2 private channels not saved: the bot could not see them']);
    assert.deepEqual(backupGaps(backupFacts({ version: 5, discord: { channels: [], members: Array(200).fill({}) }, meta: { memberCount: 319, hidden: { lastKnown: 1, leftOut: 0 } } })),
        ['1 private channel saved as an earlier backup had it: the bot could not see it', 'Roles of 200 of 319 members']);
    assert.deepEqual(backupGaps(backupFacts({ version: 5, discord: { channels: [], members: Array(318).fill({}) }, meta: { memberCount: 319, hidden: { lastKnown: 0, leftOut: 0 } } })), []);
});
