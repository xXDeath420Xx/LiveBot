import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createEconomyRouter } from '../dashboard/routes/studio-web-economy.js';
import { attachEconomy } from '../core/stream-bot/economy/index.js';
import { createFeed } from '../core/stream-bot/feed.js';
import { makeBank } from './fixtures/wave-g-bank.js';

/*
 * Studio Web Wave G routes (dashboard/routes/studio-web-economy.js) against a fake stream bot with the real economy attached and the
 * in-memory points bank: no database, no chat (sends are recorded only), no Twitch, Kick or YouTube, no real points.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const OWNER = '100000000000000999';

async function app({ user = { id: OWNER, username: 'juniper' }, theme = 'dark', tables = true } = {}) {
    const bank = makeBank(1000);
    const sent = [];
    const profile = { id: 7, enabled: true, ownerDiscordId: OWNER, settings: {} };
    const autos = [];
    const box = {
        store: {
            prefix: 'stream_bot_', ensureProfile: async () => profile, getProfile: async () => profile,
            listChannels: async () => [{ platform: 'twitch', platform_user_id: '900', login: 'maple' }, { platform: 'youtube', platform_user_id: 'UC', login: 'Maple' }],
            getSettingsKey: async (pid, k) => profile.settings[k] ?? null, setSettingsKey: async (pid, k, v) => { profile.settings[k] = v == null ? null : JSON.parse(JSON.stringify(v)); },
            listAutomations: async () => autos, createAutomation: async (pid, a) => { autos.push(a); return autos.length; },
        },
        feed: createFeed(), logger: null, pool: { query: async () => [[]] },
        io: { channelsFor: async () => [{ platform: 'twitch', platform_user_id: '900', login: 'maple' }], sendChat: async (m) => { sent.push([m.platform, m.text]); return { ok: true }; }, streamInfo: async () => ({ live: true }) },
        ingest: { internal: async () => 1, allowInternal: () => {} },
        viewers: { service: bank.svc, vstore: bank.vstore },
        community: { shop: { refund: async (p, id) => (id === 5 ? { ok: true } : { ok: false, error: 'It was already refunded.' }) } },
    };
    const estore = tables ? { ...bank.estore,
        itemOptions: async () => [{ id: 3, name: 'Hydrate', cost: 100, stock: 4, enabled: true, delivery: 'now', restockTo: null, restockHours: null }],
        setItemOptions: async (pid, id, o) => { bank.itemSet = [id, o]; return id === 3; },
        pendingDeliveries: async () => [{ id: 5, item: 'Game key', platform: 'twitch', viewer: 'ann', cost: 5000, at: new Date().toISOString() }],
        markDelivered: async (pid, id) => id === 5, listGrants: async () => [], revokeGrant: async (pid, id) => id === 1, passTop: async () => [] }
        : { available: async () => false, heldTotal: async () => ({ count: 0, points: 0 }) };
    box.economy = await attachEconomy(box, { estore, timers: false, rng: () => 0 });
    const a = express();
    a.use(express.json());
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; res.locals.uiTheme = theme; next(); });
    a.use('/', createEconomyRouter({ getSb: async () => box }));
    return { a, box, bank, sent, profile, autos };
}
function req(a, method, url, body) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const data = body === undefined ? null : JSON.stringify(body);
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
                let s = '';
                res.on('data', (c) => { s += c; });
                res.on('end', () => { srv.close(); let j = null; try { j = JSON.parse(s); } catch { /* HTML */ } resolve({ status: res.statusCode, body: j, text: s, headers: res.headers }); });
            });
            r.on('error', (e) => { srv.close(); reject(e); });
            if (data) r.write(data);
            r.end();
        });
    });
}

test('every API route needs a session; the page sends a signed-out visitor to sign in', async () => {
    const { a } = await app({ user: null });
    for (const [m, u] of [['GET', '/stream/bot/api/economy'], ['PUT', '/stream/bot/api/economy'], ['POST', '/stream/bot/api/economy/seed'], ['POST', '/stream/bot/api/economy/drop'],
        ['POST', '/stream/bot/api/economy/pool/open'], ['PUT', '/stream/bot/api/economy/items/3'], ['POST', '/stream/bot/api/economy/deliveries/5/delivered'],
        ['POST', '/stream/bot/api/economy/grants'], ['DELETE', '/stream/bot/api/economy/grants/1'], ['POST', '/stream/bot/api/economy/season'], ['POST', '/stream/bot/api/economy/reset'],
        ['GET', '/stream/bot/api/economy/inventory?login=ann']]) {
        assert.equal((await req(a, m, u, ['GET', 'DELETE'].includes(m) ? undefined : {})).status, 401, `${m} ${u}`);
    }
    const r = await req(a, 'GET', '/studio/web/economy');
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, `/auth/discord?returnTo=${encodeURIComponent('/studio/web/economy')}`);
});

