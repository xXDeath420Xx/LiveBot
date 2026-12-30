/*
 * Throne for streamers (SBOT-39): a streamer types their Throne name, gets an address of their own for Throne's webhook, and gifts arrive.
 * The signature check (core/throne-signature.js), both receivers, the address, and the Connections page. The database is a few rows in
 * memory, Throne is a key pair made here; nothing leaves this process.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import axios from 'axios';
import { studioPage } from './fixtures/studio-page.js';

process.env.NODE_ENV = 'test';
const throne = crypto.generateKeyPairSync('ed25519');
delete process.env.THRONE_WEBHOOK_PUBLIC_KEY_PEM;
const builtIn = await import('../core/throne-signature.js?built-in');
process.env.THRONE_WEBHOOK_PUBLIC_KEY_PEM = throne.publicKey.export({ type: 'spki', format: 'pem' });

const { default: pool } = await import('../utils/db.js');
const { throneProblem } = await import('../core/throne-signature.js');
const { default: pages, throneAddress } = await import('../dashboard/routes/stream-bot.js');
const { createHooksRouter } = await import('../dashboard/routes/stream-bot-hooks.js');
const { default: serverReceiver } = await import('../dashboard/routes/webhooks/throne.js');
const { tipSourceView, throneHookStatus } = await import('../dashboard/services/stream-bot-view.js');

const GUILD = '100000000000000050';
const USER = { id: '100000000000000001', username: 'juniper', guilds: [{ id: GUILD, name: 'Maple Hollow', permissions: '32', owner: false }] };

// ── the database: tip sources, one profile, and what the server receiver knows ──
let sources = [], events = [], alerts = [];
const real = { query: pool.query, execute: pool.execute, post: axios.post };
const answer = async (sql, p = []) => {
    const q = String(sql).replace(/\s+/g, ' ').replace(/`/g, '').trim();
    const src = (ref) => sources.find((s) => s.ref === ref);
    if (/FROM stream_bot_profiles WHERE/.test(q)) return [[{ id: 7, owner_discord_id: USER.id, enabled: 1, settings: '{}', webhook_allow_hosts: '[]' }]];
    if (/^INSERT INTO stream_bot_tip_sources/.test(q)) {
        if (!src(p[2])) sources.push({ id: sources.length + 1, profile_id: p[0], source: p[1], ref: p[2], secret: null, enabled: 1, status: 'new', last_error: null, last_event_at: null });
        return [{ affectedRows: 1 }];
    }
    if (/^SELECT id FROM stream_bot_tip_sources/.test(q)) return [[src(p[2])].filter(Boolean)];
    if (/FROM stream_bot_tip_sources WHERE profile_id = \? ORDER BY id/.test(q)) return [sources.map((s) => ({ ...s, has_secret: 0 }))];
    if (/FROM stream_bot_tip_sources s JOIN .* WHERE s.source = \? AND \(s.ref = \? OR s.ref LIKE \?\) AND s.enabled = 1/.test(q)) {
        assert.ok(p[2].endsWith('/%') && !/[%_]/.test(p[1]), 'only the end of the address is left open');
        return [sources.filter((s) => s.enabled && s.source === p[0] && (s.ref === p[1] || s.ref.startsWith(p[2].slice(0, -1))))];
    }
    if (/^UPDATE stream_bot_tip_sources SET last_event_at = NOW\(\), status = 'ok', last_error = NULL WHERE id/.test(q)) { Object.assign(sources.find((s) => s.id === p[0]), { status: 'ok', last_error: null, last_event_at: new Date() }); return [{ affectedRows: 1 }]; }
    if (/^UPDATE stream_bot_tip_sources SET status/.test(q)) { Object.assign(sources.find((s) => s.id === p[2]), { status: p[0], last_error: p[1] }); return [{ affectedRows: 1 }]; }
    if (/^UPDATE stream_bot_tip_sources SET enabled/.test(q)) { sources.find((s) => s.id === p[2]).enabled = p[0]; return [{ affectedRows: 1 }]; }
    if (/^DELETE FROM stream_bot_tip_sources/.test(q)) { sources = sources.filter((s) => s.id !== p[1]); return [{ affectedRows: 1 }]; }
    if (/^INSERT (IGNORE )?INTO stream_bot_events/.test(q)) { events.push(JSON.stringify(p)); return [{ affectedRows: 1, insertId: events.length }]; }
    if (/FROM throne_webhook_subscriptions WHERE token/.test(q)) return [[{ id: 1, guild_id: GUILD, channel_id: '100000000000000060', throne_username: 'ann_b', enabled: 1, purpose: p[0] }].filter((r) => ['production', 'probe'].includes(r.purpose))];
    if (/FROM throne_webhook_subscriptions WHERE LOWER\(throne_username\)/.test(q)) return [alerts.filter((a) => a.name === p[0] && (!/guild_id IN/.test(q) || p[1].includes(a.guild)))];
    return [/^(INSERT|UPDATE|DELETE)/.test(q) ? { affectedRows: 0, insertId: 0 } : []];
};
pool.query = answer; pool.execute = answer;
/** Which names throne.com knows; null: it does not answer. */
let known = ['ann_b'];
axios.post = async (url, body) => {
    if (!known) throw new Error('no answer');
    const name = body.structuredQuery.where?.fieldFilter.value.stringValue;
    return { data: known.includes(name) ? [{ document: { name: `creators/u:${name}`, fields: { username: { stringValue: name } } } }] : [] };
};

