/*
 * The sprite tracker, closed on 30 December 2026: its old addresses say so (dashboard/routes/closed-pages.js), its data is out of the
 * database (migrations/by-hand/781_drop_sprites.js) and nothing of it is left in the code. The Fortnite news feed and Fortnite in Game
 * news stay. No database, Discord or network.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import closedPages from '../dashboard/routes/closed-pages.js';
import { retiredMessage } from '../core/retired-commands.js';
import { GAME_NEWS_PRESETS } from '../core/game-news-presets.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('old addresses answer with a short page or JSON, and 410', async () => {
    const app = express();
    app.set('views', path.join(ROOT, 'dashboard/views')); app.set('view engine', 'ejs');
    app.use(closedPages, (req, res) => res.send('on'));
    const s = app.listen(0, '127.0.0.1'); await new Promise((r) => s.once('listening', r));
    const get = (p, o) => fetch(`http://127.0.0.1:${s.address().port}${p}`, o);
    try {
        for (const p of ['/sprites', '/sprites/u/abc', '/sprites/img/a.png']) {
            const r = await get(p, { headers: { accept: 'text/html,*/*' } }), html = await r.text();
            assert.equal(r.status, 410, p);
            assert.match(html, /The sprite tracker was closed on 30 December 2026\./);
            assert.doesNotMatch(html, /href="\/sprites/);
        }
        for (const [p, o] of [['/api/public/sprites/catalog', { headers: { accept: 'text/html' } }], ['/sprites/resync', { method: 'POST' }], ['/sprites', { headers: { accept: 'application/json' } }]]) {
            const r = await get(p, o);
            assert.deepEqual([r.status, (await r.json()).error], [410, 'The sprite tracker was closed on 30 December 2026.'], p);
        }
        assert.equal(await (await get('/spritesheet')).text(), 'on', 'nothing else is caught');
    } finally { s.close(); }
});

test('nothing else is left: no code reads the tables or the sign-ins, asks Epic for an account, or leads to the tracker', () => {
    const found = [];
    const walk = (at) => {
        for (const e of fs.readdirSync(path.join(ROOT, at), { withFileTypes: true })) {
            if (['node_modules', 'dist', 'vendor'].includes(e.name)) continue;
            const f = at === '.' ? e.name : `${at}/${e.name}`;
            if (e.isDirectory()) { if (at !== '.' || ['commands', 'core', 'dashboard', 'events', 'handlers', 'interactions', 'jobs', 'services', 'utils'].includes(e.name)) walk(f); continue; }
            if (!/\.(?:js|mjs|cjs|ejs|html|css)$/.test(e.name)) continue;
            const s = read(f);
            if (/epic_sprite_\w/.test(s)) found.push(`${f}: names a table`);
            if (/device_secret_enc|account-public-service|deviceAuth/.test(s)) found.push(`${f}: Epic`);
            if (/["'`(]\/sprites(?:["'`/?#)]|$)/m.test(s) && f !== 'dashboard/routes/closed-pages.js') found.push(`${f}: leads to /sprites`);
        }
    };
    walk('.');
    assert.deepEqual(found, []);
    assert.ok(!fs.existsSync(path.join(ROOT, 'core/sprites-closed.js')));
    assert.ok(!fs.existsSync(path.join(ROOT, 'dashboard/public/sprites')));
    // What stays: the news feed and Game news.
    assert.ok(GAME_NEWS_PRESETS.some((p) => p.key === 'fortnite' && p.provider === 'fortnite-news'));
    assert.match(read('index.js'), /^ {2}startFortniteFeedChecker\(client\);/m);
    assert.match(read('dashboard/views/partials/manage/feeds.ejs'), /id="fd-fortnite-title"/);
    assert.match(retiredMessage('/sprites link'), /closed on 30 December 2026/);
});
