// Drawing a giveaway (core/giveaway-draw.js, core/giveaway-manager.js): every entry counts, not only the first 100 Discord hands out;
// a reroll leaves out everybody who has won before, and nobody wins who has left the server.
import './fixtures/test-log-dir.js';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, EmbedBuilder, ReactionType } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { drawWinners, earlierWinners, DRAW_PROBLEMS } = await import('../core/giveaway-draw.js');
const { default: GiveawayManager } = await import('../core/giveaway-manager.js');
const { execute: rerollCommand } = await import('../commands/context/reroll-giveaway.js');

const G = '100000000000000001', CHANNEL = '200000000000000001', POST = '500000000000000001', HOST = '300000000000000999';
const uid = (n) => String(300000000000000000n + BigInt(n));
let row, migrated, updates;
const run = async (sql, params = []) => {
    if (/^\s*SELECT \* FROM giveaways/.test(sql)) return [[{ ...row }]];
    if (/^\s*UPDATE giveaways/.test(sql)) {
        if (!migrated && sql.includes('earlier_winners')) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' });
        updates.push(sql);
        row.is_active = 0;
        if (sql.includes('winners = ?')) row.winners = params[0];
        if (sql.includes('earlier_winners = ?')) row.earlier_winners = params[1];
        if (sql.includes('last_rerolled_by')) row.last_rerolled_by = params.at(-3);
    }
    return /^\s*select/i.test(sql) ? [[]] : [{ affectedRows: 1 }];
};
const real = { execute: pool.execute, query: pool.query };
beforeEach(() => { row = { id: 5, guild_id: G, channel_id: CHANNEL, message_id: POST, prize: 'Mug', winner_count: 1, is_active: 1, winners: null }; migrated = true; updates = []; pool.execute = run; pool.query = run; });
after(async () => { pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {}); });

