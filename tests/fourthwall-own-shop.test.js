import './fixtures/test-log-dir.js';
import { inServers } from './fixtures/in-servers.js';
import './fixtures/test-key.js';
import 'data:text/javascript,process.env.BOT_OWNER_ID="300000000000000009"';   // read once by utils/constants.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import axios from 'axios';
import express from 'express';
import pool from '../utils/db.js';
import botManager from '../core/bot-manager.js';
import { platformClient } from '../utils/fourthwall-api.js';
import FourthwallManager from '../core/fourthwall-manager.js';
import { ALL_EVENT_TYPES, CATEGORIES, money, webhooksOf } from '../core/fourthwall-helpers.js';
import { eventEmbed, readEvent } from '../core/fourthwall-events.js';
import webhook from '../dashboard/routes/webhooks/fourthwall.js';
import api from '../dashboard/routes/api/features/fourthwall.js';
import { handleRecent, handleSetup, handleStats } from '../commands/community/fourthwall-handler.js';
import { miniDb } from './fixtures/mini-sql.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { parsePageMap } from '../core/settings-index.js';
import { dialogStandIn } from './fixtures/dialog.js';

/*
 * Connecting your own Fourthwall shop never worked: the calls went to addresses that do not exist, waited for a signing
 * secret the API does not give, refused every signature, and looked for the order beside the event's data instead of in
 * it. The shapes below are the examples from https://docs.fourthwall.com/api-reference.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001', OTHER = '100000000000000002', CH = '200000000000000001', VOICE = '200000000000000002';
const USER = '300000000000000001', OWNER = '300000000000000009';
const SECRET = '00000000-0000-0000-0000-000000000001', EMAIL = 'supporter@example.invalid';
const usd = (value) => ({ value, currency: 'USD' });
const envelope = (type, data, more = {}) => ({ id: `weve_${type}`, webhookId: 'wcon_1', shopId: 'sh_1', type, apiVersion: 'V1', createdAt: '2026-12-29T09:05:36.939+00:00', testMode: false, data, ...more });
const EVENTS = {
    ORDER_PLACED: { id: 'o1', friendlyId: 'D3XZFWPP', email: EMAIL, username: 'Johnny_123', message: 'hi', amounts: { subtotal: usd(20), total: usd(28.5) }, shipping: { address: { name: 'Real Name', address1: 'A Street 1' } },
        offers: [{ id: 'p1', name: 'My t-shirt', variant: { name: 'My t-shirt - Black, L', quantity: 2 } }] },
    GIFT_PURCHASE: { id: 'giv_1', friendlyId: 'D3XZFWPQ', email: EMAIL, username: 'Johnny_123', offer: { name: 'Mug' }, quantity: 3, amounts: { total: usd(30) }, gifts: [{ id: 'g', status: 'AVAILABLE' }] },
    DONATION: { id: 'don_1', email: EMAIL, username: 'Johnny_123', message: 'Great @everyone', amounts: { total: usd(10) } },
    SUBSCRIPTION_PURCHASED: { id: 'm1', email: EMAIL, nickname: 'Johnny', subscription: { type: 'ACTIVE', variant: { id: 'v', tierId: 't', interval: 'MONTHLY', amount: usd(5) } } },
    SUBSCRIPTION_EXPIRED: { id: 'm1', email: EMAIL, nickname: 'Johnny', subscription: { type: 'NONE' } },
    GIFT_DRAW_STARTED: { id: 'gdr_1', email: EMAIL, offer: { name: 'Mug' }, gifts: [{ id: 'g', status: 'AVAILABLE' }], durationSeconds: 60, amounts: { total: usd(10) } },
    GIFT_DRAW_ENDED: { id: 'gdr_1', email: EMAIL, offer: { name: 'Mug' }, gifts: [{ id: 'g', status: 'AVAILABLE', winner: { username: 'lucky', email: EMAIL } }], durationSeconds: 60 },
    PROMOTION_CREATED: { type: 'SHOP_SINGLE', id: 'p', code: 'SUMMER10', discount: { type: 'PERCENTAGE', percentage: 10, shippingOption: 'Free' }, status: 'Live' },
    PROMOTION_STATUS_CHANGED: { type: 'SHOP_MULTI', id: 'p', title: 'Fans', codes: [{ code: 'A1' }, { code: 'B2' }], discount: { type: 'FLAT_RATE', money: usd(5) }, status: 'Ended' },
    NEWSLETTER_SUBSCRIBED: { email: EMAIL },
    THANK_YOU_SENT: { id: 'ty_1', mediaUrl: 'https://example.invalid/private', contribution: { id: 'don_1', type: 'DONATION', supporter: { email: EMAIL, username: 'Johnny_123', message: 'private words' } } },
    CART_ABANDONED_24H: { cartId: 'c', email: EMAIL, items: [{ offerVariantId: 'v', quantity: 2 }] },
};
const SHOWN = { show_customer_names: 1, show_amounts: 1, embed_color: '#112233' };
const HIDDEN = { show_customer_names: 0, show_amounts: 0, embed_color: '#112233' };
const drawn = (type, cfg = SHOWN, more) => { const e = eventEmbed(readEvent(envelope(type, EVENTS[type], more), G), cfg).toJSON(); return { ...e, f: Object.fromEntries((e.fields || []).map((f) => [f.name, f.value])) }; };

/** Fourthwall's API as documented, answering from memory. */
const API = 'https://api.fourthwall.com/open-api/v1.0';
const SHOP = { id: 'sh_1', name: 'Maple Shop', domain: 'maple-shop.fourthwall.com', publicDomain: 'shop.example.com', status: 'LIVE' };
const asked = [];
let answers, hooksMade;
const fourthwall = async (config) => {
    const url = axios.getUri(config);
    const what = `${config.method.toUpperCase()} ${url}`;
    asked.push({ what, body: config.data ? JSON.parse(config.data) : null, auth: config.headers.Authorization });
    const hit = Object.entries(answers).find(([k]) => what.startsWith(k));
    let [status, data] = hit ? hit[1] : [404, {}];
    if (data === 'webhook') data = { id: `wcon_${++hooksMade}`, apiVersion: 'V1' };   // no secret in it
    return { status, data, headers: {}, config, statusText: '' };
};

