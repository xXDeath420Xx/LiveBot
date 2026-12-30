// Locked voice channels (core/voice-channel-lock.js): who may stay, and the part of the Utilities page that sets it. Until 2026-12-29 the
// bot disconnected people from four such channels and no admin could see or change the lists.
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import { getLock, listLocks, lockFromForm, lockFromRow, mayJoin, removeLock, saveLock } from '../core/voice-channel-lock.js';
import voiceStateUpdate from '../events/voiceStateUpdate.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001', V = '100000000000000021', TEXT = '100000000000000022', GONE = '100000000000000023', FREE = '100000000000000024';
const ANN = '100000000000000011', BEN = '100000000000000012', STAFF = '100000000000000031', GUESTS = '100000000000000032';
after(async () => { await pool.end().catch(() => {}); });

const member = ({ roles = [], admin = false } = {}) => ({ roles: { cache: new Map(roles.map((r) => [r, {}])) }, permissions: { has: (p) => admin && p === PermissionFlagsBits.Administrator } });

test('on the list: a person, a role, or an administrator when they are let in', () => {
    // A row from before the lists, with one person and one role in their own columns.
    const old = lockFromRow({ channel_id: V, allowed_user_id: ANN, allowed_role_id: STAFF, allowed_role_ids: null, allowed_user_ids: null, allow_admins: 0 });
    assert.deepEqual(old, { channelId: V, roleIds: [STAFF], userIds: [ANN], admins: false });
    const both = lockFromRow({ channel_id: V, allowed_user_id: ANN, allowed_role_id: null, allowed_role_ids: `${STAFF}, ${GUESTS}`, allowed_user_ids: `${ANN},${BEN}`, allow_admins: 1 });
    assert.deepEqual(both, { channelId: V, roleIds: [STAFF, GUESTS], userIds: [ANN, BEN], admins: true });

    assert.equal(mayJoin(old, ANN, member()), true);
    assert.equal(mayJoin(old, BEN, member()), false);
    assert.equal(mayJoin(old, BEN, member({ roles: [STAFF] })), true);
    assert.equal(mayJoin(old, BEN, member({ admin: true })), false, 'administrators are not let in by themselves');
    assert.equal(mayJoin(both, '100000000000000099', member({ admin: true })), true);
    assert.equal(mayJoin(old, BEN, null), false);
});

test('joining a locked channel: whoever is not on the list is disconnected, and the audit log says why', async () => {
    const real = pool.execute;
    const asked = [];
    pool.execute = async (sql, p) => { asked.push([sql, p]); return [[{ channel_id: V, allowed_user_id: '', allowed_role_ids: STAFF, allow_admins: 1 }]]; };
    try {
        const reasons = [];
        const state = { id: BEN, channelId: V, guild: { id: G }, client: { isDefaultBot: false }, member: member(), disconnect: async (why) => { reasons.push(why); } };
        await voiceStateUpdate.execute({ channelId: null, guild: { id: G } }, state);
        assert.deepEqual(asked[0][1], [G, V]);
        assert.match(asked[0][0], /FROM voice_channel_guards/);
        assert.deepEqual(reasons, ['Locked voice channel (dashboard, Utilities): not on its list']);
        assert.equal(asked.length, 1, 'nothing else is recorded for them');
    } finally { pool.execute = real; }
});

const guild = {
    id: G, roles: { cache: new Map([[G, {}], [STAFF, {}], [GUESTS, {}]]) }, members: { me: { id: 'bot' } },
    channels: { cache: new Map([
        [V, { type: ChannelType.GuildVoice, permissionsFor: () => ({ has: () => false }) }],
        [FREE, { type: ChannelType.GuildStageVoice, permissionsFor: () => ({ has: () => true }) }],
        [TEXT, { type: ChannelType.GuildText }],
    ]) },
};

test('the form: roles and people of this server, never an empty list, never half a list', () => {
    const form = (o, g = guild) => lockFromForm({ channel_id: V, ...o }, g);
    assert.deepEqual(form({ role_ids: [STAFF, G, '100000000000000077'], user_ids: `${ANN}, <@${BEN}>\n${ANN}` }).lock,
        { channelId: V, roleIds: [STAFF], userIds: [ANN, BEN], admins: false }, 'not @everyone, not a role of another server, nobody twice');
    assert.deepEqual(form({ role_ids: STAFF, allow_admins: 'on' }).lock, { channelId: V, roleIds: [STAFF], userIds: [], admins: true }, 'one role arrives as text');
    assert.match(form({ user_ids: `${ANN} somebody` }).error, /user IDs only/);
    assert.match(form({}).error, /at least one role or person/, 'a lock nobody could pass');
    assert.equal(form({ allow_admins: 'on' }).lock.admins, true);
    for (const channel_id of ['', TEXT, GONE, 'x']) assert.match(form({ channel_id, allow_admins: 'on' }).error, /voice channel of this server/, channel_id);
    assert.equal(form({ channel_id: GONE, allow_admins: 'on' }, null).lock.channelId, GONE, 'the bot cannot be asked right now');
    const many = Array.from({ length: 40 }, (_, i) => String(100000000000001000n + BigInt(i))).join(' ');
    assert.match(form({ user_ids: many }).error, /too long/, 'said, not cut off');
});