const app = express();
app.set('views', fileURLToPath(new URL('../dashboard/views', import.meta.url)));
app.set('view engine', 'ejs');
app.engine('ejs', (file, given, done) => done(null, JSON.stringify(given.tipSources)));   // what the page is given
app.use(createHooksRouter({ getSb: async () => (await import('../core/stream-bot/index.js')).getStreamBot() }));
app.use('/webhooks/throne', serverReceiver);
app.use(express.json(), (req, res, next) => { req.isAuthenticated = () => true; req.user = USER; next(); }, pages);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
after(async () => { server.closeAllConnections?.(); server.close(); Object.assign(pool, { query: real.query, execute: real.execute }); axios.post = real.post; await pool.end().catch(() => {}); });

const gift = (creator = 'ann_b', over = {}) => JSON.stringify({ contract_version: '1', event_type: 'gift_purchased', event_id: crypto.randomUUID(),
    data: { creator_username: creator, gifter_username: 'Kestrel', item_name: 'Desk lamp', price: 2599, currency: 'EUR', message: 'enjoy', ...over } });
const signed = (body, { at = Math.floor(Date.now() / 1000), key = throne.privateKey } = {}) =>
    ({ 'content-type': 'application/json', 'x-signature-timestamp': String(at), 'x-signature-ed25519': crypto.sign(null, Buffer.from(`${at}.${body}`), key).toString('hex') });
const deliver = async (url, body, headers = signed(body)) => { const r = await fetch(url, { method: 'POST', body, headers }); await new Promise((x) => setTimeout(x, 40)); return r.status; };
const add = async (ref) => { const r = await fetch(`${base}/stream/bot/api/tip-sources`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: 'throne', ref }) }); return { status: r.status, ...(await r.json()) }; };
const fresh = () => { sources = []; events = []; alerts = []; known = ['ann_b']; };
const until = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 10)); return fn(); };