let db;
test.beforeEach(() => {
    db = miniDb({ fourthwall_connections: [], fourthwall_event_routing: [], fourthwall_guild_config: [], fourthwall_seen_events: [], fourthwall_undelivered_events: [], fourthwall_orphan_webhooks: [] },
        { ids: { fourthwall_connections: 'id' }, keys: { fourthwall_connections: ['guild_id', 'shop_handle'], fourthwall_event_routing: ['connection_id', 'event_category'], fourthwall_guild_config: ['guild_id'], fourthwall_seen_events: ['event_id'] } });
    pool.execute = db.execute;
    pool.query = db.query;
    axios.defaults.adapter = fourthwall;
    asked.length = 0;
    hooksMade = 0;
    answers = { [`GET ${API}/shops/current`]: [200, SHOP], [`POST ${API}/webhooks`]: [200, 'webhook'], [`DELETE ${API}/webhooks/`]: [200, {}] };
});
const connect = (more = {}) => new FourthwallManager(null).connectShop({ guildId: G, apiUser: 'fw_api_x', apiPass: 'pw', signingSecret: SECRET, connectedBy: USER, ...more });

test('connecting makes one webhook at the documented address and saves the secret the owner copied', async () => {
    const r = await connect();
    assert.deepEqual([r.shopHandle, r.shopName], ['maple-shop', 'Maple Shop']);
    assert.deepEqual(asked.map((a) => a.what), [`GET ${API}/shops/current`, `POST ${API}/webhooks`]);
    assert.equal(asked[0].auth, `Basic ${Buffer.from('fw_api_x:pw').toString('base64')}`);
    const [row] = db.tables.fourthwall_connections;
    assert.ok(asked[1].body.url.endsWith(`/webhooks/fourthwall/${row.connection_token}`));
    assert.deepEqual(asked[1].body.allowedTypes, ALL_EVENT_TYPES);
    assert.ok(!ALL_EVENT_TYPES.includes('ORDER_UPDATED'), 'a change of address is not a new order');
    for (const plain of ['fw_api_x', SECRET]) assert.ok(!JSON.stringify(row).includes(plain), 'stored encrypted');
    const on = db.tables.fourthwall_event_routing.filter((x) => x.enabled).map((x) => x.event_category);
    assert.deepEqual(on, ['orders', 'donations', 'memberships', 'giveaways'], 'promo codes, sign-ups and carts wait to be chosen');
});

