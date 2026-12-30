import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import { fakeGuild } from './fixtures/fake-discord-guild.js';
import pool from '../utils/db.js';
import { findings, P, DAY_MS } from '../core/tune-up/tune-up-logic.js';
import { readModel } from '../core/tune-up/tune-up-model.js';
import { scannableChannels } from '../core/guild-analyzer.js';
import { botState } from '../core/perm-drift.js';
import { findProblems } from '../core/perm-drift-logic.js';
import { onChannelCreate, onChannelDelete } from '../core/auto-role-categories.js';
import { logChannelUpdate } from '../core/log-manager.js';
import { channelList, rowName } from '../core/hidden-channels.js';
import { listFeedTargets } from '../core/feed-target.js';
import { pickable } from '../core/hidden-channels.js';
import { pickerChannels, usedHidden } from '../dashboard/services/channel-picker.js';
import { channelRows } from '../dashboard/routes/features/insights.js';

/*
 * MKT-1 and MKT-2: everything that walks a server's channels copes with the ones the bot cannot see. Each of these made
 * something of the placeholder before: a finding, a role called "Hidden", a log entry, a row in a list.
 */

// Database calls of the code under test, recorded; what they answer is set per test.
const sql = [];
let answer = () => [[]];
const db = async (q, p) => { sql.push(q); return answer(q, p); };
pool.execute = db; pool.query = db;

const G = '100000000000000001';
const CAT = '300000000000000001'; const PLAY = '400000000000000001'; const SECRET = '400000000000000002';
const NOW = Date.now();
const server = (channels, extra = {}) => {
    const g = fakeGuild({ id: G, channels, ...extra });
    g.members.me = { id: '9', permissions: { has: () => true, bitfield: 8n }, roles: { highest: { position: 100, name: 'Bot' } } };
    for (const c of g.channels.cache.values()) {
        c.guild = g; c.guildId = g.id; c.createdTimestamp = 0; c.isTextBased = () => c.type === 0 || c.type === 2;
        c.viewable = !c.flags.bitfield;
        c.permissionsFor = () => ({ has: (p) => (c.flags.bitfield ? ![P.ViewChannel, 'ViewChannel'].includes(p) : true) });
        Object.defineProperty(c, 'parent', { get: () => g.channels.cache.get(c.parentId) || null });
    }
    return g;
};

test('server tune-up suggests nothing for a hidden channel, and knows its category is not empty', async () => {
    const g = server([
        { id: CAT, name: 'Staff', type: 4, position: 0 }, { id: SECRET, type: 0, parentId: CAT, hidden: true },
        { id: '400000000000000003', type: 4, hidden: true, position: 1 },
        ...[4, 5, 6].map(n => ({ id: `40000000000000000${n}`, type: 0, parentId: null, hidden: true })),
    ], { roles: [{ id: '200000000000000001', name: 'Vault', position: 5 }] });
    Object.assign(g, { memberCount: 0, features: [], autoModerationRules: { fetch: async () => { throw new Error('no'); } } });
    const model = await readModel(g);
    assert.ok(!JSON.stringify(model).includes('___hidden___'));
    Object.assign(model, { membersComplete: true });
    for (const r of model.roles) r.members = 0;
    const list = findings(model, { activity: { windowDays: 90, counts: new Map() }, referenced: new Set(), now: NOW + 400 * DAY_MS });
    const about = (kind) => list.filter(f => f.kind === kind);
    assert.deepEqual([about('archive_channel'), about('sort_channels'), about('delete_category')], [[], [], []]);
    const [role] = about('delete_role');
    assert.equal(role.recommended, false, 'a hidden channel may use the role');
    assert.match(role.reason, /5 channels are hidden from the bot/);
});

test('the server scan names what it could not read without the placeholder', () => {
    const { usable, skipped } = scannableChannels(server([{ id: PLAY, name: 'chat', type: 0 }, { id: SECRET, type: 0, hidden: true }, { id: '400000000000000003', type: 0, hidden: true }]));
    assert.deepEqual(usable.map(c => c.name), ['chat']);
    assert.equal(channelList(skipped), '2 private channels');
    assert.equal(channelList([{ name: 'rules' }, { name: 'x', hidden: true }]), '#rules and 1 private channel');
});

