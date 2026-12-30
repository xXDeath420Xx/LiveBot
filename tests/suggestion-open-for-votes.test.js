import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChannelFlags, ChannelType } from 'discord.js';

/*
 * A server that does not ask for staff approval posts a suggestion at once. It used to say "Status: Approved" although
 * nobody had approved it. It is "Open for votes" until staff decide, everywhere people read it, and staff can still
 * approve, reject or implement it. An in-memory table and fake channels: no database, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const review = await import('../core/suggestion-review.js');
const { default: SuggestionManager } = await import('../core/suggestion-manager.js');
const { shownStatus } = await import('../core/suggestion-tag-helpers.js');
const { handleSuggestionUpvote } = await import('../interactions/buttons/suggestion_upvote.js');
const { handleForumSuggestionSubmit } = await import('../interactions/modals/forum_submit_handlers.js');
const suggest = await import('../commands/community/engage-suggest-handler.js');
const { loadManageSection } = await import('../dashboard/services/manage-sections.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

const G = '200000000000000001', AUTHOR = '300000000000000001', STAFF = '300000000000000002', TEXT = '400000000000000001', FORUM = '400000000000000002';
const config = { guild_id: G, enabled: 1, require_approval: 0, suggestions_channel_id: TEXT, staff_review_channel_id: null, approved_role_id: null };
let table;
const real = { execute: pool.execute, query: pool.query };
const add = (user_id, suggestion_text, is_anonymous, status, reviewed_at = null) => {
    const row = { id: table.length + 1, guild_id: G, user_id, suggestion_text, is_anonymous: Number(is_anonymous), status, reviewed_by: null, reviewed_at, staff_response: null, upvotes: 0, downvotes: 0, message_id: null, channel_id: null, created_at: new Date() };
    table.push(row);
    return row;
};
pool.query = pool.execute = async (sql, p = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    const byId = (id) => table.find(r => r.id === id);
    if (/^INSERT INTO suggestions/.test(s)) return [{ insertId: add(p[1], p[2], p[3], p[4]).id }];
    if (/suggestion_number = \? OR old_number = \?/.test(s)) return [table.filter(r => r.id === p[1])];
    if (/FROM suggestion_config/.test(s)) return [[config]];
    if (/^UPDATE suggestions SET message_id/.test(s)) { Object.assign(byId(p[2]), { message_id: p[0], channel_id: p[1] }); return [{}]; }
    if (/^UPDATE suggestions SET status/.test(s)) { Object.assign(byId(p[3]), { status: p[0], staff_response: p[1], reviewed_by: p[2], reviewed_at: new Date() }); return [{}]; }
    if (/^UPDATE suggestions SET upvotes/.test(s)) { Object.assign(byId(p[2]), { upvotes: p[0], downvotes: p[1] }); return [{}]; }
    if (/^SELECT status, reviewed_at IS NOT NULL/.test(s)) return [table.map(r => ({ status: r.status, reviewed_at: r.reviewed_at ? 1 : 0, c: 1 }))];
    if (/^SELECT vote_type FROM suggestion_votes/.test(s)) return [[]];
    if (/FROM suggestion_votes/.test(s)) return [[{ upvotes: '1', downvotes: '0' }]];
    if (/COALESCE\(SUM\(upvotes\)/.test(s)) return [[{ up: 1, down: 0 }]];
    if (/ FROM suggestions( s)? WHERE/.test(s) && !/WHERE id = \?/.test(s)) {
        let rows = [...table];
        if (/status = 'approved' AND \w+\.reviewed_at IS NULL/.test(s)) rows = rows.filter(r => r.status === 'approved' && !r.reviewed_at);
        else if (/status = 'approved' AND \w+\.reviewed_at IS NOT NULL/.test(s)) rows = rows.filter(r => r.status === 'approved' && r.reviewed_at);
        else if (/status = \?/.test(s)) rows = rows.filter(r => r.status === p[1]);
        return [rows];
    }
    if (/FROM suggestions WHERE id = \?/.test(s)) return [table.filter(r => r.id === p[0])];
    return [[]];
};
test.beforeEach(() => { table = []; });
test.after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

/** A text channel and a forum; `posts` holds every message with its embed as it stands, `dms` what the author got. */
function server({ tags = [], requireTag = false } = {}) {
    const posts = [], dms = [];
    const message = (payload, over = {}) => {
        const m = { id: `90000000000000000${posts.length + 1}`, embeds: payload.embeds.map(e => e.toJSON()), edit: async (p) => { if (p.embeds) m.embeds = p.embeds.map(e => e.toJSON()); }, ...over };
        posts.push(m);
        return m;
    };
    const channels = new Map();
    channels.set(TEXT, { id: TEXT, type: ChannelType.GuildText, isThread: () => false, send: async (p) => message(p), messages: { fetch: async (id) => posts.find(m => m.id === id) } });
    const forum = {
        id: FORUM, type: ChannelType.GuildForum, availableTags: tags.map(name => ({ id: `tag:${name}`, name })), flags: { has: (f) => requireTag && f === ChannelFlags.RequireTag },
        threads: { create: async (o) => {
            const m = message(o.message, { tags: o.appliedTags });
            channels.set(m.id, { id: m.id, parent: forum, isThread: () => true, messages: { fetch: async () => m }, setAppliedTags: async (ids) => { m.tags = ids; } });
            return { id: m.id };
        } },
    };
    channels.set(FORUM, forum);
    const client = { users: { fetch: async () => ({ send: async (m) => { dms.push(m.embeds[0].toJSON()); } }) } };
    return { posts, dms, client, guild: { id: G, name: 'Test server', client, channels: { cache: channels, fetch: async (id) => channels.get(id) ?? null } } };
}
const field = (embed, name) => embed.fields.find(f => f.name === name)?.value;
const user = { id: AUTHOR, toString: () => `<@${AUTHOR}>` };

