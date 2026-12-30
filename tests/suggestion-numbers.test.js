/*
 * Suggestions are numbered per server (core/suggestion-number.js, migration 740). People saw the database id, which counts over all
 * servers: a new server's first suggestion was number 92. The commands still find one from before by its old number.
 * An in-memory table and fake channels: no database, no Discord.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ChannelType } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { nextSuggestionNumber, suggestionLabel, findSuggestion, retitled } = await import('../core/suggestion-number.js');
const { nextTicketNumber } = await import('../core/ticket-number.js');
const review = await import('../core/suggestion-review.js');
const suggest = await import('../commands/community/engage-suggest-handler.js');
const { handleForumSuggestionSubmit } = await import('../interactions/modals/forum_submit_handlers.js');
const { handleSuggestionReviewButton, handleSuggestionRejectModal } = await import('../interactions/buttons/suggestion_review.js');
const { listSuggestionsForDashboard } = await import('../core/suggestion-tags.js');
const { up } = await import('../migrations/740_suggestion_numbers.js');

const G = '200000000000000001', OTHER = '200000000000000002', AUTHOR = '300000000000000001', STAFF = '300000000000000002', PUBLIC = '400000000000000001', REVIEW = '400000000000000002';
let table, counters, nextId, migrated, config;
const real = { execute: pool.execute, query: pool.query };
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
pool.query = pool.execute = async (sql, p = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO (ticket|suggestion)_counters/.test(s)) {
        if (!migrated) fail('ER_NO_SUCH_TABLE');
        const key = `${s.split(' ')[2]}:${p[0]}`;
        counters.set(key, (counters.get(key) || 0) + 1);
        return [{ insertId: counters.get(key) }];
    }
    if (/^INSERT INTO suggestions/.test(s)) {
        const row = { id: nextId++, guild_id: p[0], user_id: p[1], suggestion_text: p[2], is_anonymous: Number(p[3]), status: p[4], reviewed_at: null, upvotes: 0, downvotes: 0, message_id: null, channel_id: null, created_at: new Date() };
        if (migrated) Object.assign(row, { suggestion_number: p[5] ?? null, old_number: null });
        table.push(row);
        return [{ insertId: row.id }];
    }
    if (/^UPDATE suggestions SET (message_id|review_channel_id)/.test(s)) { Object.assign(table.find((r) => r.id === p[2]), s.includes('review_') ? { review_channel_id: p[0], review_message_id: p[1] } : { message_id: p[0], channel_id: p[1] }); return [{}]; }
    if (/^UPDATE suggestions SET status/.test(s)) { Object.assign(table.find((r) => r.id === p[3]), { status: p[0], staff_response: p[1], reviewed_by: p[2], reviewed_at: new Date() }); return [{}]; }
    if (/FROM suggestion_config/.test(s)) return [[config]];
    if (/suggestion_number = \? OR old_number = \?/.test(s)) {
        if (!migrated) fail('ER_BAD_FIELD_ERROR');
        const hits = table.filter((r) => r.guild_id === p[0] && (r.suggestion_number === p[1] || r.old_number === p[2] || (r.suggestion_number == null && r.id === p[3])));
        return [hits.sort((a, b) => Number(b.suggestion_number === p[4]) - Number(a.suggestion_number === p[4])).slice(0, 1)];
    }
    if (/FROM suggestions WHERE guild_id = \? AND id = \?/.test(s)) return [table.filter((r) => r.guild_id === p[0] && r.id === p[1])];
    if (/FROM suggestions WHERE id = \? AND guild_id = \?/.test(s)) return [table.filter((r) => r.id === p[0] && r.guild_id === p[1])];
    if (/FROM suggestions WHERE id = \?/.test(s)) return [table.filter((r) => r.id === p[0])];
    if (/FROM suggestions( s)? WHERE/.test(s)) return [table.filter((r) => r.guild_id === p[0])];
    if (/FROM suggestion_votes/.test(s)) return [[{ upvotes: '2', downvotes: '1' }]];
    return [[]];
};
test.beforeEach(() => { table = []; counters = new Map(); nextId = 92; migrated = true; config = { enabled: 1, require_approval: 0, suggestions_channel_id: PUBLIC, staff_review_channel_id: REVIEW, approved_role_id: null }; });
test.after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

function server(guildId = G, type = ChannelType.GuildText) {
    const posts = [], dms = [], channels = new Map();
    const message = (p) => { const m = { id: `90000000000000000${posts.length + 1}`, name: p.name, embeds: p.embeds.map((e) => e.toJSON()), buttons: p.components.flatMap((c) => c.toJSON().components.map((b) => b.custom_id)), edit: async (x) => { if (x.embeds) m.embeds = x.embeds.map((e) => e.toJSON()); } }; posts.push(m); return m; };
    for (const id of [PUBLIC, REVIEW]) channels.set(id, {
        id, type: id === PUBLIC ? type : ChannelType.GuildText, isTextBased: () => true, isThread: () => false, send: async (p) => message(p), messages: { fetch: async (mid) => posts.find((m) => m.id === mid) },
        availableTags: [], threads: { create: async (o) => message({ ...o.message, name: o.name }) },
    });
    const client = { users: { fetch: async () => ({ send: async (m) => dms.push(m.embeds[0].toJSON()) }) } };
    return { posts, dms, client, guild: { id: guildId, name: 'Maple Hollow', client, channels: { cache: channels, fetch: async (id) => channels.get(id) || null } } };
}
const author = { id: AUTHOR, toString: () => `<@${AUTHOR}>` };
/** Run a command handler; what it answered. `numbers` are its whole-number options. */
async function run(handler, { client, guild }, numbers = {}, texts = {}) {
    const said = [];
    await handler({ client, guild, guildId: guild.id, user: { id: STAFF }, member: { permissions: { has: () => true }, roles: { cache: new Map() } }, memberPermissions: { has: () => true },
        options: { getInteger: (k) => numbers[k] ?? null, getString: (k) => texts[k] ?? null, getBoolean: () => null, getUser: () => null },
        reply: async (r) => said.push(r), deferReply: async () => {}, editReply: async (r) => said.push(r) });
    return said.at(-1);
}

