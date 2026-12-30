// The buttons on a message threat card: a ban needs a higher rank than the member's and leaves alone whom the server has marked, and undoing
// an automatic ban needs the right to lift one.
import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const G = '100000000000000001', TARGET = '300000000000000010', MOD = '300000000000000020', SHIELD = '500000000000000001';
const real = { execute: pool.execute, query: pool.query };
let wrote, wave;
async function answer(sql, args = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/FROM moderation_config/.test(q)) return [[{ guild_id: G, protected_role_ids: JSON.stringify([SHIELD]) }]];
    if (/FROM phishing_detections WHERE id = \? AND guild_id/.test(q)) return [[{ id: args[0], user_id: TARGET, action_taken: args[0] === 7 ? 'banned' : 'timeout', evidence: JSON.stringify({ auto_escalation: { trigger: 'multichannel' } }), created_at: new Date() }]];
    if (/FROM raid_waves/.test(q)) return [[wave]];
    if (/^SELECT/i.test(q)) return [[]];
    wrote.push(q);
    return [{ affectedRows: 1, insertId: 1 }];
}
beforeEach(() => { wrote = []; wave = { id: 3, undone_by: null, members: '[]' }; pool.execute = answer; pool.query = answer; });
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
const { getButtonHandler } = await import('../interactions/handlerRegistry.js');

/** The person who presses has `can` and rank 20; `target` describes the member the card is about (null: has left). */
async function press(customId, can, target = {}) {
    const did = [], said = [], members = new Collection();
    const guild = {
        id: G, name: 'Test', ownerId: '1', client: { user: { id: '9' } }, channels: { cache: new Collection() }, roles: { cache: new Collection() },
        members: {
            cache: members, me: { id: '9', permissions: new PermissionsBitField([P.Administrator]), roles: { highest: { position: 50, name: 'Bot' } } },
            fetch: async (id) => { if (!members.has(id)) throw new Error('Unknown Member'); return members.get(id); },
            ban: async (id) => did.push(`ban ${id}`), unban: async (id) => did.push(`unban ${id}`),
        },
    };
    const person = (id, { position = 1, roles = [], permissions = [] }) => ({
        id, guild, user: { id, tag: 'x', bot: false }, permissions: new PermissionsBitField(permissions), timeout: async () => did.push(`untimeout ${id}`),
        roles: { cache: new Collection(roles.map((r) => [r, { id: r, name: 'Staff' }])), highest: { position, name: 'x' } },
    });
    members.set(MOD, person(MOD, { position: 20, permissions: can }));
    if (target) members.set(TARGET, person(TARGET, target));
    const member = members.get(MOD);
    await getButtonHandler(customId)({
        customId, guild, guildId: G, user: { id: MOD, tag: 'mod' }, member, memberPermissions: member.permissions, message: null,
        deferReply: async () => {}, reply: async (m) => said.push(m.content), editReply: async (m) => said.push(m.content ?? m),
    });
    return { did, said: said.join(' ') };
}

test('Ban on a card: not somebody of the same rank, nor with a protected role', async () => {
    const ban = `mthreat_ban:${TARGET}`;
    for (const [target, why] of [[{ position: 20 }, /same rank/], [{ roles: [SHIELD] }, /protected role/]]) {
        const out = await press(ban, [P.BanMembers], target);
        assert.deepEqual(out.did, []);
        assert.match(out.said, why);
        assert.deepEqual(wrote.filter((q) => /name_filter_reviews/.test(q)), [], 'the review stays open');
    }
    assert.deepEqual((await press(ban, [P.BanMembers])).did, [`ban ${TARGET}`]);
    assert.deepEqual((await press(ban, [P.BanMembers], null)).did, [`ban ${TARGET}`], 'also when they have left');
    assert.match((await press(ban, [P.ModerateMembers])).said, /Ban Members/);
});

test('Undo: a timeout with Timeout Members, a ban only with Ban Members, a wave with a ban in it too', async () => {
    assert.deepEqual((await press('mthreat_undo:8', [P.ModerateMembers])).did, [`untimeout ${TARGET}`]);
    const without = await press('mthreat_undo:7', [P.ModerateMembers], null);
    assert.deepEqual(without.did, []);
    assert.match(without.said, /Lifting a ban needs the Ban Members permission/);
    assert.deepEqual((await press('mthreat_undo:7', [P.BanMembers], null)).did, [`unban ${TARGET}`]);

    wave.members = JSON.stringify([{ user: TARGET, detection: 7, outcome: 'banned' }]);
    wrote = [];
    const one = await press('mthreat_wundo:3', [P.ModerateMembers], null);
    assert.deepEqual([one.did, wrote], [[], []], 'nothing is half undone');
    assert.match(one.said, /Somebody in this wave was banned/);
    assert.deepEqual((await press('mthreat_wundo:3', [P.BanMembers], null)).did, [`unban ${TARGET}`]);
});