test('it is posted as open for votes, and the post says its number and time once', async () => {
    const { posts, client, guild } = server();
    await review.submitSuggestion({ client, guild, user, text: 'More emoji', config });
    const embed = posts[0].embeds[0];
    assert.equal(field(embed, 'Status'), 'Open for votes');
    assert.equal(embed.title, 'Suggestion #1');
    assert.ok(embed.timestamp);
    assert.deepEqual(embed.fields.map(f => f.name), ['Submitted By', 'Status'], 'no second date');
    assert.equal(embed.footer, undefined, 'no second number');
    assert.equal(shownStatus(table[0]), 'open');
});

test('members can vote on it, and staff can still approve it: the post and the author then hear "approved"', async () => {
    const { posts, dms, client, guild } = server();
    await review.submitSuggestion({ client, guild, user, text: 'More emoji', config });
    let reply;
    await handleSuggestionUpvote({ customId: 'suggestion_upvote_1', guild, client, user: { id: STAFF }, reply: async (r) => { reply = r.content; } });
    assert.match(reply, /recorded/);
    assert.equal(field(posts[0].embeds[0], 'Status'), 'Open for votes', 'a vote does not change it');
    assert.equal(dms.length, 0);

    assert.deepEqual(await review.approveSuggestion({ client, guild, suggestionId: 1, reviewerId: STAFF }), { ok: true, posted: false });
    assert.equal(posts.length, 1, 'not posted a second time');
    assert.equal(field(posts[0].embeds[0], 'Status'), 'Approved');
    assert.match(dms[0].description, /has been approved/);
    assert.equal(shownStatus(table[0]), 'approved');

    await review.implementSuggestion({ client, guild, suggestionId: 1, reviewerId: STAFF });
    assert.equal(field(posts[0].embeds[0], 'Status'), 'Implemented');
});

test('one sent with the form keeps its author and category when staff decide', async () => {
    const { posts, client, guild } = server();
    const answers = { suggestion_category: 'Events', suggestion_title: 'Movie night', suggestion_description: 'Every Friday', suggestion_benefit: 'Fun' };
    await handleForumSuggestionSubmit({ guildId: G, guild, client, user, fields: { getTextInputValue: (k) => answers[k] }, deferReply: async () => {}, editReply: async () => {} });
    assert.equal(field(posts[0].embeds[0], 'Status'), 'Open for votes');
    assert.equal(posts[0].embeds[0].footer, undefined);
    await review.approveSuggestion({ client, guild, suggestionId: 1, reviewerId: STAFF });
    assert.deepEqual(posts[0].embeds[0].fields.map(f => [f.name, f.value]), [['Category', 'Events'], ['Submitted By', `<@${AUTHOR}>`], ['Status', 'Approved'], ['Community Benefit', 'Fun']]);
});

