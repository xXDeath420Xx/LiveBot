import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import configCache from '../utils/configCache.js';
import { receiveForTest } from '../core/cache-bus.js';
import { isSharedHost, isSafeDomain, listEntry, matchListed, setOverrideSafeDomains } from '../core/safe-domains.js';

/*
 * The scam lists name a whole site when one page on it was bad: links to Google Sites, Pastebin, ffm.to and bit.ly were
 * removed as phishing, and in some servers the member was timed out or banned for them. A site where anybody can
 * publish is now asked about, never removed for its name; a listed page of one still is, and so is any part of a
 * listed scam site. Bot processes: the list is in memory, and a refresh or a decision reaches every one of them.
 */
const G = '100000000000000401';
const ALERTS = '100000000000000411';
const CHAT = '100000000000000412';
let CONFIG = {};
let LIST = [];
let loads = 0;
const writes = [];
const realExecute = pool.execute;
const realQuery = pool.query;
async function answer(sql, args = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT domain FROM phishing_domains$/.test(q)) { loads++; return [LIST.map((domain) => ({ domain }))]; }
    if (/FROM phishing_config WHERE guild_id = \?/.test(q)) return [[{ guild_id: G, enabled: 1, scan_images: 0, log_detections: 1, alert_channel_id: ALERTS, ...CONFIG }]];
    if (/^SELECT/i.test(q)) return [[]];
    writes.push({ q, args });
    return [{ affectedRows: 1, insertId: 9 }];
}
pool.execute = answer;
pool.query = answer;
after(async () => { pool.execute = realExecute; pool.query = realQuery; await pool.end().catch(() => {}); });

const { default: PhishingDetectionManager, phishingLookup, phishingListSize, applyDomainDecision, RELOAD_SPREAD_MS } = await import('../core/phishing-detection-manager.js');
const { invalidate } = await import('../core/message-threats.js');
const manager = new PhishingDetectionManager(null);
const load = async (list) => { LIST = list; await manager.loadDomains({ force: true }); };

beforeEach(async () => {
    CONFIG = { action: 'ban' };
    writes.length = 0;
    invalidate(G); configCache.invalidate('phishing_config', G);
    await load(['evil.example', 'pastebin.com', 'http://bit.ly/2zO2iBr', 'bit.ly.', 'www.ffm.to', 'foo.weebly.com', 'dweb.link']);
});

let seq = 0;
function post(content, { userId = `1000000000000005${String(++seq).padStart(2, '0')}` } = {}) {
    const channel = (id) => ({
        id, name: id === ALERTS ? 'alerts' : 'chat', guild: { id: G }, parentId: null, sent: [], isTextBased: () => true, toString: () => `<#${id}>`,
        permissionsFor: () => ({ has: () => true }), send: async function (p) { this.sent.push(p); return { id: '1', channelId: id }; },
    });
    const alerts = channel(ALERTS);
    const chat = channel(CHAT);
    const user = { id: userId, bot: false, tag: 'someone', username: 'someone', createdTimestamp: Date.now() - 9e10, createdAt: new Date(Date.now() - 9e10) };
    const guild = {
        id: G, name: 'Test server', ownerId: '1', client: { user: { id: '2' } }, roles: { cache: new Collection() },
        channels: { cache: new Collection([[ALERTS, alerts], [CHAT, chat]]), fetch: async (id) => (id === ALERTS ? alerts : null) },
        members: { cache: new Collection(), me: { permissions: { has: () => true }, roles: { highest: { position: 50, name: 'Bot' } } } },
    };
    const member = {
        id: userId, guild, user, joinedTimestamp: Date.now() - 9e9, roles: { cache: new Collection(), highest: { position: 1, name: 'Member' } },
        permissions: { has: () => false }, bannable: true, moderatable: true, kickable: true, done: [],
        ban: async () => { member.done.push('ban'); }, timeout: async () => { member.done.push('timeout'); }, kick: async () => { member.done.push('kick'); },
    };
    const message = {
        id: `${Date.now()}${seq}`, guild, channel: chat, author: user, member, content, client: guild.client, url: 'https://discord.com/channels/x', attachments: new Collection(),
        mentions: { users: new Collection(), roles: new Collection() }, deleted: 0, delete: async () => { message.deleted++; },
    };
    return { message, member, alerts, userId };
}

