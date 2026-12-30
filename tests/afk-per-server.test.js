import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';
import AFKManager from '../core/afk-manager.js';
import { up } from '../migrations/616_afk_per_server.js';

/*
 * Being away belongs to one member in one server. The list was kept per member, so going away in a second server
 * replaced the first one: there the bot forgot about it and the [AFK] in their name stayed. Fakes only.
 */
const A = '200000000000000001', B = '200000000000000002', USER = '300000000000000001', OTHER = '300000000000000002';
let rows = [];
const real = pool.execute;
pool.execute = async (sql, p = []) => {
    if (/^\s*SELECT \* FROM afk_statuses/.test(sql)) return [rows.map(r => ({ ...r }))];
    if (/INSERT INTO afk_statuses/.test(sql)) {
        const row = { user_id: p[0], guild_id: p[1], reason: p[2], original_nick: p[3], nick_changed: p[4], set_at: new Date() };
        rows = [...rows.filter(r => !(r.user_id === p[0] && r.guild_id === p[1])), row];
        return [{ affectedRows: 1 }];
    }
    if (/DELETE FROM afk_statuses/.test(sql)) { rows = rows.filter(r => !(r.user_id === p[0] && r.guild_id === p[1])); return [{ affectedRows: 1 }]; }
    return [[]];
};
test.after(async () => { pool.execute = real; await pool.end().catch(() => {}); });

function memberIn(guildId, nickname = null) {
    const guild = { id: guildId, ownerId: '1', members: { me: { permissions: { has: () => true }, roles: { highest: { comparePositionTo: () => 1 } } } } };
    const member = {
        id: USER, guild, nickname, user: { username: 'sam' }, roles: { highest: {} },
        get displayName() { return this.nickname ?? 'sam'; },
        setNickname: async (n) => { member.nickname = n; },
    };
    return member;
}
function message(guildId, authorId, { member = null, mentions = [] } = {}) {
    const replies = [];
    return {
        replies, guild: { id: guildId }, member, author: { id: authorId, bot: false },
        mentions: { users: new Collection(mentions.map(id => [id, { id, username: 'sam', displayAvatarURL: () => 'https://example.com/a.png' }])) },
        reply: async (m) => { replies.push(m); return { delete: async () => {} }; },
    };
}

test('away in two servers: each keeps its own message, answers pings and gives the name back', async () => {
    rows = [];
    const manager = new AFKManager({});
    const inA = memberIn(A, 'Sam'), inB = memberIn(B);
    await manager.setAFK(USER, A, 'at work', inA);
    await manager.setAFK(USER, B, 'asleep', inB);
    assert.deepEqual([inA.nickname, inB.nickname], ['[AFK] Sam', '[AFK] sam']);
    for (const [guildId, text] of [[A, 'at work'], [B, 'asleep']]) {
        assert.deepEqual(manager.listAFK(guildId).map(a => [a.userId, a.message]), [[USER, text]]);
        const ping = message(guildId, OTHER, { mentions: [USER] });
        await manager.handleMessage(ping);
        assert.match(ping.replies[0].embeds[0].toJSON().description, new RegExp(text));
    }
    const back = message(A, USER, { member: inA });
    await manager.handleMessage(back);
    assert.match(back.replies[0].content, /Welcome back/);
    assert.equal(inA.nickname, 'Sam', 'the first server gives the name back');
    assert.equal(manager.isAFK(USER, A), false);
    assert.equal(manager.isAFK(USER, B), true, 'still away in the other one');
    assert.deepEqual(rows.map(r => r.guild_id), [B]);
});

test('after a restart both are remembered', async () => {
    rows = [A, B].map(guild_id => ({ user_id: USER, guild_id, reason: 'out', original_nick: null, nick_changed: 1, set_at: new Date() }));
    const manager = new AFKManager({});
    await new Promise(setImmediate);
    assert.equal(manager.isAFK(USER, A) && manager.isAFK(USER, B), true);
});

test('a new message while already away keeps the real name to go back to', async () => {
    rows = [];
    const manager = new AFKManager({});
    const member = memberIn(A, 'Sam');
    await manager.setAFK(USER, A, 'at work', member);
    await manager.setAFK(USER, A, 'still at work', member);
    assert.equal(member.nickname, '[AFK] Sam', 'not [AFK] twice');
    await manager.removeAFK(USER, A, member);
    assert.equal(member.nickname, 'Sam');
});

test('migration 616 gives the table a key per member and server, once', async () => {
    let key = ['user_id'];
    const ran = [];
    const db = { query: async (sql) => { if (/information_schema/.test(sql)) return [key.map(c => ({ c }))]; ran.push(sql); key = ['user_id', 'guild_id']; return [{}]; } };
    await up(db);
    await up(db);
    assert.deepEqual(ran, ['ALTER TABLE afk_statuses DROP PRIMARY KEY, ADD PRIMARY KEY (user_id, guild_id)']);
    key = [];
    await up(db);
    assert.equal(ran.length, 1, 'no table: nothing to do');
});
