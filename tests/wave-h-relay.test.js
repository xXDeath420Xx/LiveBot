import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createRelay, attachRelay, decide, formatLine, BUCKETS } from '../core/stream-bot/relay/index.js';
import { relayOf, cleanRelay, targetsFor, defaultRelay, ROUTES } from '../core/stream-bot/relay/settings.js';
import { createRelayRouter } from '../dashboard/routes/studio-web-relay.js';
import { createIo } from '../core/stream-bot/live.js';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { createFeed } from '../core/stream-bot/feed.js';

/*
 * Wave H chat relay (core/stream-bot/relay, dashboard/routes/studio-web-relay.js). Every chat send and Discord post is a fake that only
 * records; nothing reaches Twitch, Kick, YouTube or Discord. No database.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const OWNER = '100000000000000999';
const GUILD = '200000000000000001';
const CHAN = '300000000000000001';

const on = (routes, extra = {}) => relayOf({ enabled: true, holdSeconds: 0, routes: Object.fromEntries(routes.map((r) => [r, true])), ...extra });
const line = (platform, message, user = {}, meta = {}) => ({ type: 'chat', platform, channelId: platform === 'twitch' ? '900' : 'k1', message, metadata: meta,
    user: { id: user.id || '55', login: user.login || 'ann', name: user.name || 'Ann', roles: user.roles || [] } });

function rig(settings, o = {}) {
    let s = settings;
    const sent = []; const posted = []; const timers = [];
    let t = o.t0 || Date.parse('2026-11-23T12:00:00Z');
    let state = null;
    const relay = createRelay({
        settingsOf: async () => s,
        channelsFor: async () => [{ platform: 'twitch', platform_user_id: '900', login: 'maple' }, { platform: 'kick', platform_user_id: 'k1', login: 'maple' }, { platform: 'youtube', platform_user_id: 'UCx', login: 'Maple' }],
        sendChat: async (m) => { sent.push(m); return { ok: true }; },
        postDiscord: async (m) => { posted.push(m); return { ok: true }; },
        mayReadDiscord: o.mayRead || (async () => true),
        profileOf: async () => ({ id: 7, enabled: true, ownerDiscordId: OWNER }),
        profilesForDiscord: async () => [7],
        isEcho: o.isEcho || (() => false), isOwnBot: o.isOwnBot || (() => false), ignoreLogins: ['certifriedbot'],
        loadState: async () => state, saveState: async (pid, st) => { state = st; },
        now: () => t, schedule: o.manual ? (fn) => { timers.push(fn); } : undefined,
    });
    return { relay, sent, posted, timers, set: (v) => { s = v; }, tick: (ms) => { t += ms; }, get state() { return state; } };
}

test('settings: off by default; YouTube sending needs its own confirmation; Discord routes need a channel', () => {
    const d = defaultRelay();
    assert.equal(d.enabled, false);
    assert.ok(Object.values(d.routes).every((v) => v === false));
    assert.equal(d.youtube.send, false);
    assert.equal(ROUTES.length, 12);
    let v = cleanRelay({ enabled: true, routes: { 'twitch>youtube': true } });
    assert.equal(v.ok, false);
    assert.match(v.errors[0], /YouTube quota/);
    v = cleanRelay({ enabled: true, routes: { 'twitch>discord': true } });
    assert.match(v.errors[0], /Discord server and channel/);
    v = cleanRelay({ enabled: true, routes: { 'twitch>kick': true }, maxLength: 99999, holdSeconds: -3, youtube: { dailyCap: 5000 } });
    assert.equal(v.ok, true);
    assert.equal(v.value.maxLength, 450);
    assert.equal(v.value.holdSeconds, 0);
    assert.equal(v.value.youtube.dailyCap, 100);
    // a YouTube route saved without the confirmation never sends
    assert.deepEqual(targetsFor(relayOf({ enabled: true, routes: { 'twitch>youtube': true } }), 'twitch'), []);
    assert.deepEqual(targetsFor(relayOf({ enabled: false, routes: { 'twitch>kick': true } }), 'twitch'), []);
});

test('filters: commands, bots, relayed lines, roles, blocklist, links, length', () => {
    const s = relayOf({ enabled: true, blocklist: ['spoiler'], maxLength: 30 });
    assert.equal(decide(s, line('twitch', '!lurk')).why, 'command');
    assert.equal(decide(s, line('twitch', 'hi', { login: 'nightbot' })).why, 'bot');
    assert.equal(decide(s, line('twitch', 'hi', { login: 'certifriedbot' }), { ignoreLogins: ['CertiFriedBot'] }).why, 'loop');
    assert.equal(decide(s, line('kick', '[Twitch] ann: hello')).why, 'loop');
    assert.equal(decide(s, line('twitch', 'big SPOILER here')).why, 'blocked');
    assert.equal(decide(s, line('twitch', 'see https://x.example/a now')).text, 'see [link] now');
    assert.equal(decide(relayOf({ links: 'skip' }), line('twitch', 'go to example.com')).why, 'link');
    assert.equal(decide(relayOf({ links: 'keep' }), line('twitch', 'go to example.com')).text, 'go to example.com');
    assert.equal(decide(s, line('twitch', 'x'.repeat(80))).text.length, 30);
    const mods = relayOf({ onlyRoles: ['moderator'] });
    assert.equal(decide(mods, line('twitch', 'hey')).why, 'role');
    assert.equal(decide(mods, line('twitch', 'hey', { roles: ['moderator'] })).ok, true);
    assert.equal(decide(mods, line('twitch', 'hey', { roles: ['broadcaster'] })).ok, true);
    assert.equal(decide(relayOf({ skipCommands: false }), line('twitch', '!lurk')).ok, true);
    assert.equal(formatLine(s, 'kick', 'Ann', 'hello', 'twitch'), '[Kick] Ann: hello');
    assert.equal(formatLine(relayOf({ showPlatform: false }), 'kick', 'Ann', 'hello', 'twitch'), 'Ann: hello');
    assert.match(formatLine(s, 'twitch', 'Ann', 'ping @everyone', 'discord'), /@​everyone/);
});

test('a line goes only where a route is on, with the platform in front, through the normal chat send', async () => {
    const r = rig(on(['twitch>kick']));
    assert.equal(await r.relay.onEvent(7, line('twitch', 'hello all')), 1);
    assert.deepEqual(r.sent.map((m) => [m.platform, m.text, m.channelId]), [['kick', '[Twitch] Ann: hello all', 'k1']]);
    assert.equal(await r.relay.onEvent(7, line('kick', 'reply from kick')), 0);   // kick>twitch is off
    assert.equal(await r.relay.onEvent(7, { ...line('twitch', 'test line'), test: true }), 0);
    r.set(relayOf({ ...on(['twitch>kick']), enabled: false }));
    assert.equal(await r.relay.onEvent(7, line('twitch', 'while off')), 0);
    assert.equal(r.sent.length, 1);
});

test('loops: own bot, the bot echo, the same text coming back, and relayed lines never go round again', async () => {
    const r = rig(on(['twitch>kick', 'kick>twitch']), { isOwnBot: (p, id) => id === '77', isEcho: (ev) => ev.message === 'bot said this' });
    await r.relay.onEvent(7, line('twitch', 'hi from twitch'));
    assert.equal(r.sent.length, 1);
    // Kick shows the relayed line; it comes back as a Kick chat line and must not go back to Twitch
    await r.relay.onEvent(7, line('kick', r.sent[0].text, { login: 'certifried_kick' }));
    assert.equal(r.sent.length, 1);
    // without the tag (show platform off), the memory of what was sent still stops it
    r.set(on(['twitch>kick', 'kick>twitch'], { showPlatform: false }));
    await r.relay.onEvent(7, line('twitch', 'second line'));
    assert.equal(r.sent.at(-1).text, 'Ann: second line');
    await r.relay.onEvent(7, line('kick', 'Ann: second line'));
    assert.equal(r.sent.length, 2);
    await r.relay.onEvent(7, line('twitch', 'mine', { id: '77' }));
    await r.relay.onEvent(7, line('twitch', 'bot said this'));
    assert.equal(r.sent.length, 2);
    assert.ok(r.relay.stats(7).dropped.loop >= 3);
});

test('a line removed while it waits (deleted message, ban or timeout) is not passed on', async () => {
    const r = rig(on(['twitch>kick'], { holdSeconds: 2 }), { manual: true });
    const p1 = r.relay.onEvent(7, line('twitch', 'bad words', { id: '1' }, { messageId: 'm1' }));
    const p2 = r.relay.onEvent(7, line('twitch', 'spam', { id: '2' }, { messageId: 'm2' }));
    const p3 = r.relay.onEvent(7, line('twitch', 'fine', { id: '3' }, { messageId: 'm3' }));
    await new Promise((res) => setImmediate(res));
    await r.relay.onEvent(7, { type: 'mod.delete', platform: 'twitch', metadata: { messageId: 'm1' }, user: { id: '1' } });
    await r.relay.onEvent(7, { type: 'mod.timeout', platform: 'twitch', metadata: {}, user: { id: '2' } });
    assert.equal(r.timers.length, 3);
    r.timers.forEach((fn) => fn());
    assert.deepEqual(await Promise.all([p1, p2, p3]), [0, 0, 1]);
    assert.deepEqual(r.sent.map((m) => m.text), ['[Twitch] Ann: fine']);
    assert.equal(r.relay.stats(7).dropped.removed, 2);
});

test('rate limits per target: Twitch/Kick 20 in 30 s, Discord 5 in 5 s; over the limit is dropped and counted', async () => {
    const r = rig(on(['twitch>kick', 'twitch>discord'], { discord: { guildId: GUILD, channelId: CHAN } }));
    for (let i = 0; i < 26; i++) await r.relay.onEvent(7, line('twitch', `line ${i}`));
    assert.equal(r.sent.length, BUCKETS.kick[0]);
    assert.equal(r.posted.length, BUCKETS.discord[0]);
    assert.equal(r.relay.stats(7).dropped.rate, 6 + 21);
    r.tick(30_000);
    await r.relay.onEvent(7, line('twitch', 'after the wait'));
    assert.equal(r.sent.length, 21);
    assert.deepEqual(r.posted[0], { ownerId: OWNER, guildId: GUILD, channelId: CHAN, text: '[Twitch] Ann: line 0' });
});

test('YouTube: off unless confirmed, then a hard daily cap kept across calls', async () => {
    const r = rig(on(['twitch>youtube']));
    await r.relay.onEvent(7, line('twitch', 'not yet'));
    assert.equal(r.sent.length, 0);
    r.set(on(['twitch>youtube'], { youtube: { send: true, dailyCap: 2 } }));
    for (const t of ['one', 'two', 'three']) { await r.relay.onEvent(7, line('twitch', t)); r.tick(20_000); }
    assert.deepEqual(r.sent.map((m) => [m.platform, m.channelId]), [['youtube', 'UCx'], ['youtube', 'UCx']]);
    assert.equal(r.relay.stats(7).dropped.cap, 1);
    assert.equal(await r.relay.youtubeToday(7), 2);
    r.tick(24 * 3600_000);
    await r.relay.onEvent(7, line('twitch', 'next day'));
    assert.equal(r.sent.length, 3);
});

test('Discord as a source: only the chosen channel, never bot authors, filters apply', async () => {
    const r = rig(on(['discord>twitch'], { discord: { guildId: GUILD, channelId: CHAN } }));
    assert.equal(await r.relay.onDiscord({ guildId: GUILD, channelId: CHAN, author: { bot: true, username: 'CertiFried' }, content: 'from the bot' }), 0);
    assert.equal(await r.relay.onDiscord({ guildId: GUILD, channelId: '300000000000000002', author: { username: 'kit' }, content: 'other channel' }), 0);
    assert.equal(await r.relay.onDiscord({ guildId: GUILD, channelId: CHAN, author: { username: 'kit' }, content: '!cmd' }), 0);
    assert.equal(await r.relay.onDiscord({ guildId: GUILD, channelId: CHAN, author: { username: 'kit', globalName: 'Kit' }, content: 'hello stream' }), 1);
    assert.deepEqual(r.sent.map((m) => [m.platform, m.text]), [['twitch', '[Discord] Kit: hello stream']]);
});

test('Discord as a source: nothing is passed on for a streamer who cannot read that channel now', async () => {
    const asked = []; let may = true;
    const r = rig(on(['discord>twitch'], { discord: { guildId: GUILD, channelId: CHAN } }), { mayRead: async (m) => { asked.push(m); return may; } });
    const says = (content) => r.relay.onDiscord({ guildId: GUILD, channelId: CHAN, author: { username: 'kit' }, content });
    assert.equal(await says('for everybody'), 1);
    assert.deepEqual(asked, [{ ownerId: OWNER, guildId: GUILD, channelId: CHAN }]);
    may = false;   // they left, lost Manage Server, or the channel was closed to them
    assert.equal(await says('between ourselves'), 0);
    assert.deepEqual(r.sent.map((m) => m.text), ['[Discord] kit: for everybody']);
    assert.equal(r.relay.stats(7).dropped.access, 1);
    const unasked = createRelay({ settingsOf: async () => on(['discord>twitch'], { discord: { guildId: GUILD, channelId: CHAN } }), profileOf: async () => ({ enabled: true, ownerDiscordId: OWNER }), profilesForDiscord: async () => [7],
        channelsFor: async () => [{ platform: 'twitch', platform_user_id: '900', login: 'maple' }], sendChat: async () => ({ ok: true }) });
    assert.equal(await unasked.onDiscord({ guildId: GUILD, channelId: CHAN, author: { username: 'kit' }, content: 'x' }), 0, 'without the question the answer is no');
});

test('who may have a Discord channel passed on: somebody who manages the server and can read the channel, asked live', async (t) => {
    const pool = (await import('../utils/db.js')).default;
    const real = pool.execute;
    pool.execute = async () => [[]];
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-29T12:00:00Z') });
    const later = () => t.mock.timers.tick(6 * 60_000);
    t.after(() => { pool.execute = real; delete globalThis.botManager; });
    const [STAFF, THEIRS] = ['300000000000000002', '300000000000000003'];
    let rights = [P.ManageGuild]; let there = true; let reads = [CHAN]; let fetches = 0;
    const channel = (id) => ({ id, guildId: GUILD, type: 0, permissionsFor: () => new PermissionsBitField(reads.includes(id) ? [P.ViewChannel] : []) });
    const member = () => ({ id: OWNER, permissions: new PermissionsBitField(rights), roles: { cache: new Map(), highest: { position: 1 } } });
    const guild = { id: GUILD, ownerId: '100000000000000001', members: { me: {}, fetch: async () => { fetches++; if (!there) throw Object.assign(new Error('Unknown Member'), { code: 10007 }); return member(); } },
        channels: { cache: new Map([[CHAN, channel(CHAN)], [STAFF, channel(STAFF)]]), fetch: async (id) => { const c = guild.channels.cache.get(id); if (!c) throw Object.assign(new Error('not of this server'), { code: 'GuildChannelUnowned' }); return c; } } };
    globalThis.botManager = { getClientForGuild: (id) => (id === GUILD ? { guilds: { cache: new Map([[GUILD, guild]]) } } : null) };
    const io = createIo({ store: {}, hub: {} });
    const may = (channelId = CHAN, guildId = GUILD) => io.mayReadDiscord({ ownerId: OWNER, guildId, channelId });

    assert.equal(await may(), true);
    const before = fetches;
    assert.equal(await may(), true);
    assert.equal(fetches, before, 'a busy channel does not ask Discord for every message');
    assert.equal(await may(STAFF), false, 'managing the server does not open a channel that is closed to them');
    assert.equal(await may(THEIRS), false, 'a channel of another server');
    assert.equal(await may(CHAN, '200000000000000002'), false, 'a server CertiFried is not in');
    reads = [];
    later();
    assert.equal(await may(), false, 'the channel was closed to them');
    reads = [CHAN]; rights = [];
    later();
    assert.equal(await may(), false, 'no Manage Server any more');
    rights = [P.Administrator];
    later();
    assert.deepEqual([await may(), await may(STAFF), await may(THEIRS)], [true, true, false], 'an administrator reads every channel of this server, and none of another');
    there = false;
    later();
    assert.equal(await may(), false, 'left the server');
});

test('attachRelay wraps feed.publish: the feed still gets every event, and chat is relayed', async () => {
    const feed = createFeed();
    const got = []; const sent = [];
    feed.subscribe(7, (ev) => got.push(ev.type));
    const profile = { id: 7, enabled: true, ownerDiscordId: OWNER, settings: { relay: on(['kick>twitch']) } };
    const box = { feed, logger: null, pool: { query: async () => [[]] },
        store: { prefix: 'stream_bot_', getProfile: async () => profile, getSettingsKey: async (p, k) => profile.settings[k] ?? null, setSettingsKey: async (p, k, v) => { profile.settings[k] = v; } },
        io: { channelsFor: async () => [{ platform: 'twitch', platform_user_id: '900', login: 'maple' }], sendChat: async (m) => { sent.push(m.text); return { ok: true }; }, postDiscord: async () => ({ ok: false }) } };
    const relay = await attachRelay(box);
    feed.publish(7, line('kick', 'over from kick'));
    await new Promise((res) => setTimeout(res, 20));
    assert.deepEqual(got, ['chat']);
    assert.deepEqual(sent, ['[Kick] Ann: over from kick']);
    assert.equal(relay.stats(7).sent, 1);
});

// ── the page and its API ──
function appFor({ user = { id: OWNER, username: 'juniper', guilds: [{ id: GUILD, name: 'Maple', owner: true }] }, theme = 'dark', mayRead = true } = {}) {
    const asked = [];
    const profile = { id: 7, enabled: true, ownerDiscordId: OWNER, settings: {} };
    const sb = { store: { ensureProfile: async () => profile, getSettingsKey: async (p, k) => profile.settings[k] ?? null, setSettingsKey: async (p, k, v) => { profile.settings[k] = v; },
        listChannels: async () => [{ platform: 'twitch' }, { platform: 'kick' }] }, relay: null, io: { mayReadDiscord: async (m) => { asked.push(m); return m.guildId === GUILD && m.channelId === CHAN && mayRead; } } };
    const a = express();
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; res.locals.uiTheme = theme; next(); });
    a.use('/', createRelayRouter({ getSb: async () => sb }));
    return { a, profile, asked };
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

test('relay routes: a session is needed; the page renders in Dark, Light and Sand with no inline script', async () => {
    const out = appFor({ user: null });
    assert.equal((await req(out.a, 'GET', '/stream/bot/api/relay')).status, 401);
    assert.equal((await req(out.a, 'PUT', '/stream/bot/api/relay', {})).status, 401);
    const p = await req(out.a, 'GET', '/studio/web/relay');
    assert.equal(p.status, 302);
    assert.equal(p.headers.location, `/auth/discord?returnTo=${encodeURIComponent('/studio/web/relay')}`);
    for (const theme of ['dark', 'light', 'sand']) {
        const r = await req(appFor({ theme }).a, 'GET', '/studio/web/relay');
        assert.equal(r.status, 200, r.text.slice(0, 300));
        assert.ok(r.text.includes(`data-theme="${theme}"`));
        assert.ok(r.text.includes('src="/js/studio-web/relay.js"'));
        assert.match(r.text, /uses your YouTube API quota/);
    }
    assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(read('dashboard/views/studio-web-relay.ejs')));
    assert.ok(!/\sstyle=/.test(read('dashboard/views/studio-web-relay.ejs')));
    assert.ok(!/innerHTML/.test(read('dashboard/public/js/studio-web/relay.js')));
});

test('relay routes: off by default; a save is checked; the Discord server must be one the user manages', async () => {
    const { a, profile } = appFor();
    let r = await req(a, 'GET', '/stream/bot/api/relay');
    assert.equal(r.status, 200);
    assert.equal(r.body.settings.enabled, false);
    assert.equal(r.body.platforms.find((p) => p.key === 'youtube').linked, false);
    r = await req(a, 'PUT', '/stream/bot/api/relay', { enabled: true, routes: { 'twitch>youtube': true } });
    assert.equal(r.status, 400);
    r = await req(a, 'PUT', '/stream/bot/api/relay', { enabled: true, routes: { 'twitch>discord': true }, discord: { guildId: '200000000000000009', channelId: CHAN } });
    assert.equal(r.status, 403);
    r = await req(a, 'PUT', '/stream/bot/api/relay', { enabled: true, routes: { 'twitch>discord': true, 'twitch>kick': true }, discord: { guildId: GUILD, channelId: CHAN } });
    assert.equal(r.status, 200, r.text);
    assert.equal(profile.settings.relay.routes['twitch>discord'], true);
    assert.equal(profile.settings.relay.discord.channelId, CHAN);

    // The list of servers from the sign-in says owner, Discord says no: somebody who was demoted since.
    const old = appFor({ mayRead: false });
    const save = (more) => req(old.a, 'PUT', '/stream/bot/api/relay', { enabled: true, routes: { 'discord>twitch': true }, discord: { guildId: GUILD, channelId: CHAN }, ...more });
    r = await save();
    assert.equal(r.status, 403);
    assert.match(r.body.message, /you can read in Discord yourself/);
    assert.equal(old.profile.settings.relay, undefined);
    assert.deepEqual(old.asked, [{ ownerId: OWNER, guildId: GUILD, channelId: CHAN }]);
    assert.equal((await save({ enabled: false })).status, 200, 'switching the relay off always works');
});