test('the page renders in Dark, Light and Sand; no inline script; text-only script; theme tokens only; in the menu; YouTube note shown', async () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const { a } = await app({ theme });
        const r = await req(a, 'GET', '/studio/web/economy');
        assert.equal(r.status, 200, r.text.slice(0, 300));
        assert.ok(r.text.includes(`data-theme="${theme}"`));
        assert.ok(r.text.includes('src="/js/studio-web/economy.js"'));
        assert.match(r.text, /YouTube viewers do not earn or spend points/);
        assert.match(r.text, /nobody can buy them and they are worth nothing outside your channel/);
    }
    assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(read('dashboard/views/studio-web-economy.ejs')));
    assert.ok(!/innerHTML/.test(read('dashboard/public/js/studio-web/economy.js')));
    assert.ok(!/innerHTML/.test(read('dashboard/public/js/studio-web/giveaways.js')));
    assert.ok(!/#[0-9a-f]{3,6}\b/i.test(read('dashboard/public/css/studio-web-economy.css').replace(/\/\*[\s\S]*?\*\//g, '')));
    assert.ok(read('dashboard/views/partials/studio-web-shell-open.ejs').includes("'/studio/web/economy'"));
    const gw = read('dashboard/views/studio-web-giveaways.ejs');
    for (const id of ['swg-mode', 'swg-number-max', 'swg-active', 'swg-drop', 'swg-claim', 'swg-vip-luck', 'swg-reg-luck', 'swg-reg-hours']) assert.ok(gw.includes(`id="${id}"`), id);
});

test('GET: everything off by default, the game fields, the fishing odds, the chat commands not yet added', async () => {
    const { a } = await app();
    const r = await req(a, 'GET', '/stream/bot/api/economy');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.settings.games.roulette.enabled, false);
    assert.equal(r.body.settings.drops.enabled, false);
    assert.equal(r.body.settings.pass.enabled, false);
    assert.equal(r.body.status.tablesReady, true);
    assert.ok(r.body.specs.find((s) => s.key === 'bomb').fields.some((f) => f.name === 'payout' && f.max === 2));
    assert.equal(r.body.fish.expectedReturn, 0.94);
    assert.equal(r.body.commands.added, 0);
    assert.equal(r.body.items[0].name, 'Hydrate');
    assert.equal(r.body.deliveries[0].item, 'Game key');
});

test('save: bad values are refused with the reason; good ones are saved and used at once', async () => {
    const { a, profile } = await app();
    let r = await req(a, 'PUT', '/stream/bot/api/economy', { games: { roulette: { enabled: true, min: 0 } } });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /Roulette: Smallest bet must be 1 to/);
    r = await req(a, 'PUT', '/stream/bot/api/economy', { games: { roulette: { enabled: true, min: 5, max: 50 } }, drops: { enabled: true, amount: 25 } });
    assert.equal(r.status, 200, r.text);
    assert.equal(profile.settings.economy.games.roulette.enabled, true);
    assert.equal(profile.settings.economy.games.fish.enabled, false, 'other games untouched');
    r = await req(a, 'GET', '/stream/bot/api/economy');
    assert.equal(r.body.settings.drops.amount, 25);
});

test('seed adds the chat commands switched off, once; drop now posts in Twitch chat only (a fake chat)', async () => {
    const { a, autos, sent } = await app();
    let r = await req(a, 'POST', '/stream/bot/api/economy/seed', {});
    assert.equal(r.status, 200);
    assert.ok(r.body.created > 10);
    assert.ok(autos.every((x) => x.enabled === false));
    r = await req(a, 'POST', '/stream/bot/api/economy/seed', {});
    assert.equal(r.body.created, 0);
    r = await req(a, 'POST', '/stream/bot/api/economy/drop', { amount: 0 });
    assert.equal(r.status, 400);
    r = await req(a, 'POST', '/stream/bot/api/economy/drop', { amount: 150 });
    assert.equal(r.status, 200, r.text);
    assert.match(r.body.message, /Dropped 150 points/);
    assert.ok(sent.length && sent.every(([p]) => p === 'twitch'));
});

