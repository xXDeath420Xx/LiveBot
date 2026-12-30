/*
 * "Instant gift alerts" of a server (dashboard/routes/webhooks/throne.js): a URL that is named after a creator posts that creator's gifts
 * only. One for another name is kept and shown on the Throne page, where an admin accepts the name or leaves the gift out. The real
 * receiver, API and page; the database is a few rows in memory, Throne a key pair made here, Discord a channel that keeps what is sent.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import axios from 'axios';
import { openPage, viaApp } from './fixtures/page-dom.js';
import { agreementNeeds } from '../core/settings-agreement.js';

process.env.NODE_ENV = 'test';
const throne = crypto.generateKeyPairSync('ed25519');
process.env.THRONE_WEBHOOK_PUBLIC_KEY_PEM = throne.publicKey.export({ type: 'spki', format: 'pem' });
const { default: pool } = await import('../utils/db.js');
const { default: botManager } = await import('../core/bot-manager.js');
const { default: receiver } = await import('../dashboard/routes/webhooks/throne.js');
const { default: api } = await import('../dashboard/routes/api/features/throne.js');

const GUILD = '100000000000000050', CHANNEL = '100000000000000060', LOG = '100000000000000070';
let sub, events, sent, logged, reachable, discord;
beforeEach(() => { sub = { id: 1, token: 'tok', guild_id: GUILD, channel_id: CHANNEL, throne_username: 'Ann_B', enabled: 1, purpose: 'production', event_count: 0, last_event_at: null }; events = []; sent = []; logged = []; reachable = true; discord = true; });

const real = { query: pool.query, execute: pool.execute, get: axios.get, post: axios.post, bot: botManager.getClientForGuild };
axios.get = axios.post = async () => { throw new Error('Throne is not asked'); };
pool.query = pool.execute = async (sql, p = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    const event = (id) => events.find((e) => e.id === id);
    if (/FROM throne_webhook_subscriptions WHERE token = \?/.test(q)) return [p[0] === sub.token ? [{ ...sub }] : []];
    if (/FROM throne_webhook_subscriptions WHERE guild_id = \?/.test(q)) return [p[0] === GUILD ? [{ ...sub }] : []];
    if (/FROM throne_webhook_subscriptions WHERE id = \? AND guild_id = \?/.test(q)) return [p[0] === sub.id && p[1] === GUILD ? [{ ...sub }] : []];
    if (/^UPDATE throne_webhook_subscriptions SET throne_username = \? WHERE id = \?/.test(q)) { sub.throne_username = p[0]; return [{ affectedRows: 1 }]; }
    if (/^INSERT INTO throne_webhook_events/.test(q)) { events.push({ id: events.length + 1, subscription_id: p[0], event_id: p[2], body: p[6], received_at: new Date('2026-12-20T10:00:00Z'), posted_discord: 0, error: null }); return [{ insertId: events.length, affectedRows: 1 }]; }
    if (/^SELECT body FROM throne_webhook_events WHERE subscription_id = \? AND id < \? AND error LIKE \?/.test(q)) return [events.filter((e) => e.id < p[1] && String(e.error).startsWith(p[2].slice(0, -1)))];
    if (/FROM logging_config/.test(q)) return [[{ guild_id: GUILD, enabled: 1, log_channel_id: LOG, enabled_events: ['system'], events_saved_at: new Date(0) }]];
    if (/^SELECT .* FROM throne_webhook_events WHERE subscription_id IN \(\?\) AND posted_discord = 0 AND error = \?/.test(q)) return [events.filter((e) => p[0].includes(e.subscription_id) && !e.posted_discord && e.error === p[1])];
    if (/SET posted_discord = \?, processed_at = CURRENT_TIMESTAMP, error = \? WHERE id = \?/.test(q)) { Object.assign(event(p[2]), { posted_discord: p[0], error: p[1] }); return [{ affectedRows: 1 }]; }
    if (/SET error = \? WHERE id IN \(\?\) AND error = \?/.test(q)) { for (const e of events) if (p[1].includes(e.id) && e.error === p[2]) e.error = p[0]; return [{ affectedRows: 1 }]; }
    if (/SET error = NULL, processed_at = CURRENT_TIMESTAMP WHERE id = \? AND error = \?/.test(q)) { const e = event(p[0]); if (e.error !== p[1]) return [{ affectedRows: 0 }]; e.error = null; return [{ affectedRows: 1 }]; }
    if (/SET posted_discord = 1 WHERE id = \?/.test(q)) { event(p[0]).posted_discord = 1; return [{ affectedRows: 1 }]; }
    if (/^UPDATE throne_webhook_events SET error = \? WHERE id = \?/.test(q)) { event(p[1]).error = p[0]; return [{ affectedRows: 1 }]; }
    return [/^(INSERT|UPDATE|DELETE)/.test(q) ? { affectedRows: 0, insertId: 0 } : []];
};
const logChannel = { id: LOG, name: 'log', type: 0, isTextBased: () => true, permissionsFor: () => ({ has: () => true }), send: async (m) => { logged.push((m.embeds[0].toJSON?.() ?? m.embeds[0]).description); return { id: '2' }; } };
const channel = { id: CHANNEL, name: 'gifts', type: 0, send: async (m) => { if (!discord) throw new Error('Missing Permissions'); sent.push(m.embeds[0].toJSON()); return { id: '1' }; } };
const guild = { id: GUILD, channels: { cache: new Map([[CHANNEL, channel], [LOG, logChannel]]), fetch: async (id) => { if (id === LOG) return logChannel; await new Promise((r) => setTimeout(r, 30)); if (!reachable) throw new Error('Missing Access'); return channel; } } };
botManager.getClientForGuild = () => ({ guilds: { cache: new Map([[GUILD, guild]]) } });

const app = express();
app.use('/webhooks/throne', receiver);
app.use('/api/guilds/:guildId/throne', express.json(), (req, res, next) => { req.guildObject = { ...guild, id: req.params.guildId }; next(); }, api);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const origin = `http://127.0.0.1:${server.address().port}`;
after(async () => { server.closeAllConnections?.(); server.close(); Object.assign(pool, { query: real.query, execute: real.execute }); Object.assign(axios, { get: real.get, post: real.post }); botManager.getClientForGuild = real.bot; await pool.end().catch(() => {}); });

async function gift(creator, item = 'Desk lamp') {
    const body = JSON.stringify({ event_type: 'gift_purchased', event_id: crypto.randomUUID(), data: { creator_username: creator, gifter_username: 'Kestrel', item_name: item, price: 2599, currency: 'EUR' } });
    const at = Math.floor(Date.now() / 1000);
    const r = await fetch(`${origin}/webhooks/throne/tok`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-signature-timestamp': String(at), 'x-signature-ed25519': crypto.sign(null, Buffer.from(`${at}.${body}`), throne.privateKey).toString('hex') } });
    await new Promise((x) => setTimeout(x, 120));
    return r.status;
}
const posted = () => sent.map((e) => e.description.match(/gifted \*\*(.*)\*\*/)[1]);
const say = async (body, guildId = GUILD) => { const r = await fetch(`${origin}/api/guilds/${guildId}/throne/webhooks/1/waiting`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };

test('only the creator the URL is named after, however the name is written; a URL without a name takes everybody', async () => {
    assert.deepEqual([await gift('ANN_b'), await gift('robin')], [200, 200], 'Throne is told that it arrived');
    assert.deepEqual([posted(), events.map((e) => [e.posted_discord, e.error])], [['Desk lamp'], [[1, null], [0, 'other_creator']]]);
    for (const name of ['https://throne.com/ann_b', ' @Ann_B ']) { sent = []; sub.throne_username = name; await gift('ann_b'); assert.equal(sent.length, 1, name); }
    for (const name of [null, '', ' ']) { sent = []; sub.throne_username = name; await gift('robin'); assert.equal(sent.length, 1, String(name)); }
    sent = []; sub.throne_username = 'for Ann'; await gift('ann_b');
    assert.deepEqual([sent.length, events.at(-1).error], [0, 'other_creator'], 'a label that is no Throne name loses nothing either');
});

const text = (p) => p.document.getElementById('cfk-throne-wh-list').textContent.replace(/\s+/g, ' ');
const page = () => openPage('throne', { locals: { guild: { id: GUILD, name: 'Maple Hollow' }, channels: [{ id: CHANNEL, name: 'gifts', type: 0 }] }, answer: viaApp(origin, 'admin') });

test('the page shows the kept gifts; accepting the name posts them with their date, and the next one comes by itself', async () => {
    await gift('Robin', 'Mug'); await gift('robin', 'Lamp');
    let p = await page();
    assert.match(text(p), /2 gifts for robin arrived at the address of Ann_B\. Not posted yet\./);
    await p.press('Accept robin from now on');
    assert.deepEqual([sub.throne_username, posted(), sent[0].timestamp], ['robin', ['Mug', 'Lamp'], '2026-12-20T10:00:00.000Z']);
    assert.doesNotMatch(text(p), /arrived at the address/);
    await gift('robin', 'Chair');
    assert.deepEqual(posted(), ['Mug', 'Lamp', 'Chair']);
    assert.equal((await say({ name: 'robin', accept: true }))[0], 404, 'a second click posts nothing again');
    await gift('wren');
    p = await page();
    assert.match(text(p), /A gift for wren arrived at the address of robin\./);
    await p.press('Leave it out');
    assert.deepEqual([sub.throne_username, posted().length, events.at(-1).error], ['robin', 3, 'other_creator_left_out']);
    assert.doesNotMatch(text(p), /arrived at the address/);
});

test('it does not wait unseen: on the overview, and one line in the log for the first gift of each name', async () => {
    for (const name of ['robin', 'Robin', 'wren', 'ann_b']) await gift(name);
    for (let i = 0; i < 40 && logged.length < 2; i++) await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(logged.map((t) => t.match(/^A gift for (\S+) arrived at the address of (.*?)\. It/).slice(1)), [['robin', 'Ann\\_B'], ['wren', 'Ann\\_B']]);
    assert.equal(logged.join().includes('Kestrel'), false, 'not who gave it');
    const [need] = agreementNeeds({ levelingOn: true, throneWaiting: 3 }).filter((n) => /throne/.test(n.key));
    assert.deepEqual([need.page, need.kind], ['throne', 'setup']);
    assert.match(need.text, /^3 Throne gifts are not posted: they arrived for another name/);
    assert.deepEqual(agreementNeeds({ levelingOn: true, throneWaiting: 0 }).filter((n) => /throne/.test(n.key)), []);
});

test('nothing is lost when Discord does not take it, and only this server can answer', async () => {
    await gift('robin');
    assert.equal((await say({ name: 'robin', accept: true }, '100000000000000051'))[0], 404);
    assert.equal((await say({ name: 'somebody', accept: true }))[0], 404, 'not a name nobody sent a gift for');
    reachable = false;
    assert.deepEqual([(await say({ name: 'robin', accept: true }))[0], sub.throne_username, events[0].error], [409, 'Ann_B', 'other_creator']);
    reachable = true; discord = false;
    assert.deepEqual([(await say({ name: 'robin', accept: true }))[0], events[0].error], [502, 'other_creator']);
    discord = true;
    const both = await Promise.all([say({ name: 'robin', accept: true }), say({ name: 'robin', accept: true })]);
    assert.deepEqual([both.reduce((n, [, b]) => n + (b.posted || 0), 0), posted()], [1, ['Desk lamp']], 'two admins at once');
});