test('which names stand for one site, and which for thousands of owners', () => {
    for (const h of ['sites.google.com', 'pastebin.com', 'www.ffm.to', 'bit.ly', 'linktr.ee', 's3.us-east-2.amazonaws.com', 'nyc3.digitaloceanspaces.com']) assert.ok(isSharedHost(h), h);
    for (const h of ['foo.weebly.com', 'bucket.s3.us-east-2.amazonaws.com', 'evil.example', 'grabify.link', 'iplogger.org']) assert.equal(isSharedHost(h), false, h);
    // Found on the lists by name, although they are ordinary big sites; their subdomains would now be caught too.
    for (const h of ['www.counter-strike.net', 'secure.gravatar.com', 'reward.ff.garena.com', 'articulo.mercadolibre.com.ar']) assert.ok(isSafeDomain(h), h);
    const slow = Date.now();
    isSharedHost(`s3${'-a'.repeat(120)}.example`);
    assert.ok(Date.now() - slow < 100, 'a hostile host name costs nothing');
});

test('one listed page of a shared host stays one page', () => {
    assert.equal(listEntry('http://bit.ly/2zO2iBr'), 'bit.ly/2zo2ibr');
    assert.equal(listEntry('https://www.evil.example/login?x=1'), 'evil.example');
    assert.equal(listEntry('foo.weebly.com/'), 'foo.weebly.com');
    const has = (n) => ['bit.ly/2zo2ibr', 'evil.example', 'dweb.link'].includes(n);
    assert.deepEqual(matchListed('bit.ly', has, 'https://bit.ly/2ZO2ibr?utm=1'), { listed: 'bit.ly/2zo2ibr', shared: null });
    assert.deepEqual(matchListed('bit.ly', has, 'https://bit.ly/other'), { listed: null, shared: null });
    assert.deepEqual(matchListed('a.b.evil.example', has), { listed: 'evil.example', shared: null });
    assert.deepEqual(matchListed('someone.dweb.link', has), { listed: null, shared: null }, 'one site on a listed page builder is not listed');
    assert.deepEqual(matchListed('notevil.example', has), { listed: null, shared: null });
    assert.deepEqual(matchListed('shop.fine.co.uk', (n) => n === 'co.uk'), { listed: null, shared: null }, 'one bad line never covers a country');
});

test('a part of a listed scam site is removed like the site itself', async () => {
    const { message, member, alerts } = post('look https://login.evil.example/claim');
    assert.equal(await manager.checkMessage(message), true);
    assert.equal(message.deleted, 1);
    assert.deepEqual(member.done, ['ban'], 'the server chose Ban');
    assert.match(JSON.stringify(alerts.sent[0].embeds[0].data), /evil\.example/);
    assert.equal(phishingLookup('login.evil.example'), 'evil.example');
});

test('a link to Pastebin, ffm.to or bit.ly stays up; the moderators are asked once a day per member and site', async () => {
    const first = post('my notes https://pastebin.com/abc123 thanks');
    assert.equal(await manager.checkMessage(first.message), false);
    assert.equal(first.message.deleted, 0);
    assert.deepEqual(first.member.done, []);
    assert.equal(first.alerts.sent.length, 1);
    const card = first.alerts.sent[0];
    assert.match(card.embeds[0].data.title, /Link to check: Review alert/);
    assert.match(JSON.stringify(card.embeds[0].data.fields), /pastebin\.com.*anybody can publish/);
    assert.deepEqual(card.components[0].components.map((b) => b.data.label), ['Ban', 'Dismiss']);

    const again = post('and https://pastebin.com/def456', { userId: first.userId });
    await manager.checkMessage(again.message);
    assert.equal(again.alerts.sent.length, 0, 'asked already today');
    const other = post('new single https://ffm.to/song');
    assert.equal(await manager.checkMessage(other.message), false);
    assert.equal(other.message.deleted, 0);
    assert.equal(other.alerts.sent.length, 1);
});

