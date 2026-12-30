/*
 * /docs/open-data explains the open addresses about scams (dashboard/content/open-data.js). It must say what they really answer, name
 * the projects the lists come from, and promise nothing to programs as long as those are turned away.
 */
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import pool from '../utils/db.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { inline } from '../dashboard/content/guides/index.js';
import * as openData from '../dashboard/content/open-data.js';

const ROOT = path.join(import.meta.dirname, '..');
const VIEWS = path.join(ROOT, 'dashboard/views');
const DAY = 86_400_000;

// The scam list and the ban list of these tests. `rows` is what /threats/domains finds; the conditions of the query decide which.
let rows = [];
let asked = null;
const answer = async (sql, args = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/SELECT domain, source, added_at FROM phishing_domains/.test(q)) {
        asked = { q, args };
        const hidden = args.slice(1);
        const most = Number(/LIMIT (\d+)$/.exec(q)[1]);
        return [rows.filter((r) => r.added_at >= args[0] && !hidden.includes(r.source)).sort((a, b) => b.added_at - a.added_at).slice(0, most)];
    }
    if (/FROM phishing_domains WHERE domain IN/.test(q)) return [[]];
    if (/FROM global_ban_entries/.test(q)) return [[{ category: 'spam', severity: 'high', n: 9 }]];
    if (/COUNT\(\*\) AS n/.test(q)) return [[{ n: 4, newest: new Date() }]];
    return [[]];
};
const real = [pool.execute, pool.query];
pool.execute = answer;
pool.query = answer;

const { threatsRouter } = await import('../dashboard/routes/public/threats.js');
const { default: scams } = await import('../dashboard/routes/public/scams.js');
const { default: checkurl } = await import('../dashboard/routes/public/checkurl.js');
const app = express().use('/api/public', checkurl).use('/api/public/scams', scams).use('/api/public/threats', threatsRouter({ db: { execute: answer } }));
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const get = async (url) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { redirect: 'manual' }); return { status: r.status, to: r.headers.get('location'), body: await r.json().catch(() => null) }; };
after(async () => { server.close(); [pool.execute, pool.query] = real; await pool.end().catch(() => {}); });