/** The reaction as Discord serves it: at most `limit` users a request, by id, after `after`. */
function reactionOf(ids, { superIds = [], bots = [] } = {}) {
    const calls = [];
    const page = ({ type = ReactionType.Normal, limit = 100, after = '0' } = {}) => {
        calls.push(type);
        const all = (type === ReactionType.Super ? superIds : ids).toSorted((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
        return new Collection(all.filter((id) => BigInt(id) > BigInt(after)).slice(0, limit).map((id) => [id, { id, bot: bots.includes(id) }]));
    };
    return { calls, countDetails: { normal: ids.length, burst: superIds.length }, users: { fetch: async (o) => page(o) } };
}
function server(gone = []) {
    const members = { fetch: async (id) => (gone.includes(id) ? Promise.reject(Object.assign(new Error('Unknown Member'), { code: 10007 })) : { id, user: { id, tag: `u${id}`, toString: () => `<@${id}>` } }) };
    return { id: G, members };
}
const many = Array.from({ length: 250 }, (_, i) => uid(i + 1));

test('everybody who reacted can win, whatever page Discord puts them on; super reactions count, bots do not', async () => {
    const reaction = reactionOf([...many, HOST], { superIds: [uid(900), uid(1)], bots: [HOST] });
    const { winners, entries } = await drawWinners(server(), reaction, 1000);
    assert.equal(entries, 251);
    assert.deepEqual(new Set(winners.map((w) => w.id)), new Set([...many, uid(900)]));
    assert.equal(reaction.calls.length, 4, 'three pages of reactions and one of super reactions');
    const first = new Set();
    for (let i = 0; i < 300 && first.size < 2; i++) first.add(Number(BigInt((await drawWinners(server(), reactionOf(many), 1)).winners[0].id) - 300000000000000000n) > 100);
    assert.equal(first.size, 2, 'both the first hundred and the rest get drawn');
});

test('earlier winners and people who left are never drawn; a failing lookup stops the draw instead of skipping somebody', async () => {
    const guild = server([uid(2), uid(3)]);
    const { winners } = await drawWinners(guild, reactionOf([1, 2, 3, 4, 5].map(uid)), 5, [uid(1)]);
    assert.deepEqual(winners.map((w) => w.id).sort(), [uid(4), uid(5)]);
    assert.deepEqual(await drawWinners(guild, null, 1), { winners: [], entries: 0 });
    guild.members.fetch = async () => { throw new Error('Discord is down'); };
    await assert.rejects(drawWinners(guild, reactionOf([uid(1)]), 1), /Discord is down/);
    assert.deepEqual(earlierWinners({ winners: '["2"]', earlier_winners: '["1","2"]' }), ['1', '2']);
    assert.deepEqual(earlierWinners({ winners: null, earlier_winners: 'not json' }), []);
});

function manager(ids, gone = []) {
    const did = { sent: [], edited: [] };
    const post = { url: 'https://discord.com/x', embeds: [new EmbedBuilder().setTitle('Giveaway').toJSON()], reactions: { cache: new Map(ids.length ? [['🎉', reactionOf(ids)]] : []) }, edit: async (m) => did.edited.push(m) };
    const channel = { id: CHANNEL, messages: { fetch: async () => post }, send: async (m) => did.sent.push(m.content ?? m) };
    const guild = { ...server(gone), channels: { fetch: async () => channel } };
    const client = { guilds: { cache: new Map([[G, guild]]) }, user: { id: '900000000000000001' } };
    client.giveawayManager = new GiveawayManager(client);
    return { m: client.giveawayManager, did, client };
}

test('three entrants: each reroll draws somebody new, and when nobody is left nothing is posted or changed', async () => {
    const { m, did } = manager([1, 2, 3].map(uid));
    const drawn = [(await m.endGiveaway(row, false)).winners[0]];
    for (let i = 0; i < 2; i++) drawn.push((await m.endGiveaway({ ...row }, true, { id: HOST })).winners[0]);
    assert.deepEqual(drawn.toSorted(), [1, 2, 3].map(uid));
    assert.deepEqual([JSON.parse(row.winners), JSON.parse(row.earlier_winners), row.last_rerolled_by], [[drawn[2]], drawn.slice(0, 2), HOST]);
    const before = [did.sent.length, updates.length];
    assert.deepEqual(await m.endGiveaway({ ...row }, true), { winners: [], problem: 'nobodyLeft' });
    assert.deepEqual([did.sent.length, updates.length], before);
});

test('before the new column exists, a reroll still leaves out the last winner', async () => {
    migrated = false;
    const { m } = manager([1, 2].map(uid));
    const first = (await m.endGiveaway(row, false)).winners[0];
    const second = (await m.endGiveaway({ ...row }, true)).winners[0];
    assert.notEqual(first, second);
    assert.deepEqual(JSON.parse(row.winners), [second]);
});

test('a giveaway without entries, or whose entrants have all left, ends and says so', async () => {
    const none = manager([]);
    assert.equal((await none.m.endGiveaway(row, false)).problem, 'noEntries');
    assert.match(none.did.sent[0], /ended with no entries/);
    const left = manager([uid(1)], [uid(1)]);
    assert.equal((await left.m.endGiveaway(row, false)).problem, 'nobodyLeft');
    assert.match(left.did.sent[0], /Nobody who entered is still in the server/);
    assert.equal(row.is_active, 0);
});

test('the right-click reroll is the same draw', async () => {
    row.is_active = 0; row.winners = JSON.stringify([uid(1)]);
    const { client } = manager([1, 2].map(uid));
    const replies = [];
    const click = { targetMessage: { id: POST, url: 'https://discord.com/x' }, guild: { id: G }, client, user: { id: HOST }, deferReply: async () => {}, reply: async (r) => replies.push(r), editReply: async (r) => replies.push(r) };
    await rerollCommand(click);
    assert.match(replies[0].embeds[0].data.description, new RegExp(uid(2)));
    await rerollCommand(click);
    assert.equal(replies[1].content, DRAW_PROBLEMS.nobodyLeft);
});
