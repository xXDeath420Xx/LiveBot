// Path-form manage links (/manage/<id>/<page>) and the dashboard's not-found answer.
// A signed-in GET of /manage/<id>/logging used to end on Express's bare "Cannot GET" page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { managePathTarget, pageSet, makeFinalHandler, pageBeforeData, DATA_PATHS } from '../dashboard/middleware/not-found.js';
import { buildManageNav, PAGE_ALIASES } from '../core/manage-nav.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { parsePageMap } from '../core/settings-index.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001';
const pages = new Set(['logging', 'twitch-analytics', 'knock', 'proxy']);

test('a path-form link goes to the ?page= it names', () => {
    assert.equal(managePathTarget(`/manage/${G}/logging`, '', pages), `/manage/${G}?page=logging`);
    assert.equal(managePathTarget(`/manage/${G}/logging/`, '', pages), `/manage/${G}?page=logging`);
    assert.equal(managePathTarget(`/manage/${G}/Logging`, '', pages), `/manage/${G}?page=logging`);
    assert.equal(managePathTarget(`/manage/${G}/twitch-analytics`, '?range=7d', pages), `/manage/${G}?page=twitch-analytics&range=7d`);
});

test('a form endpoint opened by GET lands on its page; overview drops the page', () => {
    assert.equal(managePathTarget(`/manage/${G}/update-knock`, '', pages), `/manage/${G}?page=knock`);
    assert.equal(managePathTarget(`/manage/${G}/overview`, '?x=1', pages), `/manage/${G}?x=1`);
});

test('the path page wins over a stray ?page=', () => {
    assert.equal(managePathTarget(`/manage/${G}/proxy`, '?page=logging&tab=2', pages), `/manage/${G}?page=proxy&tab=2`);
});

test('unknown pages, deeper paths and other addresses are left alone', () => {
    assert.equal(managePathTarget(`/manage/${G}/not-a-page`, '', pages), null);
    assert.equal(managePathTarget(`/manage/${G}/update-nothing`, '', pages), null);
    assert.equal(managePathTarget(`/manage/${G}/logging/extra`, '', pages), null);
    assert.equal(managePathTarget(`/manage/notanid/logging`, '', pages), null);
    assert.equal(managePathTarget(`/servers/${G}/logging`, '', pages), null);
});

test('the page list holds sidebar, spec-generated, template and alias pages', () => {
    const template = fs.readFileSync(path.join(root, 'dashboard/views/manage-tailwind.ejs'), 'utf8');
    const set = pageSet({ nav: buildManageNav(FEATURE_SPECS), pageMap: parsePageMap(template), aliases: PAGE_ALIASES });
    for (const p of ['logging', 'message-lookup', 'proxy', 'streaming']) assert.ok(set.has(p), `missing ${p}`);
    assert.ok(set.size > 100, `only ${set.size} pages`);
});

function fakeRes() {
    const res = { headersSent: false, statusCode: 200, out: null };
    res.status = (c) => { res.statusCode = c; return res; };
    res.redirect = (c, url) => { res.statusCode = c; res.out = { redirect: url }; res.headersSent = true; };
    res.json = (b) => { res.out = { json: b }; res.headersSent = true; };
    res.type = () => res;
    res.send = (b) => { res.out = { send: b }; res.headersSent = true; };
    res.render = (view, locals, cb) => cb(null, `<${view} ${locals.statusCode}>`);
    return res;
}
const req = (method, url, extra = {}) => ({ method, originalUrl: url, path: url.split('?')[0], socket: { destroyed: false, destroy() { this.destroyed = true; } }, ...extra });
const handler = makeFinalHandler({ getPages: async () => pages, wantsJson: (r) => !!r.json, logger: { warn() {}, error() {} } });

test('final handler: GET of a page path redirects, keeping the query', async () => {
    const res = fakeRes();
    await handler(req('GET', `/manage/${G}/logging?from=bot`), res)();
    assert.deepEqual([res.statusCode, res.out], [302, { redirect: `/manage/${G}?page=logging&from=bot` }]);
});

test('final handler: anything else gets a real 404 page, or JSON for fetch()', async () => {
    let res = fakeRes();
    await handler(req('GET', '/no/such/thing'), res)();
    assert.deepEqual([res.statusCode, res.out], [404, { send: '<error-tailwind 404>' }]);

    res = fakeRes();
    await handler(req('GET', `/manage/${G}/not-a-page`, { json: true }), res)();
    assert.deepEqual([res.statusCode, res.out], [404, { json: { error: 'not_found' } }]);

    res = fakeRes();   // a POST to a page path is not turned into a GET
    await handler(req('POST', `/manage/${G}/logging`), res)();
    assert.equal(res.statusCode, 404);
});

