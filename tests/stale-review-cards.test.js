// Stale review cards (jobs/stale-review-cards.js): close after 7 days, edit the card (or leave it), weekly summary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeStaleReviews, sendWeeklySummaries, closedTitle, closeCard, summarise, CLOSED_BY, CLOSED_TEXT, EDIT_MAX_DAYS } from '../jobs/stale-review-cards.js';
import { LOG_ACTIONS } from '../core/log-actions.js';

const DAY = 86_400_000;

/** A fake pool over name_filter_reviews + phishing_detections rows, answering the job's statements. */
function fakeDb({ reviews = [], detections = [] } = {}) {
    const calls = [];
    return {
        calls, reviews, detections,
        async execute(sql, args = []) {
            calls.push([sql.replace(/\s+/g, ' ').trim(), args]);
            if (/^SELECT guild_id, user_id, kind, filter_id, found_at FROM name_filter_reviews/.test(sql.trim())) {
                return [reviews.filter(r => r.status === 'pending' && Date.now() - r.found_at.getTime() > 7 * DAY).map(r => ({ ...r }))];
            }
            if (/^UPDATE name_filter_reviews SET status = 'skipped'/.test(sql.trim())) {
                const [by, detail, g, u, k] = args;
                const r = reviews.find(x => x.guild_id === g && x.user_id === u && x.kind === k && x.status === 'pending');
                if (!r) return [{ affectedRows: 0 }];
                Object.assign(r, { status: 'skipped', decided_by: by, detail, decided_at: new Date() });
                return [{ affectedRows: 1 }];
            }
            if (/FROM phishing_detections WHERE id = \?/.test(sql)) {
                const d = detections.find(x => x.id === args[0] && x.guild_id === args[1]);
                return [[d ? { ch: d.card?.channel ?? null, msg: d.card?.message ?? null, sup: d.superseded_at ?? null, created_at: d.created_at } : undefined].filter(Boolean)];
            }
            if (/^UPDATE phishing_detections SET evidence/.test(sql.trim())) {
                const d = detections.find(x => x.id === args[3] && x.guild_id === args[4]);
                if (d) Object.assign(d, { superseded_at: args[0], stale_closed_at: args[1], stale_card: args[2] });
                return [{ affectedRows: d ? 1 : 0 }];
            }
            if (/SELECT guild_id, kind, COUNT\(\*\) AS n FROM name_filter_reviews/.test(sql)) {
                const m = new Map();
                for (const r of reviews.filter(x => x.decided_by === args[0])) { const k = `${r.guild_id}|${r.kind}`; m.set(k, (m.get(k) || 0) + 1); }
                return [[...m].map(([k, n]) => ({ guild_id: k.split('|')[0], kind: k.split('|')[1], n }))];
            }
            throw new Error(`unexpected SQL: ${sql}`);
        },
    };
}

/** A guild whose channel holds one card message. */
function fakeGuild(id, { messageId = 'm1', editFails = false } = {}) {
    const edits = [];
    const msg = {
        embeds: [{ title: '🚩 Obfuscated link: left up for review', fields: [], data: { title: '🚩 Obfuscated link: left up for review', fields: [] }, toJSON() { return this.data; } }],
        async edit(p) { if (editFails) throw new Error('Missing Access'); edits.push(p); },
    };
    const channel = { messages: { fetch: async (mid) => (mid === messageId ? msg : null) } };
    return { id, edits, channels: { cache: new Map([['c1', channel]]), fetch: async () => null } };
}

test('the card title says it was closed', () => {
    assert.equal(closedTitle('🚩 Obfuscated link: left up for review'), `Obfuscated link: ${CLOSED_TEXT}`);
    assert.equal(closedTitle('Review'), `Review: ${CLOSED_TEXT}`);
    assert.equal(closedTitle(null), `Review: ${CLOSED_TEXT}`);
});

test('rows pending over 7 days are closed and their card edited; fresh rows and decided rows are left alone', async () => {
    const now = Date.now();
    const db = fakeDb({
        reviews: [
            { guild_id: 'g1', user_id: 'u1', kind: 'message', filter_id: 10, status: 'pending', found_at: new Date(now - 8 * DAY) },
            { guild_id: 'g1', user_id: 'u2', kind: 'message', filter_id: 11, status: 'pending', found_at: new Date(now - 2 * DAY) },
            { guild_id: 'g1', user_id: 'u3', kind: 'message', filter_id: 12, status: 'banned', found_at: new Date(now - 20 * DAY) },
            { guild_id: 'g2', user_id: 'u4', kind: 'name', filter_id: 3, status: 'pending', found_at: new Date(now - 9 * DAY) },
        ],
        detections: [{ id: 10, guild_id: 'g1', card: { channel: 'c1', message: 'm1' }, created_at: new Date(now - 8 * DAY) }],
    });
    const g1 = fakeGuild('g1');
    const r = await closeStaleReviews({ db, getGuild: (id) => (id === 'g1' ? g1 : null), now });
    assert.equal(r.closed, 2);
    assert.equal(r.guilds, 2);
    assert.deepEqual(r.cards, { edited: 1, tooOld: 0, missing: 0 });
    assert.deepEqual(db.reviews.map(x => x.status), ['skipped', 'pending', 'banned', 'skipped']);
    assert.equal(db.reviews[0].decided_by, CLOSED_BY);
    assert.equal(db.reviews[0].detail, CLOSED_TEXT);
    assert.equal(g1.edits.length, 1);
    assert.deepEqual(g1.edits[0].components, [], 'buttons removed');
    const e = g1.edits[0].embeds[0].toJSON();
    assert.equal(e.title, `Obfuscated link: ${CLOSED_TEXT}`);
    assert.ok(e.fields.some(f => f.name === 'Then'));
    assert.equal(db.detections[0].stale_card, 'edited');
    assert.ok(db.detections[0].superseded_at, 'later automatic actions leave the card alone');
    // a second pass finds nothing
    assert.equal((await closeStaleReviews({ db, getGuild: () => g1, now })).closed, 0);
});

