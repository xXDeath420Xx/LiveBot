/*
 * /api/public/threats/* (dashboard/routes/public/threats.js), open to everybody. /global-bans gave one record per banned person: a code
 * for the account, what for, and the second of the ban, lifted bans too. It gives counts now, and no count shows a single ban either.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { threatsRouter, inTens } from '../dashboard/routes/public/threats.js';

const NOW = Date.UTC(2026, 4, 14, 15, 30);
const MONTH = Date.UTC(2026, 4, 1);
const DAY = 86_400_000;
const ban = (category, severity, more = {}) => ({
    category, severity, active: 1, created_at: MONTH - DAY, updated_at: MONTH - DAY, expires_at: null,
    user_id: '100000000000000009', reporter_name: 'Sam', source_guild_id: '100000000000000001', ...more,
});
const many = (n, ...args) => Array.from({ length: n }, () => ban(...args));

/** Stands in for the database: the conditions the query really has decide which rows count. */
const fakeDb = (rows) => ({
    async execute(sql, params = []) {
        if (/FROM phishing_domains/.test(sql)) return [[{ n: 12, newest: new Date(NOW) }]];
        if (/FROM blocked_images/.test(sql)) return [[{ n: 3 }]];
        assert.match(sql, /FROM global_ban_entries/);
        const where = /WHERE ([\s\S]+?)\s+GROUP BY/.exec(sql)[1].replace(/\s+/g, ' ');
        assert.equal(where, 'created_at < ? AND (active = 1 OR updated_at >= ?) AND (expires_at IS NULL OR expires_at > ?)');
        const [a, b, c] = params.map(Number);
        const hit = rows.filter((r) => r.created_at < a && (r.active || r.updated_at >= b) && (!r.expires_at || r.expires_at > c));
        const groups = new Map();
        for (const r of hit) { const k = `${r.category} ${r.severity}`; groups.set(k, { category: r.category, severity: r.severity, n: (groups.get(k)?.n || 0) + 1 }); }
        return [[...groups.values()]];
    },
});
async function get(db, path, at = NOW) {
    const app = express().use('/api/public/threats', threatsRouter({ db, now: () => at }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/public/threats${path}`);
        const text = await res.text();
        return { status: res.status, text, body: JSON.parse(text) };
    } finally { server.close(); }
}

test('the shared bans are counts: the bans of the start of the month in tens, nothing about a person, no time', async () => {
    const db = fakeDb([
        ...many(72, 'spam', 'high'), ...many(26, 'scam', 'high'), ...many(12, 'phishing', 'high'), ban('raid', 'critical'), ban('other', 'low'), ...many(9, 'harassment', 'medium'),
        ...many(6, 'spam', 'high', { active: 0 }), ...many(6, 'spam', 'high', { expires_at: MONTH - 1000 }), ...many(6, 'spam', 'high', { created_at: MONTH + 60_000, updated_at: MONTH + 60_000 }),
    ]);
    const { status, body, text } = await get(db, '/global-bans');
    assert.equal(status, 200);
    assert.deepEqual([body.count, body.by_category, body.by_severity, body.as_of], [120, { spam: 70, scam: 30, phishing: 10, other: 10 }, { high: 110, other: 10 }, '2026-05-01']);
    assert.deepEqual(Object.keys(body).sort(), ['as_of', 'by_category', 'by_severity', 'count', 'note']);
    assert.doesNotMatch(text, /\d{15}|[0-9a-f]{16}|\d\d:\d\d|Sam|manual/i);

    const stats = (await get(db, '/stats')).body;
    assert.deepEqual(stats.global_bans, { count: 120, as_of: '2026-05-01' }, 'not when the newest was added');
    assert.deepEqual([stats.phishing_domains.count, stats.blocked_images.count], [12, 3]);
});

test('a ban that is added, lifted or runs out changes nothing until the next month, also not for somebody who asks before and after', async () => {
    const rows = [...many(15, 'spam', 'high'), ...many(14, 'harassment', 'low'), ban('harassment', 'low', { expires_at: NOW + 3_600_000 })];
    const db = fakeDb(rows);
    const ask = async (at) => { const { count, by_category, by_severity } = (await get(db, '/global-bans', at)).body; return { count, by_category, by_severity }; };
    const before = await ask(NOW);
    assert.deepEqual(before, { count: 30, by_category: { spam: 20, harassment: 20 }, by_severity: { high: 20, low: 20 } });
    rows.push(ban('scam', 'high', { created_at: NOW, updated_at: NOW }));
    assert.deepEqual(await ask(NOW + 6 * 60_000), before, 'a new one');
    Object.assign(rows[0], { active: 0, updated_at: NOW + 7 * 60_000 });   // an appeal is accepted
    assert.deepEqual(await ask(NOW + 13 * 60_000), before, 'one that was lifted a few minutes ago');
    assert.deepEqual(await ask(NOW + 2 * 3_600_000), before, 'one that ran out an hour ago');
    assert.deepEqual(await ask(Date.UTC(2026, 5, 1, 0, 5)), { count: 30, by_category: { spam: 10, other: 20 }, by_severity: { high: 20, low: 10 } }, 'then they all count at once');
});

test('a kind with fewer than ten is never shown, and "other" never gives one away', () => {
    assert.deepEqual(inTens({ spam: 84, raid: 2, other: 50 }), { spam: 80, other: 50 });
    assert.deepEqual(inTens({ spam: 84, scam: 30, raid: 2 }), { spam: 80, other: 30 }, 'two alone would be the raids');
    assert.deepEqual(inTens({ spam: 84, other: 3 }), { other: 90 });
    assert.deepEqual(inTens({ spam: 10, scam: 12 }), { scam: 10, spam: 10 });
    assert.deepEqual(inTens({}), {});
});

test('fewer than ten bans in all: no numbers', async () => {
    const { body } = await get(fakeDb(many(9, 'spam', 'high')), '/global-bans');
    assert.deepEqual([body.count, body.by_category, body.by_severity], [null, {}, {}]);
});

test('when the database fails, the answer does not repeat its message', async () => {
    const broken = { execute: async () => { throw new Error("Unknown column 'secret_column' in 'field list'"); } };
    for (const path of ['/global-bans', '/stats', '/domains']) {
        const { status, text } = await get(broken, path);
        assert.equal(status, 500);
        assert.doesNotMatch(text, /column/i, path);
    }
});