test('every server counts from 1, and a number is not used again after its suggestion is deleted', async () => {
    const here = server(), there = server(OTHER);
    const labels = [];
    for (const s of [here, there, here]) labels.push((await review.submitSuggestion({ ...s, user: author, text: 'More emoji', config })).label);
    assert.deepEqual(labels, ['#1', '#1', '#2']);
    assert.deepEqual(table.map((r) => r.id), [92, 93, 94], 'the database id is another matter');
    table.pop();
    assert.equal((await review.submitSuggestion({ ...here, user: author, text: 'Again', config })).label, '#3');
    assert.equal(await nextTicketNumber(G), 1, 'tickets have their own sequence');
});

test('the post, the buttons, the review card and the direct message', async () => {
    const s = server();
    config.require_approval = 1;
    const { id, label } = await review.submitSuggestion({ ...s, user: author, text: 'Movie night', config });
    assert.deepEqual([id, label], [92, '#1']);
    assert.equal(s.posts[0].embeds[0].title, 'Suggestion #1 is waiting for approval');
    assert.deepEqual(s.posts[0].buttons, ['sgr:approve:92', 'sgr:reject:92'], 'buttons keep the database id');

    const said = [];
    await handleSuggestionReviewButton({ customId: 'sgr:approve:92', guildId: G, guild: s.guild, client: s.client, user: { id: STAFF }, member: { permissions: { has: () => true } }, deferReply: async () => {}, editReply: async (r) => said.push(r.content) });
    assert.deepEqual(said, ['Suggestion #1 approved and posted for voting.']);
    assert.equal(s.posts[0].embeds[0].title, 'Suggestion #1: Approved');
    assert.equal(s.posts[1].embeds[0].title, 'Suggestion #1');
    assert.deepEqual(s.posts[1].buttons, ['suggestion_upvote_92', 'suggestion_downvote_92']);
    assert.match(s.dms[0].description, /^Your suggestion \(#1\) in \*\*Maple Hollow\*\* has been approved/);
});

test('rejecting from the card asks and answers with the number people see', async () => {
    const s = server();
    config.require_approval = 1;
    await review.submitSuggestion({ ...s, user: author, text: 'Movie night', config });
    let modal, said;
    const base = { guildId: G, guild: s.guild, client: s.client, user: { id: STAFF }, member: { permissions: { has: () => true } }, reply: async (r) => { said = r.content; }, deferReply: async () => {}, editReply: async (r) => { said = r.content; } };
    await handleSuggestionReviewButton({ ...base, customId: 'sgr:reject:92', showModal: async (m) => { modal = m.toJSON(); } });
    assert.deepEqual([modal.custom_id, modal.title], ['sgr:rejectmodal:92', 'Reject suggestion #1']);
    await handleSuggestionRejectModal({ ...base, customId: 'sgr:rejectmodal:92', fields: { getTextInputValue: () => 'Not now' } });
    assert.equal(said, 'Suggestion #1 rejected.');
    await handleSuggestionReviewButton({ ...base, customId: 'sgr:reject:404', showModal: async () => assert.fail('no form for a suggestion that is gone') });
    assert.equal(said, 'Suggestion not found.');
});

test('one sent with the form, in a forum: title, thread name and answer', async () => {
    const s = server(G, ChannelType.GuildForum);
    const answers = { suggestion_category: 'Events', suggestion_title: 'Movie night', suggestion_description: 'Every Friday', suggestion_benefit: 'Fun' };
    let said;
    await handleForumSuggestionSubmit({ guildId: G, guild: s.guild, client: s.client, user: author, fields: { getTextInputValue: (k) => answers[k] }, deferReply: async () => {}, editReply: async (r) => { said = r.content; } });
    assert.deepEqual([s.posts[0].embeds[0].title, s.posts[0].name, said], ['Suggestion #1: Movie night', '#1: Movie night', 'Your suggestion (#1) has been posted for voting.']);
});

/** Two suggestions from before the change: ids 8 and 92, the second posted as "Suggestion #92". */
async function fromBefore() {
    const s = server();
    const post = await s.guild.channels.cache.get(PUBLIC).send({ components: [], embeds: [{ toJSON: () => ({ title: 'Suggestion #92', description: 'More emoji', fields: [{ name: 'Status', value: 'Open for votes' }] }) }] });
    const row = (id, number, over) => ({ id, guild_id: G, user_id: AUTHOR, suggestion_text: `text ${id}`, is_anonymous: 0, status: 'approved', reviewed_at: null, upvotes: 0, downvotes: 0, message_id: null, channel_id: null, created_at: new Date(), suggestion_number: number, old_number: id, ...over });
    table = [row(8, 1), row(92, 2, { message_id: post.id, channel_id: PUBLIC })];
    counters.set(`suggestion_counters:${G}`, 2);
    nextId = 93;
    return s;
}

test('the commands: this server\'s number first, the old number still works, other servers\' never', async () => {
    const s = await fromBefore();
    const seen = async (id) => { const r = await run(suggest.handleView, s, { id }); return r.embeds ? r.embeds[0].toJSON().title + ' ' + r.embeds[0].toJSON().description : r.content; };
    assert.equal(await seen(2), 'Suggestion #2 text 92');
    assert.equal(await seen(92), 'Suggestion #2 text 92');
    assert.equal(await seen(93), 'Suggestion not found.');
    assert.equal((await run(suggest.handleView, server(OTHER), { id: 92 })).content, 'Suggestion not found.');
    for (let i = 0; i < 6; i++) await review.submitSuggestion({ ...s, user: author, text: `new ${i}`, config });
    assert.equal(await seen(8), 'Suggestion #8 new 5', 'number 8 of this server, not the one that was number 8 before');
    assert.equal(await seen(93), 'Suggestion not found.', 'a new one is only known by its number of this server');

    const list = (await run(suggest.handleList, s)).embeds[0].toJSON();
    assert.deepEqual(list.fields.slice(0, 3).map((f) => f.name), ['#1 - Open for votes', '#2 - Open for votes', '#3 - Open for votes']);
});

test('staff commands say the number of the server, and an old post gets it with its next change', async () => {
    const s = await fromBefore();
    assert.equal((await run(suggest.handleApprove, s, { id: 92 })).content, 'Suggestion #2 has been approved.');
    assert.equal(s.posts[0].embeds[0].title, 'Suggestion #2');
    assert.equal((await run(suggest.handleImplement, s, { id: 2 })).content, 'Suggestion #2 has been marked as implemented.');
    assert.equal((await run(suggest.handleReject, s, { id: 1 }, { reason: 'No' })).content, 'Suggestion #1 has been rejected.');
    assert.equal((await run(suggest.handleDuplicate, s, { id: 92, original_id: 8 })).content, 'Suggestion #2 has been marked as a duplicate of #1.');
    assert.equal(table[1].staff_response, 'Marked as duplicate of suggestion #1');
    assert.equal((await run(suggest.handleDuplicate, s, { id: 92, original_id: 55 })).content, 'Original suggestion #55 not found.');
    for (const f of [suggest.handleApprove, suggest.handleReject, suggest.handleImplement, suggest.handleDuplicate]) assert.equal((await run(f, s, { id: 77 }, { reason: 'x' })).content, 'Suggestion not found.');
    assert.match(s.dms[0].description, /\(#2\)/);
});

test('the dashboard list has the number to show and the id for its buttons', async () => {
    await fromBefore();
    assert.deepEqual((await listSuggestionsForDashboard(G)).map((r) => [r.id, r.number]), [[8, 1], [92, 2]]);
});

test('before the migration has run everything goes by the id, as it did', async () => {
    migrated = false;
    const s = server();
    assert.equal(await nextSuggestionNumber(G), null);
    assert.equal((await review.submitSuggestion({ ...s, user: author, text: 'More emoji', config })).label, '#92');
    assert.equal(s.posts[0].embeds[0].title, 'Suggestion #92');
    assert.equal((await findSuggestion(G, 92)).id, 92);
    migrated = true;
    Object.assign(table[0], { suggestion_number: null, old_number: null });   // made by the old code after the migration
    assert.equal(suggestionLabel(await findSuggestion(G, 92)), '#92');
    pool.execute = async () => fail('ER_LOCK_DEADLOCK');
    await assert.rejects(nextSuggestionNumber(G), { code: 'ER_LOCK_DEADLOCK' }, 'another failure is not taken for "not migrated yet"');
    pool.execute = pool.query;
});

test('a title from before: only its own number is replaced', () => {
    assert.equal(retitled('Suggestion #92: Movie night', { id: 92, suggestion_number: 2, old_number: 92 }), 'Suggestion #2: Movie night');
    assert.equal(retitled('Suggestion #4', { id: 95, suggestion_number: 4, old_number: null }), 'Suggestion #4');
});

test('the migration can run twice: the second run adds nothing', async () => {
    const have = new Set(), changes = [];
    const db = { query: async (sql, p = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (/information_schema/.test(s)) return [have.has(p[0]) ? [1] : []];
        if (/^ALTER/.test(s)) { changes.push(s); have.add(s.match(/ADD (?:COLUMN|UNIQUE KEY) (\w+)/)[1]); }
        return [{ affectedRows: 0 }];
    } };
    const log = console.log; console.log = () => {};
    try { await up(db); assert.equal(changes.length, 3); await up(db); } finally { console.log = log; }
    assert.equal(changes.length, 3);
});

test('nothing shows people a database id any more', () => {
    for (const f of ['core/suggestion-manager.js', 'core/suggestion-review.js', 'core/suggestion-tags.js', 'commands/community/engage-suggest-handler.js', 'interactions/buttons/suggestion_review.js', 'interactions/modals/forum_submit_handlers.js']) {
        assert.doesNotMatch(fs.readFileSync(path.join(import.meta.dirname, '..', f), 'utf8'), /#\$\{(suggestionId|suggestion\.id)\}/, f);
    }
});