test('final handler: a started response is closed, not written to', async () => {
    const res = fakeRes(); res.headersSent = true;
    const r = req('GET', `/manage/${G}/logging`);
    await handler(r, res)();
    assert.equal(r.socket.destroyed, true);
    assert.equal(res.out, null);
});

test('server.js serves through the final handler, so late-mounted routers still come first', () => {
    const src = fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8');
    assert.match(src, /createServer\(\(req, res\) => app\(req, res, finalHandler\(req, res\)\)\)/);
    assert.doesNotMatch(src, /\bapp\.listen\(/);
});

test('real Express: a router mounted after listen still wins, and an unmatched page path redirects', async () => {
    const { default: express } = await import('express');
    const http = await import('node:http');
    const app = express();
    const server = http.createServer((rq, rs) => app(rq, rs, handler(rq, rs)));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    app.get(`/manage/:guildId/proxy`, (rq, rs) => rs.send('late route'));   // mounted after the server started
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const late = await fetch(`${base}/manage/${G}/proxy`, { redirect: 'manual' });
        assert.equal(late.status, 200);
        assert.equal(await late.text(), 'late route');
        const moved = await fetch(`${base}/manage/${G}/logging`, { redirect: 'manual' });
        assert.equal(moved.status, 302);
        assert.equal(moved.headers.get('location'), `/manage/${G}?page=logging`);
    } finally {
        await new Promise((r) => server.close(r));
    }
});

test('a page whose path is also a data endpoint opens as a page, and its own requests still get the data', () => {
    const go = (url, headers, method = 'GET') => { const res = fakeRes(); res.redirect = (c, to) => { res.out = [c, to]; }; let passed = false; pageBeforeData({ ...req(method, url), headers }, res, () => { passed = true; }); return passed ? 'data' : res.out; };
    const browser = { accept: 'text/html,application/xhtml+xml', 'sec-fetch-dest': 'document' };
    assert.deepEqual(go(`/manage/${G}/achievements?x=1`, browser), [302, `/manage/${G}?page=achievements&x=1`]);
    assert.deepEqual(go(`/manage/${G}/sticky`, browser), [302, `/manage/${G}?page=sticky`]);
    assert.equal(go(`/manage/${G}/achievements`, { accept: '*/*', 'sec-fetch-dest': 'empty' }), 'data');
    assert.equal(go(`/manage/${G}/achievements`, browser, 'POST'), 'data');
    assert.equal(go(`/manage/${G}/logging`, browser), 'data', 'every other page is left to the final handler');
});

test('no other data endpoint hides a page', () => {
    const template = fs.readFileSync(path.join(root, 'dashboard/views/manage-tailwind.ejs'), 'utf8');
    const set = pageSet({ nav: buildManageNav(FEATURE_SPECS), pageMap: parsePageMap(template), aliases: PAGE_ALIASES });
    const hidden = new Set();
    const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name);
        if (e.isDirectory()) { if (!['node_modules', 'public', 'views'].includes(e.name)) walk(f); continue; }
        if (!f.endsWith('.js')) continue;
        for (const m of fs.readFileSync(f, 'utf8').matchAll(/\.(?:get|all)\(\s*['"`]\/manage\/:guildId\/([a-z0-9-]+)['"`]/g)) if (set.has(m[1])) hidden.add(m[1]);
    } };
    walk(path.join(root, 'dashboard'));
    // Routers mounted below /manage/:guildId name their addresses without that part.
    const srv = fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8');
    const files = new Map([...srv.matchAll(/import\('\.\/(routes\/[^']+)'\)\.then\(\(\{ default: (\w+) \}\)/g)].map((m) => [m[2], m[1]]));
    for (const m of srv.matchAll(/app\.use\('\/manage\/:guildId(?:\/([a-z0-9-]+))?',([^;]*?)(\w+)\);/g)) {
        if (!files.has(m[3])) continue;
        for (const r of fs.readFileSync(path.join(root, 'dashboard', files.get(m[3])), 'utf8').matchAll(/\.(?:get|all)\(\s*'\/([a-z0-9-]*)'/g)) {
            const page = [m[1], r[1]].filter(Boolean).join('/');
            if (set.has(page)) hidden.add(page);
        }
    }
    assert.deepEqual([...hidden].filter((p) => !DATA_PATHS.includes(p)), []);
});
