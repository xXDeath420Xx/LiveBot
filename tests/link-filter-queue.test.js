import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';
import { classifyMessage } from '../core/link-policy.js';
import { isSafeDomain } from '../core/safe-domains.js';

/*
 * The link filter lets GIFs through, but not the ones Discord's own picker sends now (klipy.com): 248 of the 249 links
 * waiting for a decision were GIFs, one entry for every post, although the page says "you are asked about each new site
 * once". A site waits once now, until somebody decides.
 */
const G = '100000000000000701';
let rows = [];
const realExecute = pool.execute;
pool.execute = async (sql, args = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/FROM link_policy_config WHERE guild_id/.test(q) && /^SELECT/.test(q)) return [[{ guild_id: G, enabled: 1, unknown_action: 'review', monetisation_action: 'review', blocked_action: 'delete' }]];
    if (/^SELECT id FROM link_policy_decisions/.test(q)) return [rows.filter((r) => r.domain === args[1] && r.decision === 'pending')];
    if (/^INSERT INTO link_policy_decisions/.test(q)) { rows.push({ id: rows.length + 1, domain: args[7], decision: args[12] }); return [{ insertId: rows.length }]; }
    if (/^SELECT/i.test(q)) return [[]];
    return [{ affectedRows: 1 }];
};
after(async () => { pool.execute = realExecute; await pool.end().catch(() => {}); });
beforeEach(() => { rows = []; });
const { checkMessage } = await import('../core/link-filter.js');
const { up: settleWaitingGifs } = await import('../migrations/575_settle_waiting_gif_links.js');

function post(content) {
    const guild = { id: G, ownerId: '1', channels: { cache: new Collection() } };
    const message = {
        id: '1', guild, content, author: { id: '100000000000000702', bot: false }, channel: { id: '100000000000000703', guild, parentId: null },
        attachments: new Collection(), deleted: false, delete: async () => { message.deleted = true; },
    };
    message.member = { id: message.author.id, guild, permissions: { has: () => false }, roles: { cache: new Collection() } };
    return message;
}

test('a GIF from Discord\'s picker is a GIF', async () => {
    for (const url of ['https://klipy.com/gifs/hello-12', 'https://static.klipy.com/ii/a/b.gif']) {
        assert.equal(classifyMessage(url).verdict, 'allow', url);
        assert.ok(isSafeDomain(url), url);
        await checkMessage(post(url));
    }
    assert.equal(rows.length, 0);
});

test('an unknown site is queued once while it waits, and again only after a decision', async () => {
    for (let i = 0; i < 4; i++) {
        const m = post(`look https://www.some-shop.com/item/${i}`);
        assert.equal(await checkMessage(m), false);
        assert.equal(m.deleted, false, 'the message stays up');
    }
    await checkMessage(post('https://another-shop.com'));
    assert.deepEqual(rows.map((r) => r.domain), ['some-shop.com', 'another-shop.com']);
    rows[0].decision = 'approved';
    await checkMessage(post('https://some-shop.com/x'));
    assert.equal(rows.length, 3);
});

test('the GIFs already waiting are settled, and nothing else is', async () => {
    const waiting = [
        { domain: 'klipy.com', decision: 'pending' }, { domain: 'klipy.com', decision: 'pending' },
        { domain: 'some-shop.com', decision: 'pending' }, { domain: 'klipy.com', decision: 'removed' },
    ];
    const db = { query: async (sql, [domain]) => {
        assert.match(sql, /^UPDATE link_policy_decisions SET decision = 'approved', decided_at = NOW\(\) WHERE decision = 'pending' AND domain = \?$/);
        for (const r of waiting) if (r.decision === 'pending' && r.domain === domain) r.decision = 'approved';
    } };
    await settleWaitingGifs(db);
    await settleWaitingGifs(db);
    assert.deepEqual(waiting.map((r) => r.decision), ['approved', 'approved', 'pending', 'removed']);
});
