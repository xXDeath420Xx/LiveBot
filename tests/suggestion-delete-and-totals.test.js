import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import SuggestionManager from '../core/suggestion-manager.js';
import { deleteSuggestion } from '../core/suggestion-review.js';

/*
 * Suggestions: a member's vote totals are the sum over all of their suggestions (each vote used to overwrite them with
 * the counts of the one just voted on), and Delete on the dashboard takes the post with its vote buttons and the staff
 * review card away too. An in-memory table and fake channels: no database, no Discord.
 */
const G = '200000000000000001', AUTHOR = '300000000000000001', OTHER = '300000000000000002';
const TEXT = '400000000000000001', REVIEW = '400000000000000002', THREAD = '500000000000000009';
let suggestions, votes, stats;
const real = { execute: pool.execute, query: pool.query };
pool.execute = async (sql, p = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    const sum = (rows, key) => rows.reduce((a, r) => a + Number(r[key]), 0);
    if (/FROM suggestion_votes WHERE suggestion_id = \?/.test(s)) {
        const mine = votes.filter(v => v.id === p[0]);
        return [[{ upvotes: String(mine.filter(v => v.type === 'upvote').length), downvotes: String(mine.filter(v => v.type === 'downvote').length) }]];
    }
    if (/^UPDATE suggestions SET upvotes/.test(s)) { Object.assign(suggestions.find(x => x.id === p[2]), { upvotes: p[0], downvotes: p[1] }); return [{}]; }
    if (/^SELECT COALESCE\(SUM\(upvotes\)/.test(s)) {
        const mine = suggestions.filter(x => x.guild_id === p[0] && x.user_id === p[1]);
        return [[{ up: sum(mine, 'upvotes'), down: sum(mine, 'downvotes') }]];
    }
    if (/^INSERT INTO user_suggestion_stats/.test(s)) { stats.set(`${p[0]}:${p[1]}`, [Number(p[2]), Number(p[3])]); return [{}]; }
    if (/^DELETE FROM suggestions/.test(s)) { suggestions = suggestions.filter(x => !(x.id === p[0] && x.guild_id === p[1])); return [{ affectedRows: 1 }]; }
    if (/FROM suggestions WHERE id = \? AND guild_id = \?/.test(s)) return [suggestions.filter(x => x.id === p[0] && x.guild_id === p[1])];
    if (/FROM suggestions WHERE id = \?/.test(s)) return [suggestions.filter(x => x.id === p[0])];
    throw new Error(`unexpected SQL: ${s.slice(0, 100)}`);
};
const row = (id, over = {}) => ({ id, guild_id: G, user_id: AUTHOR, status: 'approved', upvotes: 0, downvotes: 0, channel_id: TEXT, message_id: `60000000000000000${id}`, review_channel_id: null, review_message_id: null, ...over });
test.beforeEach(() => { suggestions = [row(1), row(2), row(3, { user_id: OTHER })]; votes = []; stats = new Map(); });
test.after(async () => { delete global.botManager; pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {}); });

test('vote totals add up over every suggestion of the member', async () => {
    const manager = new SuggestionManager(null);
    votes = [{ id: 1, type: 'upvote' }, { id: 1, type: 'upvote' }, { id: 1, type: 'downvote' }];
    assert.deepEqual(await manager.updateVoteCounts(1), { upvotes: '2', downvotes: '1' });
    votes.push({ id: 2, type: 'upvote' });
    await manager.updateVoteCounts(2);
    assert.deepEqual(stats.get(`${G}:${AUTHOR}`), [3, 1], 'not just the counts of the suggestion voted on last');
    assert.equal(stats.has(`${G}:${OTHER}`), false);
});

function serve(over = {}) {
    const gone = [];
    const channel = (id) => ({
        id, isThread: () => id === THREAD, delete: async () => { gone.push(`thread ${id}`); },
        messages: { delete: async (mid) => { if (over[id]) throw Object.assign(new Error('no'), { code: over[id] }); gone.push(`${id}/${mid}`); } },
    });
    const guild = { id: G, channels: { cache: new Map(), fetch: async (id) => channel(id) } };
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map(over.away ? [] : [[G, guild]]) } }) };
    return gone;
}

test('deleting takes the post, the review card and the entry, and recounts the author', async () => {
    suggestions = [row(1, { upvotes: 4, review_channel_id: REVIEW, review_message_id: '700000000000000001' }), row(2, { upvotes: 1 })];
    const gone = serve();
    assert.deepEqual(await deleteSuggestion({ guildId: G, suggestionId: 1 }), { ok: true, postLeft: false });
    assert.deepEqual(gone, [`${TEXT}/600000000000000001`, `${REVIEW}/700000000000000001`]);
    assert.deepEqual(suggestions.map(x => x.id), [2]);
    assert.deepEqual(stats.get(`${G}:${AUTHOR}`), [1, 0]);
});

test('a forum suggestion is a thread, and the whole thread goes', async () => {
    suggestions = [row(1, { channel_id: THREAD, message_id: THREAD })];
    const gone = serve();
    await deleteSuggestion({ guildId: G, suggestionId: 1 });
    assert.deepEqual(gone, [`thread ${THREAD}`]);
});

test('a post that is already gone is fine; one that cannot be removed is reported', async () => {
    serve({ [TEXT]: 10008 });
    assert.deepEqual(await deleteSuggestion({ guildId: G, suggestionId: 1 }), { ok: true, postLeft: false });
    serve({ [TEXT]: 50013 });
    assert.deepEqual(await deleteSuggestion({ guildId: G, suggestionId: 2 }), { ok: true, postLeft: true });
    assert.deepEqual(suggestions.map(x => x.id), [3]);
});

test('while the bot cannot see the server nothing is deleted, so no post is left without its entry', async () => {
    serve({ away: true });
    const r = await deleteSuggestion({ guildId: G, suggestionId: 1 });
    assert.equal(r.ok, false);
    assert.match(r.error, /nothing was deleted/);
    assert.equal(suggestions.length, 3);
    assert.equal((await deleteSuggestion({ guildId: G, suggestionId: 99 })).ok, false);
});