test('permission problems: the text says a private channel', () => {
    const g = server([{ id: SECRET, type: 0, hidden: true }]);
    const [p] = findProblems([{ kind: 'channel', id: SECRET, feature: 'Logging' }], botState(g));
    assert.equal(p.text, `The bot cannot View Channel in <#${SECRET}> (a private channel), the Logging channel.`);
});

test('auto-role categories: no role is made from a hidden channel, and none is deleted while one may use it', async () => {
    answer = (q) => (/auto_role_categories/.test(q) ? [[{ enabled: 1, reaction_panel_id: null }]] : [[]]);
    const g = server([{ id: CAT, name: 'Games', type: 4 }, { id: SECRET, type: 0, parentId: CAT, hidden: true }, { id: PLAY, name: 'aniimo', type: 0, parentId: CAT }],
        { roles: [{ id: '200000000000000001', name: 'Aniimo', position: 5 }, { id: '200000000000000002', name: 'Hidden', position: 6 }] });
    await onChannelCreate(g.channels.cache.get(SECRET));
    await onChannelDelete(g.channels.cache.get(SECRET));
    const gone = g.channels.cache.get(PLAY); g.channels.cache.delete(PLAY);
    gone.permissionOverwrites = { cache: new Collection([['200000000000000001', { allow: { has: (p) => p === P.ViewChannel } }]]) };   // its own role opens it
    await onChannelDelete(gone);
    assert.deepEqual(g.calls, []);
    g.channels.cache.delete(SECRET);
    await onChannelDelete(gone);
    assert.deepEqual(g.calls, [['deleteRole', 'Aniimo']], 'with nothing hidden it works as before');
    answer = () => [[]];
});

test('MKT-2: a channel that only came into or out of sight is no "channel updated"', async () => {
    const g = server([{ id: PLAY, name: 'staff', type: 0 }, { id: SECRET, type: 0, hidden: true }]);
    const seen = g.channels.cache.get(PLAY); const hidden = g.channels.cache.get(SECRET);
    sql.length = 0;
    await logChannelUpdate(hidden, seen);
    await logChannelUpdate(seen, hidden);
    assert.deepEqual(sql, [], 'nothing is looked up, posted or stored');
    await logChannelUpdate({ ...seen, name: 'team' }, seen).catch(() => {});
    assert.ok(sql.some(q => q.includes('audit_logs')), 'a real rename still is');
});

test('lists on the dashboard: hidden channels are left out, except one a setting already uses', async () => {
    const g = server([{ id: PLAY, name: 'zeta', type: 0, position: 2 }, { id: SECRET, type: 0, position: 0, hidden: true }, { id: '400000000000000003', name: 'alpha', type: 0, position: 1 }, { id: '400000000000000004', type: 0, hidden: true }]);
    let reads = 0;
    const read = async () => { reads++; return new Set([SECRET, PLAY]); };
    assert.deepEqual([...await usedHidden(server([{ id: PLAY, name: 'a', type: 0 }]), { read })], [], 'no query without hidden channels');
    assert.equal(reads, 0);
    assert.ok((await usedHidden(g, { read })).has(SECRET));
    const list = await pickerChannels(g, c => c.type === 0);
    assert.deepEqual(list.map(c => c.name), ['alpha', 'zeta', 'private channel (hidden from the bot)']);
    assert.equal(list[2].id, SECRET);
    assert.equal(reads, 1, 'and the settings are read once a minute at most');
    assert.deepEqual(await pickerChannels(null, () => true), []);
});

test('feed targets and insights use the same names', () => {
    const g = server([{ id: PLAY, name: 'news', type: 0 }, { id: SECRET, type: 0, hidden: true }]);
    assert.deepEqual(listFeedTargets(pickable(g.channels.cache)).map(t => t.name), ['#news']);
    assert.deepEqual(channelRows(g).map(r => [r.name, r.viewable]), [['news', true], ['private channel', false]]);
    assert.equal(rowName(undefined), null);
});