test('a delivery is Throne\'s only with a fresh signature over exactly these bytes', () => {
    const body = Buffer.from(gift());
    const now = Date.now();
    const h = signed(body.toString());
    assert.equal(throneProblem(body, h, { now }), null);
    assert.equal(throneProblem(Buffer.from(body.toString().replace('2599', '9999')), h, { now }), 'signature_mismatch');
    assert.equal(throneProblem(body, signed(body.toString(), { key: crypto.generateKeyPairSync('ed25519').privateKey }), { now }), 'signature_mismatch');
    assert.equal(throneProblem(body, { ...h, 'x-signature-ed25519': undefined }, { now }), 'missing_signature_header');
    assert.equal(throneProblem(body, { ...h, 'x-signature-ed25519': 'zz' }, { now }), 'signature_mismatch');
    assert.equal(throneProblem(body, { ...h, 'x-signature-timestamp': undefined }, { now }), 'missing_or_invalid_timestamp');
    assert.equal(throneProblem(body, h, { now: now + 290_000 }), null, 'a slow network is fine');
    for (const off of [310_000, -310_000]) assert.match(throneProblem(body, h, { now: now + off }), /^timestamp_skew_/, 'an old delivery cannot be played back');
    assert.equal(builtIn.throneKeyLoaded, true, 'the key written in the file can be read');
    assert.equal(builtIn.throneProblem(body, h, { now }), 'signature_mismatch', 'and it is not ours');
});

test('a server\'s address still takes signed deliveries only', async () => {
    fresh();
    const body = gift();
    assert.equal(await deliver(`${base}/webhooks/throne/production`, body), 200);
    assert.equal(await deliver(`${base}/webhooks/throne/production`, body, { 'content-type': 'application/json' }), 401);
    assert.equal(await deliver(`${base}/webhooks/throne/production`, body, signed(body, { at: 1000 })), 401);
    assert.equal(await deliver(`${base}/webhooks/throne/probe`, body, { 'content-type': 'application/json' }), 200, 'the probe only writes down what comes');
    assert.equal(await deliver(`${base}/webhooks/throne/unknown`, body), 404);
});

test('type the name, get an address, and a gift that Throne sends there arrives', async () => {
    fresh();
    const r = await add('https://throne.com/Ann_B');
    assert.equal(r.ok, true);
    assert.match(sources[0].ref, /^[0-9a-f]{32}\/ann_b$/);
    const v = tipSourceView(sources[0], new Map(), base);
    assert.deepEqual([v.refLabel, v.status], ['throne.com/ann_b', 'new']);
    assert.match(v.hookUrl, /\/stream\/bot\/tips\/throne\/[0-9a-f]{32}$/, 'the name is not part of it');

    assert.equal(await deliver(v.hookUrl, gift('Ann_B')), 200);
    await until(() => events.length && sources[0].status === 'ok');
    assert.equal(events.length, 1);
    for (const part of ['throne', 'Kestrel', 'Desk lamp', 'EUR', '25.99', 'enjoy']) assert.ok(events[0].includes(part), part);
    assert.equal(sources[0].status, 'ok');

    assert.equal(await deliver(v.hookUrl, gift(), { 'content-type': 'application/json' }), 401);
    assert.equal(await deliver(v.hookUrl.replace(/.{32}$/, 'f'.repeat(32)), gift()), 404);
    assert.equal(await deliver(v.hookUrl.replace(/.{32}$/, '%25'.repeat(8)), gift()), 404);
    assert.equal(events.length, 1);
});

test('gifts for another Throne account do not count, and the page says so', async () => {
    fresh();
    await add('ann_b');
    const { hookUrl } = tipSourceView(sources[0], new Map(), base);
    for (const [creator, said] of [['mallory', 'throne.com/mallory arrived'], ['<b>x</b>', 'throne.com/bxb arrived'], [undefined, 'throne.com/? arrived']]) {
        assert.equal(await deliver(hookUrl, gift(null, { creator_username: creator })), 200);
        await until(() => sources[0].last_error?.includes(said));
        assert.equal(sources[0].status, 'setup');
        assert.ok(sources[0].last_error.includes(said) && sources[0].last_error.includes('this address is for throne.com/ann_b'), sources[0].last_error);
        assert.ok(sources[0].last_error.length <= 255);
    }
    assert.equal(events.length, 0);
    await deliver(hookUrl, gift());
    await until(() => sources[0].status === 'ok');
    assert.deepEqual([events.length, sources[0].status, sources[0].last_error], [1, 'ok', null], 'a right one clears it');
});