test('a listed page on a shortener is still removed, also behind a harmless one', async () => {
    const { message, member } = post('https://bit.ly/fine and https://bit.ly/2ZO2IBR');
    assert.equal(await manager.checkMessage(message), true);
    assert.equal(message.deleted, 1);
    assert.deepEqual(member.done, ['ban']);
});

test('a site the server allowed is not asked about', async () => {
    CONFIG = { action: 'delete', whitelist_domains: JSON.stringify(['pastebin.com', 'evil.example']) };
    invalidate(G); configCache.invalidate('phishing_config', G);
    const { message, alerts } = post('https://pastebin.com/abc https://x.evil.example/');
    assert.equal(await manager.checkMessage(message), false);
    assert.equal(alerts.sent.length, 0);
    assert.equal(message.deleted, 0);
});

test('a decision made in another process counts here at once, without reading the list again', async () => {
    const before = loads;
    const say = (domain, kind) => receiveForTest(JSON.stringify({ o: 'another-process', n: 'core/phishing-detection-manager.js#applyDomainDecision', a: [domain, kind] }));
    assert.equal(say('fresh-scam.example', 'block'), 'applied');
    assert.equal(phishingLookup('fresh-scam.example'), 'fresh-scam.example');
    say('evil.example', 'allow');
    assert.equal(phishingLookup('login.evil.example'), null);
    say('evil.example', 'unallow');
    say('evil.example', 'block');
    assert.equal(phishingLookup('login.evil.example'), 'evil.example');
    say('telegra.ph/bad-page', 'block');
    assert.equal(phishingLookup('telegra.ph', 'https://telegra.ph/Bad-Page'), 'telegra.ph/bad-page');
    say('telegra.ph/bad-page', 'unblock');
    assert.equal(phishingLookup('telegra.ph', 'https://telegra.ph/bad-page'), null);
    applyDomainDecision('fresh-scam.example', 'unblock');
    assert.equal(phishingLookup('fresh-scam.example'), null);
    assert.equal(loads, before);
    setOverrideSafeDomains([]);
});

test('after a refresh in another process this one loads the list again within a minute', async (t) => {
    LIST = ['evil.example', 'brand-new-scam.example'];
    assert.equal(phishingLookup('brand-new-scam.example'), null);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    receiveForTest(JSON.stringify({ o: 'another-process', n: 'core/phishing-detection-manager.js#reloadPhishingList', a: [] }));
    t.mock.timers.tick(RELOAD_SPREAD_MS);
    t.mock.timers.reset();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(phishingLookup('brand-new-scam.example'), 'brand-new-scam.example');
    assert.equal(phishingListSize(), 2);
});

test('a word like "bot" or "ban" next to a scam link is no way out of the punishment; a report is', async () => {
    const outcome = async (content, { names = null, picture = false, moderator = false } = {}) => {
        const { message, member } = post(content);
        if (names) message.mentions.users.set(names, { id: names });
        if (picture) message.attachments.set('1', { name: 'proof.png', contentType: 'image/png', width: 10, height: 10, url: 'https://cdn.example/proof.png' });
        if (moderator) member.permissions = { has: (p) => p === PermissionFlagsBits.ModerateMembers };
        assert.equal(await manager.checkMessage(message), true);
        assert.equal(message.deleted, 1, `removed either way: ${content}`);
        return member.done.length ? 'punished' : 'not punished';
    };
    const SOMEBODY = '100000000000000777';
    for (const text of ['promote your bot here https://evil.example', 'ban fake accounts with this https://evil.example/login', 'https://steam-bot.evil.example/ban/123456789012345678']) {
        assert.equal(await outcome(text), 'punished', text);
    }
    assert.equal(await outcome(`<@${SOMEBODY}> is a scam bot https://evil.example`, { names: SOMEBODY }), 'not punished');
    assert.equal(await outcome(`${SOMEBODY} sent me this spam https://evil.example`), 'not punished');
    assert.equal(await outcome(`${SOMEBODY} https://evil.example`, { picture: true }), 'not punished', 'a user id with a screenshot');
    assert.equal(await outcome("don't click this https://evil.example"), 'not punished', 'warning the others');
    assert.equal(await outcome('https://evil.example', { moderator: true }), 'not punished');
});