test('cards too old to edit, or that cannot be fetched or edited, are left as they are (the row still closes)', async () => {
    const now = Date.now();
    const db = fakeDb({
        reviews: [
            { guild_id: 'g1', user_id: 'a', kind: 'message', filter_id: 1, status: 'pending', found_at: new Date(now - 40 * DAY) },
            { guild_id: 'g1', user_id: 'b', kind: 'message', filter_id: 2, status: 'pending', found_at: new Date(now - 8 * DAY) },
            { guild_id: 'g3', user_id: 'c', kind: 'message', filter_id: 3, status: 'pending', found_at: new Date(now - 8 * DAY) },
        ],
        detections: [
            { id: 1, guild_id: 'g1', card: { channel: 'c1', message: 'm1' }, created_at: new Date(now - (EDIT_MAX_DAYS + 10) * DAY) },
            { id: 2, guild_id: 'g1', card: { channel: 'c1', message: 'gone' }, created_at: new Date(now - 8 * DAY) },
            { id: 3, guild_id: 'g3', card: { channel: 'c1', message: 'm1' }, created_at: new Date(now - 8 * DAY) },
        ],
    });
    const g1 = fakeGuild('g1');
    const r = await closeStaleReviews({ db, getGuild: (id) => (id === 'g1' ? g1 : null), now });
    assert.equal(r.closed, 3);
    assert.deepEqual(r.cards, { edited: 0, tooOld: 1, missing: 2 });
    assert.equal(g1.edits.length, 0);
    assert.deepEqual(db.detections.map(d => d.stale_card), ['too-old', 'missing', 'missing']);
    assert.equal(await closeCard(fakeGuild('g', { editFails: true }), { channelId: 'c1', messageId: 'm1' }, { foundAt: new Date(now - DAY), now }), 'missing');
});

test('a staff decision that lands first wins', async () => {
    const now = Date.now();
    const db = fakeDb({ reviews: [{ guild_id: 'g1', user_id: 'u1', kind: 'message', filter_id: 10, status: 'pending', found_at: new Date(now - 8 * DAY) }] });
    const realExecute = db.execute.bind(db);
    db.execute = async (sql, args) => {
        if (/^UPDATE name_filter_reviews SET status = 'skipped'/.test(sql.trim())) db.reviews[0].status = 'safe';   // staff clicked Dismiss meanwhile
        return realExecute(sql, args);
    };
    const r = await closeStaleReviews({ db, getGuild: () => null, now });
    assert.equal(r.closed, 0);
    assert.equal(db.reviews[0].status, 'safe');
});

test('weekly: one summary per server with closed reviews, through the log action automod.reviewsClosed', async () => {
    assert.ok(LOG_ACTIONS.automod.some(a => a.key === 'automod.reviewsClosed'));
    const db = fakeDb({
        reviews: [
            { guild_id: 'g1', user_id: 'a', kind: 'message', status: 'skipped', decided_by: CLOSED_BY },
            { guild_id: 'g1', user_id: 'b', kind: 'name', status: 'skipped', decided_by: CLOSED_BY },
            { guild_id: 'g1', user_id: 'c', kind: 'message', status: 'skipped', decided_by: CLOSED_BY },
            { guild_id: 'g2', user_id: 'd', kind: 'avatar', status: 'skipped', decided_by: CLOSED_BY },
            { guild_id: 'g3', user_id: 'e', kind: 'message', status: 'safe', decided_by: 'staff1' },
            { guild_id: 'gone', user_id: 'f', kind: 'message', status: 'skipped', decided_by: CLOSED_BY },
        ],
    });
    const posts = [];
    const n = await sendWeeklySummaries({ db, getGuild: (id) => (id === 'gone' ? null : { id }), post: async (g, d) => posts.push([g.id, d]) });
    assert.equal(n, 2);
    assert.deepEqual(posts.map(p => p[0]), ['g1', 'g2']);
    assert.match(posts[0][1].description, /^3 reviews had no staff action for 7 days/);
    assert.deepEqual(posts[0][1].fields, [['Message threats', 2], ['Name filter', 1], ['Closed', 3]]);
    assert.match(posts[1][1].description, /^1 review had no staff action/);
    assert.deepEqual(summarise([{ guild_id: 'x', kind: 'name', n: '2' }]).get('x'), { total: 2, byKind: { name: 2 } });
});