test('connecting again replaces login, secret and webhook, and keeps what the server chose', async () => {
    await connect();
    const [row] = db.tables.fourthwall_connections;
    const before = { token: row.connection_token, secret: row.webhook_secret };
    await new FourthwallManager(null).setRouting({ guildId: G, connectionId: row.id, category: 'donations', channelId: null, enabled: false });
    await connect({ signingSecret: 'another-secret' });
    assert.equal(db.tables.fourthwall_connections.length, 1);
    assert.equal(row.connection_token, before.token);
    assert.notEqual(row.webhook_secret, before.secret);
    assert.deepEqual(webhooksOf(row), [{ id: 'wcon_2' }]);
    assert.equal(asked.at(-1).what, `DELETE ${API}/webhooks/wcon_1`);
    assert.equal(db.tables.fourthwall_event_routing.find((x) => x.event_category === 'donations').enabled, 0);
});

test('a refused login or a refused webhook leaves nothing behind and says why', async () => {
    answers[`GET ${API}/shops/current`] = [401, {}];
    await assert.rejects(connect(), (e) => e.fourthwall && /did not accept this API username and password/.test(e.message));
    answers = { [`GET ${API}/shops/current`]: [200, SHOP], [`POST ${API}/webhooks`]: [400, { code: 'WEBHOOK_URI_UNALLOWED_DOMAIN' }] };
    await assert.rejects(connect(), /WEBHOOK_URI_UNALLOWED_DOMAIN/);
    assert.equal(db.tables.fourthwall_connections.length, 0);
    axios.defaults.adapter = async () => { throw new Error('timeout of 15000ms exceeded'); };
    await assert.rejects(platformClient('u', 'p').getShop(), /Fourthwall did not answer/);
});

test('disconnecting deletes the webhook, and tries again later when Fourthwall is away', async () => {
    await connect();
    answers = { [`DELETE ${API}/webhooks/`]: [500, {}] };
    await new FourthwallManager(null).disconnectShop({ guildId: G, shopHandle: 'maple-shop' });
    assert.equal(db.tables.fourthwall_connections.length, 0);
    assert.deepEqual(db.tables.fourthwall_orphan_webhooks.map((o) => o.webhook_id), ['wcon_1']);
});

