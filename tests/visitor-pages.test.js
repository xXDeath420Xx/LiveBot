/* Two public addresses a visitor can use: /kick says what Kick Defender is before Kick's sign-in, /countdown lists the holiday pages (WEB-28). */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import pool from '../utils/db.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { KICK_CHANNEL_BOT_SCOPES, kickScopeLabel } from '../core/stream-bot/kick-scopes.js';
import kickDefender from '../dashboard/routes/kick-defender.js';
import countdown, { countdownListPage } from '../dashboard/routes/public/countdown.js';
import { listCatalog } from '../core/holiday-manager.js';

const views = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/views');

async function site(router, session = {}) {
    const app = express();
    app.engine('ejs', createViewEngine({ viewsDir: views }).engine);
    app.set('views', views); app.set('view engine', 'ejs');
    app.use((req, res, next) => { req.session = session; res.locals.uiTheme = 'dark'; next(); }, router);
    const server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, get: async (url, headers = {}) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { redirect: 'manual', headers: { accept: 'text/html', ...headers } }); return { status: r.status, to: r.headers.get('location'), body: await r.text() }; } };
}

test('/kick tells a visitor what it is and what the sign-in switches on, and goes to Kick only on the button', async (t) => {
    const real = [pool.execute, pool.query];
    pool.execute = pool.query = async () => [[{ n: 1234, c: 1234, count: 1234 }]];   // the number of scam links
    const { server, get } = await site(kickDefender); t.after(() => { [pool.execute, pool.query] = real; server.close(); });
    for (const url of ['/kick', '/kick/features']) {
        const { status, body } = await get(url);
        assert.equal(status, 200, url);
        assert.match(body, /<a class="btn btn-primary btn-sm" href="\/tokes-bot\/auth\/kick\?returnTo=%2Fkick">Sign in with Kick<\/a>/);
        assert.match(body, /Your channel is added and the defender turns on/);
        assert.match(body, /href="\/docs\/guides\/kick-defender"/);
        for (const scope of KICK_CHANNEL_BOT_SCOPES) assert.ok(body.toLowerCase().includes(kickScopeLabel(scope).toLowerCase()), `says that Kick asks: ${scope}`);
        assert.match(body, /<title>Kick Defender · CertiFried MultiTool<\/title>/);
        const text = body.slice(body.indexOf('<main'), body.indexOf('</main>')).replace(/<[^>]+>/g, ' ');
        assert.match(text, /Shared banlist/);
        assert.doesNotMatch(text, /toke|strain|!lit|Games/i, 'chat games that are off until a channel switches them on');
        assert.doesNotMatch(body, /Sign out of Kick/);
    }
});

test('the rest of Kick Defender still asks for the sign-in', async (t) => {
    const { server, get } = await site(kickDefender); t.after(() => server.close());
    for (const url of ['/kick/managers', '/kick/admin']) {
        const r = await get(url);
        assert.deepEqual([r.status, r.to], [302, `/tokes-bot/auth/kick?returnTo=${encodeURIComponent(url)}`], url);
    }
    const failed = await get('/kick?error=access_denied');
    assert.equal(failed.status, 401, 'a sign-in that failed says so');
    assert.equal((await get('/kick', { accept: 'application/json' })).status, 401);
});

test('/countdown lists every holiday, the nearest first, each with its page', () => {
    const day = (n) => new Date(Date.UTC(2026, 11, 29 + n));
    const page = countdownListPage([
        { slug: 'new-years-eve', label: "New Year's Eve", daysRemaining: 0, isToday: true, nextDate: day(0) },
        { slug: 'new-year', label: "New Year's Day", daysRemaining: 1, isToday: false, nextDate: day(1) },
        { slug: 'x', label: '<b>Odd</b>', daysRemaining: 40, isToday: false, nextDate: day(40) }]);
    const items = [...page.bodyHtml.matchAll(/<li><a href="([^"]+)"><span class="d">([^<]+)<\/span><span>([^]*?)<br>/g)].map((m) => m.slice(1));
    assert.deepEqual(items, [['/countdown/new-years-eve', 'Today', 'New Year&#39;s Eve'], ['/countdown/new-year', '1 day', 'New Year&#39;s Day'], ['/countdown/x', '40 days', '&lt;b&gt;Odd&lt;/b&gt;']]);
});

test('/countdown answers with the page, /countdown.json with the data', async (t) => {
    const real = [pool.execute, pool.query];
    pool.execute = pool.query = async () => [[]];   // no dates looked up online for the holidays that move
    const { server, get } = await site(countdown); t.after(() => { [pool.execute, pool.query] = real; server.close(); });
    const page = await get('/countdown');
    assert.equal(page.status, 200);
    assert.match(page.body, /<title>Holiday countdowns · CertiFried MultiTool<\/title>/);
    const { countdowns } = JSON.parse((await get('/countdown.json')).body);
    assert.ok(countdowns.length > listCatalog().length / 2, `${countdowns.length} holidays`);
    assert.deepEqual([...page.body.matchAll(/<li><a href="\/countdown\/([^"]+)">/g)].map((m) => decodeURIComponent(m[1])), countdowns.map((c) => c.slug), 'the same holidays in the same order');
    assert.deepEqual(Object.keys(countdowns[0]), ['slug', 'label', 'emoji', 'daysRemaining', 'isToday', 'nextDate', 'year']);
});
