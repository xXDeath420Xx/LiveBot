import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import * as demo from '../scripts/site-shots/demo-data.mjs';
import { viewersDemo } from '../scripts/site-shots/stream-bot-viewers-demo.mjs';

/*
 * The "Redemptions by viewer" card (core/twitch-redemption-counts.js is the only source of the numbers):
 *   server analytics page   dashboard/routes/twitch-analytics-page.js + views/twitch-analytics.ejs, staff only, never on /share/twitch
 *   stream bot Viewers page dashboard/routes/stream-bot-viewers.js + views/stream-bot/viewers.ejs, the profile's own Twitch channel
 *   shared script           public/js/redemptions-by-viewer.js (createElement / textContent only)
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const route = read('dashboard/routes/twitch-analytics-page.js');
const view = read('dashboard/views/twitch-analytics.ejs');
const sbRoute = read('dashboard/routes/stream-bot-viewers.js');
const sbView = read('dashboard/views/stream-bot/viewers.ejs');
const js = read('dashboard/public/js/redemptions-by-viewer.js');

test('the card and its data are never in share mode; the endpoint is staff-only', () => {
    assert.ok(route.includes("router.get('/manage/:guildId/twitch-analytics/redemptions-by-viewer', checkAuth, checkGuildAdmin,"));
    assert.match(route, /redemptionRewards: opts\.shareMode \? \[\]/);
    assert.match(route, /periodDays\(req\.query\.days\)/);
    assert.match(route, /error: 'no_channel'/);
    assert.match(route, /error: 'no_reward'/);
    const i = view.indexOf('id="redemptions-by-viewer"');
    const pane = view.lastIndexOf('<% if (!locals.shareMode) { %><div class="tab-pane" data-tab-group="operations">', i);
    assert.ok(i > 0 && pane > 0 && i < view.indexOf('/tab-pane operations: MONETIZATION', pane), 'inside the Monetization operations pane');
    const card = view.slice(view.lastIndexOf('<% if (!locals.shareMode)', i), view.indexOf('</div><!-- /tab-pane operations: MONETIZATION'));
    assert.ok(card.startsWith('<% if (!locals.shareMode)'), 'the card sits inside a not-share-mode guard');
    assert.ok(/<script src="\/js\/redemptions-by-viewer\.js" defer><\/script>/.test(view.replace(/<% if \(!locals\.shareMode\) \{ %>/g, '')));
    assert.match(view, /<% if \(!locals\.shareMode\) \{ %><script src="\/js\/redemptions-by-viewer\.js"/);
    assert.ok(view.includes('Refunded redemptions are not counted.'));
    assert.ok(view.includes('<div class="empty">No channel point redemptions yet.</div>'));
    for (const c of ['30 days', '90 days', '365 days']) assert.ok(view.includes(`>${c}</button>`), c);
    assert.match(view, /<select id="rbvReward" aria-label="Reward">/);
    assert.match(view, /<div id="rbvList" aria-live="polite">/);
});

test('endpoints answer from byViewer alone (no second rewards() lookup) and page routes log a failed reward list', () => {
    for (const [src, name] of [[route, 'twitch-analytics-page'], [sbRoute, 'stream-bot-viewers']]) {
        const ep = src.slice(src.indexOf('byViewer(bid, reward'), src.indexOf('byViewer(bid, reward') + 600);
        assert.match(ep, /reward: \{ id: reward, title: null \}/, name);
        assert.doesNotMatch(src.slice(src.indexOf("error: 'no_reward'"), src.indexOf("error: 'no_reward'") + 700), /\.rewards\(/, `${name}: endpoint does not call rewards()`);
        assert.match(src, /redemption rewards failed/, `${name}: a failed list is logged`);
        assert.doesNotMatch(src, /rewards\([^)]*\)\.catch\(\(\) =>/, `${name}: no silent catch`);
    }
});

test('the shared script builds rows with createElement and textContent only', () => {
    assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    assert.match(js, /textContent/);
    assert.match(js, /Nobody redeemed this reward in this period\./);
    assert.match(js, /if \(!url \|\| !select \|\| !list \|\| !select\.options\.length\) return;/, 'no data-rbv-url means no request');
    assert.match(js, /var days = 365;/);
});

test('stream bot Viewers page has the card and a needApi endpoint for the own channel', () => {
    assert.match(sbRoute, /router\.get\('\/stream\/bot\/api\/viewers\/redemptions', needApi,/);
    assert.match(sbRoute, /error: 'no_channel'/);
    assert.match(sbRoute, /error: 'no_reward'/);
    assert.match(sbRoute, /periodDays\(req\.query\.days\)/);
    assert.match(sbRoute, /createRedemptionCounts/);
    assert.ok(sbRoute.indexOf("'/stream/bot/api/viewers/redemptions'") < sbRoute.indexOf("'/stream/bot/api/viewers/:id/points'"), 'literal path before /:id paths');
    assert.ok(sbView.includes('id="redemptions-by-viewer"'));
    assert.ok(sbView.includes('Connect your Twitch channel to see channel point redemptions.'));
    assert.ok(sbView.includes('Refunded redemptions are not counted.'));
    assert.ok(sbView.includes('<script src="/js/redemptions-by-viewer.js" defer></script>'));
    // no channel: no endpoint attribute, so the script makes no request
    assert.match(sbView, /<% if \(locals\.hasTwitchChannel && _rbvRewards\.length\) \{ %> data-rbv-url=/);
});

// ── render: the Viewers page, three states, three themes ──
const engine = createViewEngine({ viewsDir: path.join(root, 'dashboard/views'), publicDir: path.join(root, 'dashboard/public'), cache: false });
const render = (locals, theme = 'dark') => engine.renderFile(path.join(root, 'dashboard/views/stream-bot/viewers.ejs'), {
    user: demo.user, uiTheme: theme, uiStyle: 'cards', uiDensity: 'comfortable',
    userPrefs: { pinnedPages: [], recentPages: [], siteStyle: 'cards', theme, dashboardLayout: 'grid', density: 'comfortable' },
    csrfToken: 'rbv-test', clientId: demo.BOT_ID, ...locals, _locals: {},
});

test('Viewers page: the card renders with rewards, with no rewards, and without a Twitch channel (no endpoint, so no request)', async () => {
    const D = await viewersDemo({ root });
    const rewards = [{ reward_id: 'r-1', title: 'Hydrate </script><b>', total: 42 }, { reward_id: 'r-2', title: 'Song request', total: 7 }];
    for (const theme of ['dark', 'light', 'sand']) {
        const html = render({ ...D.list.locals, hasTwitchChannel: true, redemptionRewards: rewards }, theme);
        assert.match(html, /<section class="cf-section" id="redemptions-by-viewer"[^>]* data-rbv-url="\/stream\/bot\/api\/viewers\/redemptions">/);
        assert.match(html, /<h2 class="cf-section-title" id="sb-rbv-title">Redemptions by viewer<\/h2>/);
        assert.match(html, /<option value="r-1">Hydrate &lt;\/script&gt;&lt;b&gt; \(42 in the last 365 days\)<\/option>/, 'titles are escaped; the most redeemed reward is first');
        assert.ok(html.indexOf('value="r-1"') < html.indexOf('value="r-2"'));
        assert.match(html, /data-rbv-days="365" aria-pressed="true">365 days</);
        assert.match(html, /data-rbv-days="30" aria-pressed="false">30 days</);
        const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
        assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), [], 'ids unique');
        assert.equal((html.match(/<h1\b/g) || []).length, 1);
    }
    const none = render({ ...D.list.locals, hasTwitchChannel: true, redemptionRewards: [] });
    assert.match(none, /No channel point redemptions yet\./);
    assert.doesNotMatch(none, /data-rbv-url/);
    const noChannel = render({ ...D.list.locals, hasTwitchChannel: false, redemptionRewards: [] });
    assert.match(noChannel, /Connect your Twitch channel to see channel point redemptions\./);
    assert.doesNotMatch(noChannel, /data-rbv-url|id="rbvReward"/);
});

// ── behaviour: the script in a small DOM (linkedom; skipped without it) ──
// linkedom is imported inside each test body (never at top level: --test-force-exit drops tests after a top-level await)
// and never in a try/catch: a broken declared dependency must fail the test, not skip it.
const spec = (name, fn) => test(name, async () => { const { parseHTML } = await import('linkedom'); await fn(parseHTML); });
const script = new vm.Script(js, { filename: 'redemptions-by-viewer.js' });
const CARD = `<div id="redemptions-by-viewer" data-rbv-url="/x/redemptions"><select id="rbvReward"><option value="r-1">A (3)</option><option value="r-2">B (1)</option></select>
  <button data-rbv-days="30" aria-pressed="false">30 days</button><button data-rbv-days="90" aria-pressed="false">90 days</button><button data-rbv-days="365" aria-pressed="true">365 days</button><div id="rbvList"></div></div>`;
function boot(parseHTML, html, replies) {
    const { document, window } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    const calls = [];
    const fetch = (u) => { calls.push(u); const r = replies.shift() || { status: 200, body: { ok: true, viewers: [] } }; return Promise.resolve({ ok: r.status < 400, status: r.status, json: () => Promise.resolve(r.body) }); };
    vm.createContext(window); window.fetch = fetch; window.document = document;
    script.runInContext(Object.assign(window, { setTimeout, console }));
    return { document, calls, settle: () => new Promise((r) => setTimeout(r, 20)) };
}

spec('script: default reward and 365 days load first; a button reloads with its period; rows use textContent', async (parseHTML) => {
    const evil = '<img src=x onerror=alert(1)>';
    const t = boot(parseHTML, CARD, [{ status: 200, body: { ok: true, viewers: [{ name: evil, login: 'x', count: 1, last_at: '2026-12-01T10:00:00Z' }, { name: 'Bea', login: 'bea', count: 5, last_at: null }] } }]);
    await t.settle();
    assert.deepEqual(t.calls, ['/x/redemptions?reward=r-1&days=365']);
    const rows = t.document.querySelectorAll('#rbvList .rbv-row');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].querySelector('.rbv-name').textContent, evil);
    assert.equal(rows[0].querySelector('.rbv-count').textContent, '1 time');
    assert.equal(rows[1].querySelector('.rbv-count').textContent, '5 times');
    assert.match(rows[0].querySelector('.rbv-last').textContent, /^Last: .*2026/);
    assert.equal(t.document.querySelectorAll('#rbvList img').length, 0, 'no markup was built from the name');
    t.document.querySelector('[data-rbv-days="30"]').click();
    await t.settle();
    assert.equal(t.calls[1], '/x/redemptions?reward=r-1&days=30');
    assert.equal(t.document.querySelector('[data-rbv-days="30"]').getAttribute('aria-pressed'), 'true');
    assert.equal(t.document.querySelector('[data-rbv-days="365"]').getAttribute('aria-pressed'), 'false');
    assert.equal(t.document.querySelector('#rbvList').textContent, 'Nobody redeemed this reward in this period.');
    const sel = t.document.getElementById('rbvReward'); sel.selectedIndex = 1;
    sel.dispatchEvent(new t.document.defaultView.Event('change'));
    await t.settle();
    assert.equal(t.calls[2], '/x/redemptions?reward=r-2&days=30');
});

spec('script: no endpoint attribute means no request; a failure says so in plain words', async (parseHTML) => {
    const t = boot(parseHTML, CARD.replace(' data-rbv-url="/x/redemptions"', ''), []);
    await t.settle();
    assert.deepEqual(t.calls, []);
    const f = boot(parseHTML, CARD, [{ status: 500, body: { ok: false } }]);
    await f.settle();
    assert.equal(f.document.querySelector('#rbvList').textContent, 'Could not load redemptions. Try again in a minute.');
});

spec('script: only ok:true counts as success; HTML, non-JSON and ok-less 200 replies show the error copy', async (parseHTML) => {
    const bad = 'Could not load redemptions. Try again in a minute.';
    for (const body of [{}, { viewers: [{ name: 'A', count: 1 }] }, { ok: 'yes', viewers: [] }]) {
        const t = boot(parseHTML, CARD, [{ status: 200, body }]);
        await t.settle();
        assert.equal(t.document.querySelector('#rbvList').textContent, bad, JSON.stringify(body));
    }
    const { document, window } = parseHTML(`<!doctype html><html><body>${CARD}</body></html>`);
    vm.createContext(window); window.document = document;
    window.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('<html>')) });
    script.runInContext(Object.assign(window, { console }));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(document.querySelector('#rbvList').textContent, bad);
});