test('saved, read back, changed and removed', async () => {
    const rows = new Map();
    const db = { execute: async (sql, p) => {
        if (/^INSERT INTO voice_channel_guards/.test(sql)) {
            rows.set(p[1], { channel_id: p[1], allowed_user_id: '', allowed_role_id: null, allowed_role_ids: p[2], allowed_user_ids: p[3], allow_admins: p[4] });
            return [{ affectedRows: 1 }];
        }
        if (/^DELETE/.test(sql)) return [{ affectedRows: rows.delete(p[1]) ? 1 : 0 }];
        return [p.length === 2 ? [rows.get(p[1])].filter(Boolean) : [...rows.values()]];
    } };
    // The row had one person in the old column: saving the page without them takes them off.
    rows.set(V, { channel_id: V, allowed_user_id: BEN, allowed_role_id: null, allowed_role_ids: null, allowed_user_ids: null, allow_admins: 0 });
    await saveLock(G, { channelId: V, roleIds: [STAFF, GUESTS], userIds: [ANN], admins: false }, { db });
    assert.deepEqual(await getLock(G, V, { db }), { channelId: V, roleIds: [STAFF, GUESTS], userIds: [ANN], admins: false });
    assert.equal(await getLock(G, FREE, { db }), null);
    await saveLock(G, { channelId: FREE, roleIds: [], userIds: [], admins: true }, { db });
    assert.deepEqual((await listLocks(G, guild, { db })).map((l) => [l.channelId, l.canMove]), [[V, false], [FREE, true]], 'the page can say where the bot may not disconnect anyone');
    assert.deepEqual((await listLocks(G, null, { db })).map((l) => l.canMove), [null, null]);
    assert.equal(await removeLock(G, V, { db }), true);
    assert.equal(await removeLock(G, V, { db }), false);
    assert.equal(rows.size, 1);
});

async function utilitiesPage(voiceLocks) {
    const { createViewEngine } = await import('../dashboard/services/view-engine.js');
    const { parseHTML } = await import('linkedom');
    const views = path.join(root, 'dashboard/views');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-lock-'));
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/utilities'))}) %>`);
        const html = await createViewEngine({ viewsDir: views, cache: false }).renderFile(file, {
            guild: { id: G, memberCount: 10 }, roles: [{ id: STAFF, name: 'Staff' }, { id: GUESTS, name: 'Guests' }], channels: [], categories: [],
            voiceChannels: [{ id: V, name: 'Staff room', type: 2 }, { id: FREE, name: 'Lounge', type: 2 }],
            autoPublisherConfig: null, autorolesConfig: null, tempChannels: null, ...(voiceLocks === undefined ? {} : { voiceLocks }),
        });
        return parseHTML(`<html><body>${html}</body></html>`).document.querySelector('[aria-labelledby="cfk-lock-title"]');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const formOf = (el, name) => [...el.querySelectorAll(`form[action$="/voice-locks/${name}"]`)];
const picked = (f) => [...f.querySelectorAll('[name="role_ids"] option[selected]')].map((o) => o.getAttribute('value'));

test('the Utilities page shows every lock with its list, and a form for a new one', async () => {
    const el = await utilitiesPage([
        { channelId: V, roleIds: [STAFF], userIds: [ANN, BEN], admins: false, canMove: false },
        { channelId: GONE, roleIds: [STAFF], userIds: [], admins: true, canMove: null },
    ]);
    const [edit, ...more] = formOf(el, 'edit');
    assert.equal(more.length, 0, 'a deleted channel can only be removed');
    assert.equal(edit.getAttribute('action'), `/manage/${G}/voice-locks/edit`);
    assert.equal(edit.querySelector('[name="channel_id"]').getAttribute('value'), V);
    assert.deepEqual(picked(edit), [STAFF]);
    assert.equal(edit.querySelector('[name="user_ids"]').getAttribute('value'), `${ANN} ${BEN}`);
    assert.equal(edit.querySelectorAll('[data-user-id]').length, 2, 'the names of the people are looked up');
    assert.equal(edit.querySelector('[name="allow_admins"]').hasAttribute('checked'), false);
    assert.match(el.textContent, /no Move Members permission in this channel/);
    assert.match(el.textContent, new RegExp(`Deleted channel \\(${GONE}\\)`));
    assert.deepEqual(formOf(el, 'remove').map((f) => f.querySelector('[name="channel_id"]').getAttribute('value')), [V, GONE]);
    const [add] = formOf(el, 'add');
    assert.deepEqual([...add.querySelectorAll('[name="channel_id"] option')].map((o) => o.getAttribute('value')), ['', FREE], 'only channels without a lock');
    assert.equal(add.querySelector('[name="allow_admins"]').hasAttribute('checked'), true, 'a new lock does not shut out the admins by default');
    const ids = [...el.querySelectorAll('[id]')].map((n) => n.id);
    assert.equal(new Set(ids).size, ids.length, 'ids are unique');

    const none = await utilitiesPage([]);
    assert.equal(formOf(none, 'edit').length + formOf(none, 'remove').length, 0);
    assert.equal(formOf(none, 'add').length, 1);
    const unread = await utilitiesPage(undefined);
    assert.equal(unread.querySelectorAll('form').length, 0, 'not loaded: nothing to save over');
    assert.match(unread.textContent, /could not be read/);
});

test('the forms have routes behind the server admin check, and the page loads the locks', () => {
    const server = fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8');
    assert.ok(server.includes("app.post(['/manage/:guildId/voice-locks/add', '/manage/:guildId/voice-locks/edit'], checkAuth, checkGuildAdmin,"));
    assert.ok(server.includes("app.post('/manage/:guildId/voice-locks/remove', checkAuth, checkGuildAdmin,"));
    const loaders = fs.readFileSync(path.join(root, 'dashboard/services/manage-sections.js'), 'utf8');
    assert.match(loaders, /async utilities\(guildId, guild\) \{[\s\S]{0,200}voiceLocks: await listLocks\(guildId, guild\)/);
});