test('bet pool from the page: needs the game on; open, then cancel gives the held points back', async () => {
    const { a, box, bank } = await app();
    let r = await req(a, 'POST', '/stream/bot/api/economy/pool/open', { text: 'Win? | yes | no' });
    assert.equal(r.status, 409);
    await req(a, 'PUT', '/stream/bot/api/economy', { games: { pool: { enabled: true } } });
    r = await req(a, 'POST', '/stream/bot/api/economy/pool/open', { text: 'Win? | yes | no' });
    assert.equal(r.status, 200, r.text);
    const ev = { platform: 'twitch', type: 'chat', channelId: '900', user: { id: '1', login: 'ann', name: 'ann', roles: [] } };
    await box.economy.command({ id: 7 }, 'bet', { ev, input: '1 300' });
    assert.equal(bank.pointsOf('twitch', 1), 700);
    r = await req(a, 'GET', '/stream/bot/api/economy');
    assert.equal(r.body.status.held.points, 300);
    r = await req(a, 'POST', '/stream/bot/api/economy/pool/cancel', {});
    assert.equal(r.status, 200);
    assert.equal(bank.pointsOf('twitch', 1), 1000);
    assert.equal((await req(a, 'POST', '/stream/bot/api/economy/pool/explode', {})).status, 404);
});

test('store items, deliveries, tier grants, inventory look-up, new season, reset (typed confirmation)', async () => {
    const { a, bank, box } = await app();
    let r = await req(a, 'PUT', '/stream/bot/api/economy/items/3', { delivery: 'inventory', restockTo: 10, restockHours: '' });
    assert.equal(r.status, 400, 'a refill needs both numbers');
    r = await req(a, 'PUT', '/stream/bot/api/economy/items/3', { delivery: 'inventory', restockTo: 10, restockHours: 24 });
    assert.equal(r.status, 200);
    assert.deepEqual(bank.itemSet, [3, { delivery: 'inventory', restockTo: 10, restockHours: 24 }]);
    assert.equal((await req(a, 'POST', '/stream/bot/api/economy/deliveries/5/delivered', {})).status, 200);
    assert.equal((await req(a, 'POST', '/stream/bot/api/economy/deliveries/6/delivered', {})).status, 404);
    assert.equal((await req(a, 'POST', '/stream/bot/api/economy/deliveries/5/refund', {})).status, 200);
    await req(a, 'PUT', '/stream/bot/api/economy', { tiers: [{ name: 'Gold', basis: 'grant', multiplier: 2 }] });
    await bank.svc.ensureViewer(7, { platform: 'twitch', user: { id: '1', login: 'ann' } });
    r = await req(a, 'POST', '/stream/bot/api/economy/grants', { login: 'ann', tier: 'gold', days: 30 });
    assert.equal(r.status, 200, r.text);
    assert.match(r.body.message, /ann is now Gold until/);
    assert.equal((await req(a, 'POST', '/stream/bot/api/economy/grants', { login: 'nobody', tier: 'gold' })).status, 404);
    assert.equal((await req(a, 'DELETE', '/stream/bot/api/economy/grants/1')).status, 200);
    await bank.estore.addItem(7, 1, { name: 'Hat', qty: 2 });
    r = await req(a, 'GET', '/stream/bot/api/economy/inventory?login=ann');
    assert.deepEqual(r.body.items.map((i) => [i.name, i.qty]), [['Hat', 2]]);
    assert.equal((await req(a, 'POST', '/stream/bot/api/economy/season', {})).status, 409, 'the pass is off');
    r = await req(a, 'POST', '/stream/bot/api/economy/reset', { confirm: 'yes' });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /Type RESET/);
    r = await req(a, 'POST', '/stream/bot/api/economy/reset', { confirm: 'RESET', keepPercent: 10 });
    assert.equal(r.status, 200, r.text);
    assert.equal(bank.pointsOf('twitch', 1), 100);
    assert.ok(box.economy);
});

test('before migration 510 the page still loads and says so; actions that need the tables answer 409 with the reason', async () => {
    const { a } = await app({ tables: false });
    const r = await req(a, 'GET', '/stream/bot/api/economy');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.status.tablesReady, false);
    assert.deepEqual(r.body.items, []);
    const p = await req(a, 'POST', '/stream/bot/api/economy/reset', { confirm: 'RESET' });
    assert.equal(p.status, 409);
    assert.match(p.body.message, /next CertiFried update/);
});