// ── the webhook ──
let server, base;
const posted = [];
const guild = { id: G, channels: { cache: new Map([[CH, { id: CH, type: 0 }], [VOICE, { id: VOICE, type: 2 }]]) } };
const bot = inServers({ channels: { fetch: async (id) => ({ send: async (m) => posted.push([id, m]) }) } });
let online = true;
test.before(async () => {
    bot.fourthwallManager = new FourthwallManager(bot);
    botManager.getClientForGuild = () => (online ? bot : null);
    const app = express();
    app.use('/webhooks/fourthwall', webhook);
    app.use(express.json());
    app.use('/api/:guildId', (req, _res, next) => { req.user = { id: USER }; req.guildObject = guild; next(); });
    app.use('/api/:guildId', api);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());
async function fourthwallSends(payload, { secret = SECRET, token = db.tables.fourthwall_connections[0]?.connection_token } = {}) {
    const body = JSON.stringify(payload);
    const res = await fetch(`${base}/webhooks/fourthwall/${token}`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Fourthwall-Hmac-SHA256': crypto.createHmac('sha256', secret).update(body).digest('base64') } });
    await new Promise((r) => setTimeout(r, 40));   // it answers first and posts after
    return res.status;
}

test('an order arrives in the default channel once, without email or address', async () => {
    await connect();
    await new FourthwallManager(null).setGuildConfig(G, { default_channel_id: CH });
    posted.length = 0;
    const order = envelope('ORDER_PLACED', EVENTS.ORDER_PLACED);
    assert.equal(await fourthwallSends(order), 204);
    assert.equal(await fourthwallSends(order), 204, 'the same event again');
    assert.equal(posted.length, 1);
    const [channel, message] = posted[0];
    assert.equal(channel, CH);
    assert.deepEqual(message.allowedMentions, { parse: [] });
    const text = JSON.stringify(message.embeds[0].toJSON());
    assert.match(text, /New order/);
    assert.match(text, /My t\\*-shirt/);
    assert.match(text, /\$28\.50/);
    assert.doesNotMatch(text, /example\.invalid|Real Name|A Street|Johnny/);
    assert.ok(db.tables.fourthwall_connections[0].last_event_at);
    assert.equal(await fourthwallSends(envelope('PROMOTION_CREATED', EVENTS.PROMOTION_CREATED)), 204);
    assert.equal(posted.length, 1, 'promotions were not chosen');
});

test('a wrong signing secret is refused and shown on the page until an event fits', async () => {
    await connect();
    const refused = async () => (await (await fetch(`${base}/api/${G}/connections`)).json()).connections[0].secret_refused;
    assert.equal(await refused(), false);
    assert.equal(await fourthwallSends(envelope('DONATION', EVENTS.DONATION), { secret: 'typo' }), 401);
    assert.equal(await refused(), true);
    assert.equal(await fourthwallSends(envelope('DONATION', EVENTS.DONATION)), 204);
    assert.equal(await refused(), false);
    assert.equal(await fourthwallSends(envelope('DONATION', EVENTS.DONATION), { token: 'gone' }), 410, 'a shop that was disconnected: Fourthwall deletes the webhook');
});

test('while the bot is offline the event waits without the customer\'s email or address', async () => {
    await connect();
    online = false;
    try { await fourthwallSends(envelope('ORDER_PLACED', EVENTS.ORDER_PLACED)); } finally { online = true; }
    const [waiting] = db.tables.fourthwall_undelivered_events;
    assert.equal(JSON.parse(waiting.payload).type, 'ORDER_PLACED');
    assert.doesNotMatch(waiting.payload, /example\.invalid|Real Name|A Street/);
});

// ── the messages ──
test('every kind of event has a message with what Fourthwall sends', () => {
    assert.equal(drawn('ORDER_PLACED').description, 'From **Johnny\\_123**');
    assert.deepEqual(drawn('ORDER_PLACED').f, { Items: '- My t\\-shirt \u00d7 2', Total: '$28.50' });
    assert.match(drawn('ORDER_PLACED').footer.text, /FWPP$/);
    assert.deepEqual(drawn('GIFT_PURCHASE').f, { Items: '- Mug \u00d7 3', Total: '$30.00' });
    assert.equal(drawn('DONATION').f.Total, '$10.00');
    assert.doesNotMatch(drawn('DONATION').f.Message, /@everyone/);
    assert.deepEqual([drawn('SUBSCRIPTION_PURCHASED').title, drawn('SUBSCRIPTION_PURCHASED').f], ['New member', { Paid: 'Monthly', Price: '$5.00' }]);
    assert.deepEqual([drawn('SUBSCRIPTION_EXPIRED').title, drawn('SUBSCRIPTION_EXPIRED').description], ['Membership ended', '**Johnny**']);
    assert.match(drawn('GIFT_DRAW_STARTED').description, /^Mug\nEnds <t:\d+:R>$/);
    assert.equal(drawn('GIFT_DRAW_ENDED').f.Winners, 'lucky');
    assert.deepEqual(drawn('PROMOTION_CREATED').f, { Code: '`SUMMER10`', Discount: '10% and free shipping', Status: 'Live' });
    assert.deepEqual(drawn('PROMOTION_STATUS_CHANGED').f, { Codes: '`A1` `B2`', Discount: '$5.00', Status: 'Ended' });
    assert.equal(drawn('CART_ABANDONED_24H').description, '2 items, left alone for 24 hours.');
    assert.equal(drawn('DONATION', SHOWN, { testMode: true }).footer.text, 'Test from Fourthwall');
    for (const c of CATEGORIES) assert.ok(ALL_EVENT_TYPES.some((t) => readEvent(envelope(t, {}), G)), c.key);
    for (const t of ALL_EVENT_TYPES) assert.ok(eventEmbed(readEvent(envelope(t, {}), G), SHOWN).toJSON().title, `${t} with nothing in it`);
});

test('names and amounts stay out when the server hides them, and nothing private is ever in a message', () => {
    for (const type of Object.keys(EVENTS)) {
        const text = JSON.stringify(drawn(type, HIDDEN));
        assert.doesNotMatch(text, /Johnny|lucky/, type);
        if (!type.startsWith('PROMOTION')) assert.doesNotMatch(text, /\$/, type);
        assert.doesNotMatch(JSON.stringify(drawn(type)), /example\.invalid|private words/, type);
    }
    const a = drawn('DONATION', HIDDEN).description, b = drawn('ORDER_PLACED', HIDDEN).description;
    assert.match(a, /Supporter #\d{4}/);
    assert.equal(a, b, 'the same person keeps the same number');
    assert.equal(money({ value: 0.5, currency: 'EUR' }), '\u20ac0.50');
    assert.equal(money(null), null);
});

// ── the page ──
const call = async (method, url, body) => { const r = await fetch(`${base}/api/${url}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, ...(await r.json()) }; };

test('the page connects a shop, chooses channels, and sees no login, secret or webhook address', async () => {
    assert.match((await call('POST', `${G}/connections`, { api_username: 'fw_api_x', api_password: 'pw' })).error, /signing secret/);
    assert.equal((await call('POST', `${G}/connections`, { api_username: 'fw_api_x', api_password: 'pw', signing_secret: SECRET })).shop_name, 'Maple Shop');
    const seen = await call('GET', `${G}/connections`);
    const [shop] = seen.connections;
    assert.deepEqual([shop.routing.orders, shop.routing.promotions], ['default', 'off']);
    const [row] = db.tables.fourthwall_connections;
    for (const secret of [row.connection_token, row.api_username, row.webhook_secret, 'wcon_1']) assert.ok(!JSON.stringify(seen).includes(secret));

    assert.equal((await call('PUT', `${G}/connections/${shop.id}/routing`, { orders: CH, donations: 'off', promotions: 'default' })).ok, true);
    const now = (await call('GET', `${G}/connections`)).connections[0].routing;
    assert.deepEqual([now.orders, now.donations, now.promotions, now.memberships], [CH, 'off', 'default', 'default']);
    assert.match((await call('PUT', `${G}/connections/${shop.id}/routing`, { orders: VOICE })).error, /text channel/);
    await new FourthwallManager(null).setGuildConfig(G, { default_channel_id: CH, show_customer_names: 1, embed_color: '#aabbcc' });
    assert.deepEqual((await call('GET', `${G}/connections`)).config, { default_channel_id: CH, show_customer_names: true, show_amounts: true, embed_color: '#aabbcc' });
});

test('the page is on the dashboard', () => {
    const pages = parsePageMap(fs.readFileSync(path.join(root, 'dashboard/views/manage-tailwind.ejs'), 'utf8'));
    assert.equal(pages.find((p) => p.page === 'fourthwall')?.partial, 'fourthwall', 'a generated page stood in for it, without the shops');
});

test('somebody who manages another server cannot touch this shop', async () => {
    await connect();
    const { id } = db.tables.fourthwall_connections[0];
    assert.deepEqual((await call('GET', `${OTHER}/connections`)).connections, []);
    assert.equal((await call('PUT', `${OTHER}/connections/${id}/routing`, { orders: CH })).status, 404);
    assert.equal((await call('DELETE', `${OTHER}/connections/${id}`)).status, 404);
    assert.equal(db.tables.fourthwall_event_routing.find((r) => r.event_category === 'orders').channel_id ?? null, null);
    assert.equal((await call('DELETE', `${G}/connections/${id}`)).ok, true);
    assert.equal(db.tables.fourthwall_connections.length, 0);
});

test('the page: the form sends all three values, and a refused secret is said in words', async () => {
    const { parseHTML } = await import('linkedom');
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fw-')), 'p.ejs');
    fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/fourthwall'))}) %>`);
    const html = engine.renderFile(file, { guild: { id: G }, channels: [{ id: CH, name: 'shop', type: 0 }] });
    const { document, window } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    // As a browser does: a select has a value, that of the option chosen last.
    Object.defineProperty(Object.getPrototypeOf(document.createElement('select')), 'value', { configurable: true, set(v) { this.chosen = v; }, get() { const all = [...this.querySelectorAll('option')]; return this.chosen ?? (all.find((o) => o.selected) || all[0])?.getAttribute('value') ?? ''; } });
    let connections = [];
    const sent = [];
    const fetchFake = async (url, o = {}) => {
        if (o.method !== 'GET') sent.push([o.method, url.replace(`/api/guilds/${G}/fourthwall`, ''), JSON.parse(o.body || '{}')]);
        if (o.method === 'POST') connections = [{ id: 7, shop_handle: 'maple-shop', shop_name: 'Maple Shop', last_event_at: null, secret_refused: true, routing: { orders: 'default', promotions: 'off' } }];
        const own = { connections, categories: CATEGORIES.filter((c) => ['orders', 'promotions'].includes(c.key)), config: { default_channel_id: null, show_customer_names: false, show_amounts: true, embed_color: '#FF6B35' } };
        return { ok: true, json: async () => (url.endsWith('/tracked') ? { subscriptions: [] } : o.method === 'GET' ? own : { ok: true, shop_name: 'Maple Shop' }) };
    };
    const script = [...document.querySelectorAll('script')].map((s) => s.textContent).find((t) => t.includes('fwConnect'));
    vm.runInNewContext(script, { document, window, CFDialog: dialogStandIn(), fetch: fetchFake });
    const $ = (id) => document.getElementById(id);
    const wait = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
    const press = async (b) => { b.dispatchEvent(new window.Event('click')); await wait(); };
    await wait();
    assert.match($('fwOwnList').textContent, /No shop connected/);
    assert.ok($('fwOwnSettings').hidden);
    for (const id of ['fwApiPass', 'fwSecret']) assert.equal($(id).getAttribute('type'), 'password');
    $('fwApiUser').value = 'u';
    $('fwApiPass').value = 'p';
    await press($('fwConnect'));
    assert.deepEqual(sent, [], 'the secret is missing');
    $('fwSecret').value = 's';
    await press($('fwConnect'));
    assert.deepEqual(sent, [['POST', '/connections', { api_username: 'u', api_password: 'p', signing_secret: 's' }]]);
    assert.equal($('fwSecret').value, '', 'nothing stays on the page');
    assert.match($('fwOwnList').textContent, /Maple Shop.*do not fit the signing secret/);
    assert.equal($('fwOwnSettings').hidden, false);
    $('fwNames').checked = true;
    $('fwDefault').value = CH;
    await press($('fwOwnSave'));
    assert.deepEqual(sent.at(-1), ['PUT', `/api/guilds/${G}/feature-config/fourthwall`, { default_channel_id: CH, show_customer_names: true, show_amounts: true, embed_color: '#ff6b35' }]);
    assert.deepEqual(Object.keys(sent.at(-1)[2]).sort(), FEATURE_SPECS.fourthwall.fields.map((f) => f.key).sort(), 'every setting has a control');
    $('fw-route-7-promotions').value = CH;
    await press([...$('fwOwnList').querySelectorAll('button')].find((b) => b.textContent === 'Save channels'));
    assert.deepEqual(sent.at(-1), ['PUT', '/connections/7/routing', { orders: 'default', promotions: CH }]);
});

// ── the commands ──
const interaction = (options, userId = USER) => {
    const out = {};
    return Object.assign(out, {
        user: { id: userId }, guildId: G, memberPermissions: { has: () => true }, client: { fourthwallManager: new FourthwallManager(null) },
        options: { getString: (k) => options[k] ?? null, getInteger: (k) => options[k] ?? null },
        deferReply: async () => {}, editReply: async (r) => { out.reply = r; }, showModal: async (m) => { out.modal = JSON.stringify(m.toJSON()); },
    });
};

test('the setup form shows the bot owner\'s own login to nobody else', async () => {
    process.env.FW_DEFAULT_API_USERNAME = 'owner-login';
    process.env.FW_DEFAULT_API_PASSWORD = ['owner', 'pass'].join('-');
    try {
        const admin = interaction({});
        await handleSetup(admin);
        assert.doesNotMatch(admin.modal, /owner-/);
        for (const id of ['api_user', 'api_pass', 'signing_secret']) assert.match(admin.modal, new RegExp(`"${id}"`));
        const self = interaction({}, OWNER);
        await handleSetup(self);
        assert.match(self.modal, /owner-login/);
    } finally {
        delete process.env.FW_DEFAULT_API_USERNAME;
        delete process.env.FW_DEFAULT_API_PASSWORD;
    }
});

test('/fourthwall stats and recent read the documented lists', async () => {
    await connect();
    const now = new Date().toISOString();
    const order = { friendlyId: 'D3XZFWPP', status: 'CONFIRMED', createdAt: now, amounts: { total: usd(20) } };
    answers[`GET ${API}/order`] = [200, { results: [order, { ...order, friendlyId: 'X', status: 'CANCELLED' }], total: 2 }];
    answers[`GET ${API}/donations`] = [200, { results: [{ status: 'COMPLETED', createdAt: now, username: 'Rowan', amounts: { total: usd(5) } }, { status: 'FAILED', createdAt: now, amounts: { total: usd(99) } }], total: 2 }];
    answers[`GET ${API}/memberships/members`] = [200, { results: [], total: 12 }];
    const stats = interaction({ shop: 'maple-shop', period: '7d' });
    await handleStats(stats);
    const f = Object.fromEntries(stats.reply.embeds[0].toJSON().fields.map((x) => [x.name, x.value]));
    assert.deepEqual(f, { Orders: '2', Revenue: '$20.00', Donations: '1 ($5.00)', Members: '12' });
    assert.match(decodeURIComponent(asked.find((a) => a.what.includes('/order')).what), /createdAt\[gt\]=20/);
    const recent = interaction({ shop: 'maple-shop', kind: 'orders' });
    await handleRecent(recent);
    assert.match(recent.reply.embeds[0].toJSON().description, /D3XZFWPP: \$20\.00/);
});
