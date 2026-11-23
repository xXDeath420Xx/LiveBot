import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';

/*
 * Studio Web hub pages (dashboard/routes/studio-web.js, views/studio-web-{live,list,panels}.ejs, views/partials/studio-web-shell-*.ejs),
 * without a database:
 *   - signed out: each hub page sends you to the Discord sign-in and back to it (a pop-out keeps ?panel=)
 *   - signed in: Activity and chat, Alerts, Layout editor, Docks and pop-outs render in Dark, Light and Sand with the hub menu
 *     (the current page marked), one h1, unique ids, a control for every label, no "localhost", nothing secret
 *   - the pop-outs (?panel=activity|chat) have no site header, footer or menu; an unknown panel is the full page
 *   - the pages hold no stream bot data: their scripts read /stream/bot/api/* (the bot process), and only those endpoints
 *   - the menu links every hub page and the stream bot pages it reuses; the stream bot tabs link back
 * Assertions on rendered pages are booleans (a failing assert.match on a whole page makes node's diff spin).
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const { default: router, HUB_PAGES } = await import('../dashboard/routes/studio-web.js');

function app(user, theme = 'dark') {
    const a = express();
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => {
        req.isAuthenticated = () => !!user;
        req.user = user;
        res.locals.csrfToken = 'test-csrf';
        res.locals.uiTheme = theme;
        next();
    });
    a.use('/', router);
    return a;
}
function get(a, url) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            http.get(`http://127.0.0.1:${srv.address().port}${url}`, (res) => {
                let body = '';
                res.on('data', (c) => { body += c; });
                res.on('end', () => { srv.close(); resolve({ status: res.statusCode, headers: res.headers, body }); });
            }).on('error', (e) => { srv.close(); reject(e); });
        });
    });
}
function wellFormed(html, label) {
    assert.equal((html.match(/<h1\b/g) || []).length, 1, `${label}: one h1`);
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), [], `${label}: unique ids`);
    for (const m of html.matchAll(/<label\b[^>]*\bfor="([^"]+)"/g)) assert.ok(ids.includes(m[1]), `${label}: label for="${m[1]}" has a control`);
    assert.ok(!/localhost/i.test(html), `${label}: no localhost`);
    assert.ok(!/sbd_|sbo_[A-Za-z0-9_-]{32}|sbk_/.test(html), `${label}: no device, overlay or dock key`);
}
const user = { id: '123456789012345678', username: 'maplefan' };

test('signed out: every hub page goes to the Discord sign-in and comes back; pop-outs keep their panel', async () => {
    assert.deepEqual([...HUB_PAGES], ['live', 'alerts', 'layout', 'panels', 'filters', 'giveaways', 'stats', 'labels', 'tips']);
    for (const p of HUB_PAGES) {
        const r = await get(app(null), `/studio/web/${p}`);
        assert.equal(r.status, 302, p);
        assert.equal(r.headers.location, `/auth/discord?returnTo=${encodeURIComponent(`/studio/web/${p}`)}`);
    }
    const pop = await get(app(null), '/studio/web/live?panel=chat');
    assert.equal(pop.headers.location, '/auth/discord?returnTo=%2Fstudio%2Fweb%2Flive%3Fpanel%3Dchat');
    const odd = await get(app(null), '/studio/web/live?panel=%3Cscript%3E');
    assert.equal(odd.headers.location, '/auth/discord?returnTo=%2Fstudio%2Fweb%2Flive', 'only a known panel is kept');
});

test('signed in: each hub page renders in Dark, Light and Sand with the hub menu and its page marked current', async () => {
    const pages = { live: 'Activity and chat', alerts: 'Alerts', layout: 'Layout editor', panels: 'Docks and pop-outs' };
    for (const theme of ['dark', 'light', 'sand']) {
        for (const [p, label] of Object.entries(pages)) {
            const r = await get(app(user, theme), `/studio/web/${p}`);
            assert.equal(r.status, 200, `${p}: ${r.body.slice(0, 200)}`);
            assert.ok(r.body.includes(`<html data-theme="${theme}"`), `${p}/${theme}`);
            assert.ok(r.headers['cache-control'] === 'no-store');
            wellFormed(r.body, `${p}/${theme}`);
            assert.ok(r.body.includes('<nav class="sw-nav" aria-label="Studio Web">'), `${p}: menu`);
            assert.ok(r.body.includes(`aria-current="page">${label}</a>`), `${p}: current`);
            assert.ok(r.body.includes('/css/studio-web.css') && r.body.includes('/js/studio-web/nav.js'));
        }
    }
    // the OBS connection page is in the hub too, and its dock layout stays bare
    const obs = await get(app(user), '/studio/web');
    assert.ok(obs.body.includes('aria-current="page">OBS connection</a>'));
    const dock = await get(app(user), '/studio/web?dock=1');
    assert.ok(!dock.body.includes('class="sw-nav"'));
});

test('the menu reaches everything a streamer does in the browser, reusing the stream bot pages', async () => {
    const r = await get(app(user), '/studio/web/live');
    for (const href of ['/studio/web/live', '/studio/web', '/studio/web/panels', '/studio/web/alerts', '/studio/web/layout', '/stream/bot/overlays', '/stream/bot/sounds',
        '/studio/web/commands', '/studio/web/channel', '/studio/web/timers', '/stream/bot/timers', '/stream/bot/automations', '/stream/bot/viewers', '/stream/bot/community/store', '/stream/bot/community/games',
        '/stream/bot/music', '/stream/bot/community/media', '/stream/bot/events', '/stream/bot/highlights', '/stream/bot/connections', '/stream/bot/devices', '/stream/bot/import']) {
        assert.ok(r.body.includes(`href="${href}"`), `menu links ${href}`);
    }
    assert.ok(read('dashboard/views/stream-bot/_tabs.ejs').includes('href="/studio/web/live">Studio Web</a>'), 'the stream bot tabs link back');
});

test('Activity and chat: the feed, chat with a labelled send box, this stream, a chat poll; pop-outs are one bare panel', async () => {
    const full = await get(app(user), '/studio/web/live');
    for (const id of ['swl-feed', 'swl-chat', 'swl-say', 'swl-kpis', 'swl-poll', 'swl-filter', 'swl-pause']) assert.ok(full.body.includes(`id="${id}"`), id);
    assert.ok(full.body.includes('href="/studio/web/live?panel=activity"') && full.body.includes('href="/studio/web/live?panel=chat"'));
    assert.ok(full.body.includes('CertiFried never takes payments'), 'tips are tracked only');
    for (const [panel, has, lacks] of [['activity', 'swl-feed', 'swl-chat'], ['chat', 'swl-chat', 'swl-feed']]) {
        const r = await get(app(user), `/studio/web/live?panel=${panel}`);
        assert.equal(r.status, 200);
        wellFormed(r.body, panel);
        assert.ok(r.body.includes(`id="${has}"`) && !r.body.includes(`id="${lacks}"`), panel);
        assert.ok(!r.body.includes('class="sw-nav"') && !r.body.includes('id="swl-kpis"'), `${panel}: no menu, no extras`);
        assert.ok(r.body.includes('sw-popout'));
    }
    const odd = await get(app(user), '/studio/web/live?panel=nope');
    assert.ok(odd.body.includes('class="sw-nav"'), 'an unknown panel is the full page');
});

test('the hub pages read only the stream bot API (the bot process) and build no markup from strings', () => {
    const hits = (f) => [...read(f).matchAll(/'(\/stream\/bot\/api\/[^'?]+)/g)].map((m) => m[1]);
    const live = new Set(hits('dashboard/public/js/studio-web/live.js'));
    assert.deepEqual([...live].sort(), ['/stream/bot/api/chat/moderate', '/stream/bot/api/chat/panel', '/stream/bot/api/chat/say', '/stream/bot/api/events',
        '/stream/bot/api/events/replay', '/stream/bot/api/feed', '/stream/bot/api/overlays', '/stream/bot/api/overlays/', '/stream/bot/api/session'].sort());
    assert.deepEqual([...new Set(hits('dashboard/public/js/studio-web/lists.js'))], ['/stream/bot/api/overlays']);
    const edge = read('services/edge/edge.js');
    assert.ok(/stream\\\/bot\\\/\(ws\|hook\|api\|/.test(edge), '/stream/bot/api is sent to the bot process');
    for (const f of ['live.js', 'lists.js', 'panels.js', 'nav.js']) assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(read(`dashboard/public/js/studio-web/${f}`)), f);
    // the routes: GET pages only, all behind the session gate
    const routes = router.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods).join(',')} ${l.route.path}`);
    assert.deepEqual(routes, ['get /studio/web', 'get /studio/web/live', 'get /studio/web/alerts', 'get /studio/web/layout', 'get /studio/web/filters', 'get /studio/web/giveaways', 'get /studio/web/stats', 'get /studio/web/labels', 'get /studio/web/tips', 'get /studio/web/panels']);
});