const engine = createViewEngine({ viewsDir: VIEWS, publicDir: path.join(ROOT, 'dashboard/public'), cache: false });
const page = (data = openData) => engine.renderFile(path.join(VIEWS, 'docs-open-data.ejs'), { user: null, clientId: '1', data, inline });
const text = (html) => html.slice(html.indexOf('<main')).replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]*>/g, ' ').replace(/&#34;|&quot;/g, '"').replace(/\s+/g, ' ');

test('every address answers with exactly the fields the page explains', async () => {
    rows = [{ domain: 'scam.example', source: 'manual', added_at: new Date() }];
    for (const a of openData.ADDRESSES) {
        const { status, body } = await get(a.path + a.query(Date.now()));
        assert.equal(status, 200, a.id);
        const named = a.fields.flatMap(([names]) => names.split(', '));
        assert.deepEqual(named.filter((n) => !n.includes('.')).sort(), Object.keys(body).sort(), a.id);
        for (const n of named.filter((x) => x.includes('.'))) assert.ok(n.split('[].')[1] in body[n.split('[].')[0]][0], n);
        assert.ok(page().includes(`href="${a.path}`), a.path);
    }
    const link = await get('/api/public/checkurl?url=https://example.com/page');
    assert.deepEqual(Object.keys(link.body).sort(), Object.keys((await get('/api/public/scams/lookup?domain=example.com')).body).sort(), 'the same answer');
    assert.deepEqual([(await get('/api/public/')).status, (await get('/api/public/')).to], [302, '/docs/open-data']);
});

test('scam domains: added since then, the newest first, none of a list without a licence, and it says when it was cut', async () => {
    const now = Date.now();
    const row = (domain, source, days) => ({ domain, source, added_at: new Date(now - days * DAY) });
    rows = [row('old.example', 'phishing-database', 3), row('new.example', 'phishing-database', 0.1), row('mid.example', 'discord-phishing-links', 0.5), row('third.example', 'discord-antiscam', 0.2)];
    const day = (await get('/api/public/threats/domains')).body;
    assert.deepEqual([day.items.map((i) => i.domain), day.count, day.cut], [['new.example', 'mid.example'], 2, false], 'the last 24 hours');
    const since = (await get(`/api/public/threats/domains?since=${new Date(now - 5 * DAY).toISOString()}`)).body;
    assert.deepEqual(since.items.map((i) => i.domain), ['new.example', 'mid.example', 'old.example']);
    assert.deepEqual(Object.keys(since.sources).sort(), ['discord-phishing-links', 'manual', 'phishing-database']);
    for (const s of ['discord-phishing-links', 'phishing-database']) assert.ok(since.sources[s].licence === 'MIT' && since.sources[s].copyright.startsWith('©') && since.sources[s].licence_url.startsWith(since.sources[s].url), s);

    rows = Array.from({ length: openData.MOST_DOMAINS + 5 }, (_, i) => row(`n${i}.example`, 'phishing-database', i / 1e6));
    const many = (await get('/api/public/threats/domains')).body;
    assert.deepEqual([many.items.length, many.count, many.cut], [openData.MOST_DOMAINS, openData.MOST_DOMAINS, true]);
    assert.match(asked.q, /WHERE added_at >= \? AND source NOT IN \(\?\) ORDER BY added_at DESC/);
    const wrong = await get('/api/public/threats/domains?since=yesterday');
    assert.equal(wrong.status, 400);
    assert.match(wrong.body.error, /2026-12-29/, 'says how to write it');
});

test('programs are welcome, as the rule in Cloudflare has it; if they were turned away the page would say so', () => {
    assert.equal(openData.PROGRAMS_WELCOME, true, 'change it together with the rule in Cloudflare');
    const now = text(page({ ...openData, PROGRAMS_WELCOME: false }));
    assert.match(now, /Open them in your browser\. Programs and scripts are turned away/);
    assert.doesNotMatch(now, /GET request|429|Retry-After|For programs/);
    const later = text(page({ ...openData, PROGRAMS_WELCOME: true }));
    assert.match(later, /For programs Send a GET request/);
    assert.doesNotMatch(later, /turned away/);
    for (const t of [now, later]) assert.doesNotMatch(t, /undefined|NaN|\[object/);
});

test('the three projects are named, with licence and link; the one without a licence is not passed on', () => {
    const html = page();
    for (const s of Object.values(openData.SOURCES).filter((x) => !x.own)) assert.ok(html.includes(`<a href="${s.url}" rel="noopener">${s.name}</a>`), s.name);
    const said = text(html);
    assert.match(said, /Phishing\.Database : MIT licence , © 2018-2026 Mitchell Krog, Nissar Chababy/);
    assert.match(said, /discord-phishing-links : MIT licence , © 2021 nikolaischunk/);
    assert.match(said, /scam-links by the Discord-AntiScam project: states no licence\. .* we do not pass its entries on/);
    assert.deepEqual(openData.WITHHELD, ['discord-antiscam']);
    const updater = fs.readFileSync(path.join(ROOT, 'jobs/phishing-list-updater.js'), 'utf8');
    const used = [...updater.slice(updater.indexOf('const SOURCES'), updater.indexOf('};', updater.indexOf('const SOURCES'))).matchAll(/^ {4}'([\w-]+)': 'https/gm)].map((m) => m[1]);
    assert.deepEqual([...used, 'manual'].sort(), Object.keys(openData.SOURCES).sort(), 'a new list needs its licence here');
});

test('the numbers on the page are the limits that count', () => {
    const limiter = /const apiLimiter = rateLimit\(\{[\s\S]*?max: (\d+)/.exec(fs.readFileSync(path.join(ROOT, 'dashboard/server.js'), 'utf8'));
    assert.equal(Number(limiter[1]), openData.PER_MINUTE.other);
    const { lookup, checkurl: links, other } = openData.PER_MINUTE;
    assert.match(text(page()), new RegExp(`/scams/lookup answers ${lookup} times a minute, /checkurl ${links} times, and the others ${other} times together`));
});