test('opening Connections looks an old entry up again and leaves an address alone', async () => {
    fresh();
    await add('ann_b');
    sources.push({ id: 2, profile_id: 7, source: 'throne', ref: 'old_name', enabled: 1, status: 'listening', last_error: null, last_event_at: null });
    const page = async () => (await fetch(`${base}/stream/bot/connections`)).json();
    const [mine, old] = await page();
    assert.deepEqual([mine.status, mine.lastError, /throne\/[0-9a-f]{32}$/.test(mine.hookUrl)], ['new', null, true]);
    assert.equal(old.status, 'setup', 'no server gets these gifts any more');
    assert.match(old.lastError, /Remove this entry and add Throne again/);
    alerts = [{ id: 1, name: 'old_name', guild: GUILD }];
    assert.deepEqual((await page()).map((s) => [s.status, s.lastError]), [['new', null], ['listening', null]]);
});

test('one address per name: adding it again changes nothing but the switch', async () => {
    fresh();
    await add('ann_b');
    const ref = sources[0].ref;
    sources[0].enabled = 0;
    assert.equal((await add('@ann_b')).id, 1);
    assert.deepEqual([sources.length, sources[0].ref, sources[0].enabled], [1, ref, 1]);
});

test('a name throne.com does not know is refused; Throne not answering is no reason to refuse', async () => {
    fresh();
    for (const bad of ['', '   ', '!!!', 'x'.repeat(61)]) assert.match((await add(bad)).error, /Enter your Throne name/);
    assert.deepEqual(await add('nobody_here'), { status: 400, ok: false, error: 'There is no throne.com/nobody_here. Check the name.' });
    assert.equal(sources.length, 0);
    known = null;
    assert.equal((await add('late_name')).ok, true);
    assert.match(sources[0].ref, /\/late_name$/);
});

test('gifts a server of theirs already gets are taken from there; nothing has to change on Throne', async () => {
    fresh();
    alerts = [{ id: 1, name: 'ann_b', guild: GUILD }];
    assert.equal((await add('ann_b')).ok, true);
    assert.deepEqual([sources[0].ref, sources[0].status], ['ann_b', 'listening']);
    assert.equal(tipSourceView(sources[0], new Map(), base).hookUrl, null);
    assert.equal((await add('ann_b')).id, 1, 'it is there already');
    assert.equal(sources.length, 1);

    fresh();
    alerts = [{ id: 1, name: 'ann_b', guild: '100000000000000051' }];
    await add('ann_b');
    assert.match(sources[0].ref, /\/ann_b$/, 'a server they do not manage gives nobody the gifts of its creator');
    assert.equal((await throneHookStatus(pool, 'ann_b')).status, 'listening', 'entries from before keep looking at every server');
});

test('an old entry that never got a gift makes room for the address; one that works stays', async () => {
    const store = (rows) => ({ gone: [], listTipSources: async () => rows, async deleteTipSource(pid, id) { this.gone.push(id); } });
    const row = (over) => ({ id: 3, source: 'throne', ref: 'ann_b', status: 'setup', ...over });
    const yes = { lookUp: async () => true };
    const s = store([row()]);
    assert.match((await throneAddress(s, 7, 'ann_b', yes)).ref, /^[0-9a-f]{32}\/ann_b$/);
    assert.deepEqual(s.gone, [3]);
    for (const status of ['ok', 'listening']) {
        const w = store([row({ status })]);
        assert.deepEqual(await throneAddress(w, 7, 'ann_b', yes), { had: 3 });
        assert.deepEqual(w.gone, []);
    }
    const wrong = store([row()]);
    assert.match((await throneAddress(wrong, 7, 'ann_b', { lookUp: async () => false })).error, /no throne\.com\/ann_b/);
    assert.deepEqual(wrong.gone, [], 'nothing is removed for a name that does not exist');
    const other = store([row({ source: 'tipeee' }), row({ id: 4, ref: `${'a'.repeat(32)}/ann` })]);
    assert.match((await throneAddress(other, 7, 'ann_b', yes)).ref, /\/ann_b$/);
    assert.deepEqual(other.gone, []);
});