test('forum tags: "Open for votes" when the forum has it, "Approved" once approved', async () => {
    const tagsOf = async (options) => {
        const { posts, client, guild } = server(options);
        const id = (await review.submitSuggestion({ client, guild, user, text: 'More emoji', config: { ...config, suggestions_channel_id: FORUM } })).id;
        const before = posts[0].tags;
        await new SuggestionManager(client).refreshTags(guild, id);
        const refreshed = posts[0].tags;
        await review.approveSuggestion({ client, guild, suggestionId: id, reviewerId: STAFF });
        return [before, refreshed, posts[0].tags];
    };
    assert.deepEqual(await tagsOf({ tags: ['Open for votes', 'Approved'] }), [['tag:Open for votes'], ['tag:Open for votes'], ['tag:Approved']]);
    assert.deepEqual(await tagsOf({ tags: ['Pending', 'Approved'] }), [[], [], ['tag:Approved']]);
    assert.deepEqual((await tagsOf({ tags: ['Pending', 'Approved'], requireTag: true }))[0], ['tag:Approved'], 'a forum that wants a tag still gets one, or the post would fail');
});

test('/engage suggest view and list say it too, and the list can ask for either', async () => {
    const { client, guild } = server();
    add(AUTHOR, 'Nobody decided', 0, 'approved');
    add(AUTHOR, 'Staff said yes', 0, 'approved', new Date());
    const run = async (handler, { id = null, status = null }) => {
        let out;
        await handler({ client, guild, guildId: G, options: { getInteger: () => id, getString: (k) => (k === 'status' ? status : null), getUser: () => null }, reply: async (r) => { out = r.embeds[0].toJSON(); } });
        return out;
    };
    const view = await run(suggest.handleView, { id: 1 });
    assert.equal(field(view, 'Status'), 'Open for votes');
    assert.equal(field(view, 'Date'), undefined);
    assert.equal(view.footer, undefined);
    assert.equal(field(await run(suggest.handleView, { id: 2 }), 'Status'), 'Approved');
    const names = async (status) => (await run(suggest.handleList, { status })).fields.map(f => f.name);
    assert.deepEqual(await names(null), ['#1 - Open for votes', '#2 - Approved']);
    assert.deepEqual(await names('open'), ['#1 - Open for votes']);
    assert.deepEqual(await names('approved'), ['#2 - Approved']);
});

test('the dashboard: its own count, filter and pill, and Approve on it', async () => {
    const { guild } = server();
    add(AUTHOR, 'Nobody decided', 0, 'approved');
    add(AUTHOR, 'Staff said yes', 0, 'approved', new Date());
    add(AUTHOR, 'Waiting', 0, 'pending');
    const views = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/views');
    const page = async (query) => {
        const data = await loadManageSection('suggestions', G, guild, query);
        const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/suggestions.ejs'), { guild: { ...guild, members: {} }, channels: [], roles: [], suggestionConfig: config, ...data });
        const rows = [...html.matchAll(/<tr>\s*<td data-label="Number"[\s\S]*?<\/tr>/g)].map(m => m[0]);
        return { data, html, rows };
    };
    const all = await page({});
    assert.deepEqual(all.data.suggestionStats, { pending: 1, open: 1, approved: 1, rejected: 0, implemented: 0 });
    assert.match(all.html, /<dt>Open for votes<\/dt><dd class="cf-kpi-value">1<\/dd>/);
    const [open, approved] = all.rows;
    assert.match(open, /<span class="cf-pill is-info">Open for votes<\/span>/);
    for (const action of ['approve', 'reject', 'implement']) assert.match(open, new RegExp(`suggestions/${action}"`));
    assert.match(approved, /<span class="cf-pill is-ok">Approved<\/span>/);
    assert.doesNotMatch(approved, /suggestions\/approve"/);

    const filtered = await page({ status: 'open' });
    assert.equal(filtered.rows.length, 1);
    assert.match(filtered.html, /<option value="open" selected>Open for votes<\/option>/);
});