const locals = (tipSources, name = null) => ({ notice: null, channels: [], linkable: [], grant: null, scopes: [], reapprove: [], tipSources, tipOptions: { kofi: [], fourthwall: [], throne: name, bmac: false },
    heart: { pulsoid: { configured: false }, source: null }, botSettings: { storeChat: false, webhookAllowHosts: [] }, youtube: { enabled: false, text: '' } });
const view = (over) => tipSourceView({ id: 5, source: 'throne', ref: `${'a'.repeat(32)}/ann_b`, enabled: 1, status: 'new', last_error: null, last_event_at: null, ...over }, new Map(), 'https://site.example');
const open = (tipSources, name, api = {}) => studioPage('stream-bot/connections', { locals: locals(tipSources, name), scripts: ['stream-bot.js'], api });

test('Connections shows the address with the steps until the first gift is there', async () => {
    const waiting = await open([view()]);
    assert.equal(waiting.text('sb-hook-5'), `https://site.example/stream/bot/tips/throne/${'a'.repeat(32)}`);
    const steps = waiting.all('.sb-hook-steps li').map((n) => n.textContent.replace(/\s+/g, ' ').trim());
    assert.equal(steps.length, 3);
    assert.match(steps[1], /On Throne, open Integrations and there Webhook/);
    assert.equal(waiting.all('.sb-hook-steps a')[0].getAttribute('href'), 'https://throne.com/profile/integrations');
    const works = await open([view({ status: 'ok', last_event_at: new Date() })]);
    assert.equal(works.all('.sb-hook-steps').length, 0);
    assert.equal(works.all('#sb-hook-5').length, 1, 'the address stays');
    const over = await open([view({ ref: 'ann_b', status: 'listening' })]);
    assert.equal(over.all('.sb-hook-url, .sb-hook-steps').length, 0, 'over a server there is no address');
    const patreon = await open([view({ source: 'patreon', ref: 'b'.repeat(32) })]);
    assert.deepEqual([patreon.all('.sb-hook-url').length, patreon.all('.sb-hook-steps').length], [1, 0]);
});

test('the form asks for the Throne name, filled in when it is linked, and sends it; Copy copies the address', async () => {
    const p = await open([view()], 'ann_b', { 'POST /stream/bot/api/tip-sources': { status: 400, error: 'There is no throne.com/ann_c. Check the name.' } });
    const field = p.$('sb-tip-throne');
    assert.equal(field.value, 'ann_b');
    assert.equal(field.closest('[data-tip-for]').hidden, true);
    await p.set('sb-tip-source', 'throne');
    assert.equal(field.closest('[data-tip-for]').hidden, false);
    field.value = 'ann_c';
    await p.submit('sb-tip-form');
    assert.deepEqual(p.calls.find((c) => c.method === 'POST'), { method: 'POST', url: '/stream/bot/api/tip-sources', body: { source: 'throne', ref: 'ann_c' } });
    assert.match(p.text('sb-tip-status'), /There is no throne\.com\/ann_c/);

    const copy = p.all('[data-copy-hook]')[0];
    await p.click(copy);
    assert.match(copy.parentNode.textContent, /Select the address and copy it/, 'without a clipboard');
    assert.equal((await open([], '"><img src=x>')).all('.cf-main img[src="x"], #sb-tip-form img').length, 0);
});
