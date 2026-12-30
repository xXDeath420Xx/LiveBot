import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { createExtSetupRouter, withPanelTts, messageOf } from '../dashboard/routes/studio-web-ext-setup.js';
import { createExtBoardRouter } from '../dashboard/routes/studio-web-ext-board.js';
import { createTtsRouter } from '../dashboard/routes/studio-web-tts.js';
import { createExtVerifier } from '../core/stream-bot/tts/ext.js';
import { createExtExample, EXAMPLE_LIMITS } from '../core/stream-bot/ext-panel/example.js';
import { createExtRelease, versionAtLeast, PARTS_SINCE } from '../core/stream-bot/ext-panel/release.js';
import { ttsPlusOf } from '../core/stream-bot/tts/settings.js';
import { currentActor } from '../core/stream-bot/activity/log.js';
import { extBot, extToken, viewers, viewerDb, CHANNEL, UNLINKED, SECRET, ORIGIN } from './fixtures/ext-bot.js';

/*
 * The Twitch extension from version 1.1.0 (SBOT-12): which parts its panel shows, the switches in its config view on Twitch, the
 * messages the streamer checks there, and the example data for Twitch's reviewers. Real routes, real text to speech queue, real
 * tokens signed with a test secret; the bot, the database and Twitch are stand-ins (tests/fixtures/ext-bot.js).
 */
async function site(o = {}) {
    const bot = await extBot(o);
    const clock = { t: Date.now() };
    const names = [];
    const example = createExtExample({ now: () => clock.t, nameOf: async (id) => { names.push(id); return id === '900000060' ? null : 'Hazel'; } });
    const shared = { getSb: async () => bot.sb, verifyExt: createExtVerifier({ secret: SECRET }), example, limits: { ext: 1000, panel: 1000, setup: 1000 } };
    const app = express();
    const released = { version: '1.1.0', parts: true };
    app.use((req, res, next) => { req.isAuthenticated = () => true; req.user = { id: '100000000000000999' }; next(); });
    app.use('/', createExtSetupRouter({ ...shared, now: () => clock.t }));
    app.use('/', createExtBoardRouter({ ...shared, db: viewerDb(viewers()), release: { current: async () => released } }));
    app.use('/', createTtsRouter({ ...shared, db: null, release: { current: async () => released } }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    /** token: the claims of an extension token, or null for none. */
    const ask = (method, path, token = {}, body = undefined, headers = {}) => new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: `/stream/bot/api/${path}`,
            headers: { ...(token ? { Authorization: `Bearer ${typeof token === 'string' ? token : extToken(token)}` } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
            let s = '';
            res.on('data', (c) => { s += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(s); } catch { /* empty */ } resolve({ status: res.statusCode, body: json, headers: res.headers }); });
        });
        req.on('error', reject);
        req.end(data || undefined);
    });
    return Object.assign(bot, { clock, names, example, ask, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) });
}
const STREAMER = { role: 'broadcaster', user_id: CHANNEL };
const REVIEWER = { role: 'broadcaster', channel_id: UNLINKED, user_id: UNLINKED };
const withSite = (o, fn) => async () => { const s = await site(o); try { await fn(s); } finally { await s.close(); } };
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('a channel that never touched the new settings shows neither part; neither does one that is not linked', withSite({}, async ({ ask }) => {
    assert.deepEqual((await ask('GET', 'ext/parts')).body, { ok: true, board: false, tts: false });
    assert.deepEqual((await ask('GET', 'ext/parts', { channel_id: UNLINKED })).body, { ok: true, board: false, tts: false });
}));

test('a stream bot that is switched off on the site counts as not linked', withSite({ enabled: false, settings: { extBoard: { enabled: true }, ttsPlus: { enabled: true, sources: { extension: { on: true } } } } }, async ({ ask, saved }) => {
    assert.deepEqual((await ask('GET', 'ext/parts')).body, { ok: true, board: false, tts: false });
    assert.deepEqual((await ask('GET', 'ext/setup', STREAMER)).body, { ok: true, linked: false });
    assert.equal((await ask('PUT', 'ext/setup', STREAMER, { board: true })).status, 409);
    assert.equal((await ask('GET', 'ext/board/config')).status, 404);
    assert.deepEqual(saved, []);
}));

test('a thousand panels opening at once cost one look at the database, and a change in the config view shows at once', withSite({}, async (s) => {
    for (let i = 0; i < 20; i++) await s.ask('GET', 'ext/parts', { opaque_user_id: `U${i}` });
    assert.equal(s.lookups, 1);
    await s.ask('PUT', 'ext/setup', STREAMER, { board: true });
    assert.deepEqual((await s.ask('GET', 'ext/parts')).body, { ok: true, board: true, tts: false });
    // A change made on the site shows after ten seconds.
    s.profile.settings.extBoard = { enabled: false };
    assert.equal((await s.ask('GET', 'ext/parts')).body.board, true);
    s.clock.t += 10_001;
    assert.equal((await s.ask('GET', 'ext/parts')).body.board, false);
}));

test('a database that does not answer is an error, never "switched off" or "not linked"', withSite({}, async (s) => {
    s.broken = true;
    assert.equal((await s.ask('GET', 'ext/parts')).status, 500);
    assert.equal((await s.ask('GET', 'ext/setup', STREAMER)).status, 500);
    assert.equal((await s.ask('GET', 'ext/board/config')).status, 500);
}));

test('the config view is for the streamer only: no token, a forged one, a viewer and a moderator are refused, whatever they ask for', withSite({}, async ({ ask, saved }) => {
    const forged = jwt.sign({ exp: Math.floor(Date.now() / 1000) + 60, opaque_user_id: 'U1', channel_id: CHANNEL, role: 'broadcaster' }, 'another-secret-another-secret-1234');
    for (const [method, path, body] of [['GET', 'ext/setup'], ['PUT', 'ext/setup', { board: true }], ['POST', 'ext/setup/message', { action: 'skip' }]]) {
        assert.equal((await ask(method, path, null, body)).status, 401, `${method} ${path} without a token`);
        assert.equal((await ask(method, path, forged, body)).status, 401, `${method} ${path} with a forged token`);
        for (const role of ['viewer', 'moderator']) assert.equal((await ask(method, `${path}?role=broadcaster`, { role }, { ...body, role: 'broadcaster', channel_id: CHANNEL })).status, 403, `${method} ${path} as a ${role}`);
    }
    assert.deepEqual(saved, []);
}));

test('only the extension\'s own address may call, with the methods each route has', withSite({}, async ({ ask }) => {
    for (const [path, methods] of [['ext/parts', 'GET, OPTIONS'], ['ext/tts/last', 'GET, OPTIONS'], ['ext/setup', 'GET, PUT, OPTIONS'], ['ext/setup/message', 'POST, OPTIONS']]) {
        const ours = await ask('OPTIONS', path, null, undefined, { Origin: ORIGIN });
        assert.equal(ours.status, 204);
        assert.equal(ours.headers['access-control-allow-origin'], ORIGIN);
        assert.equal(ours.headers['access-control-allow-methods'], methods);
        const other = await ask('OPTIONS', path, null, undefined, { Origin: 'https://somebody.ext-twitch.tv' });
        assert.equal(other.status, 403);
        assert.equal(other.headers['access-control-allow-origin'], undefined);
    }
    assert.equal((await ask('GET', 'ext/parts', {}, undefined, { Origin: 'https://somebody.ext-twitch.tv' })).headers['access-control-allow-origin'], undefined);
}));

test('switching the leaderboard on keeps everything else the streamer chose for it', withSite({ settings: { extBoard: { enabled: false, periods: ['month'], kinds: ['watch'], size: 7, showWarnings: true } } }, async ({ ask, profile }) => {
    const r = await ask('PUT', 'ext/setup', STREAMER, { board: true });
    assert.equal(r.status, 200);
    assert.equal(r.body.board.on, true);
    assert.deepEqual(profile.settings.extBoard, { enabled: true, periods: ['month'], kinds: ['watch'], size: 7, showWarnings: true });
    assert.equal(profile.settings.ttsPlus, undefined, 'text to speech is not touched');
}));

test('text to speech: on starts the panel and nothing else, off again leaves the channel as it was', withSite({}, async ({ ask, profile }) => {
    const before = (await ask('GET', 'ext/setup', STREAMER)).body.tts;
    assert.equal(before.on, false);
    assert.deepEqual(before.alsoStarts, ['!voice in your chat, where viewers save a voice'], 'the config view says it before the switch is used');
    assert.equal((await ask('PUT', 'ext/setup', STREAMER, { tts: true })).body.tts.on, true);
    const on = ttsPlusOf(profile);
    assert.equal(on.enabled, true);
    assert.deepEqual(Object.entries(on.sources).filter(([, s]) => s.on).map(([k]) => k), ['extension']);
    assert.equal((await ask('PUT', 'ext/setup', STREAMER, { tts: false })).body.tts.on, false);
    assert.equal(ttsPlusOf(profile).enabled, false);
}));

test('text to speech that already runs for something else keeps running when the panel is switched off', () => {
    const s = ttsPlusOf({ settings: { ttsPlus: { enabled: true, sources: { chat: { on: true, cost: 5 }, extension: { on: true, cost: 40 } } } } });
    const off = withPanelTts(s, false);
    assert.equal(off.enabled, true);
    assert.equal(off.sources.chat.on, true);
    assert.deepEqual([off.sources.extension.on, off.sources.extension.cost], [false, 40], 'the price stays for the next time');
    // The other sources were chosen but text to speech as a whole was off: said before, not started by surprise.
    const waiting = ttsPlusOf({ settings: { ttsPlus: { enabled: false, sources: { chat: { on: true }, bits: { on: true } } } } });
    assert.equal(withPanelTts(waiting, false).enabled, false);
    assert.equal(withPanelTts(waiting, true).enabled, true);
});

test('what else would start is named; once text to speech runs, nothing is', withSite({ settings: { ttsPlus: { enabled: false, sources: { chat: { on: true }, bits: { on: true } }, viewerVoice: { on: false } } } }, async ({ ask }) => {
    assert.deepEqual((await ask('GET', 'ext/setup', STREAMER)).body.tts.alsoStarts, ['the chat command', 'Bits']);
    assert.deepEqual((await ask('PUT', 'ext/setup', STREAMER, { tts: true })).body.tts.alsoStarts, []);
}));

test('the check before reading keeps the hold the streamer set on the site', withSite({ settings: { ttsPlus: { enabled: true, review: { holdSec: 12, approval: 'none' }, blockWords: ['spoiler'] } } }, async ({ ask, profile }) => {
    assert.equal((await ask('PUT', 'ext/setup', STREAMER, { approval: 'viewers' })).body.tts.approval, 'viewers');
    assert.deepEqual(ttsPlusOf(profile).review, { holdSec: 12, approval: 'viewers' });
    assert.deepEqual(ttsPlusOf(profile).blockWords, ['spoiler']);
}));

test('unknown values change nothing', withSite({}, async ({ ask, saved }) => {
    for (const body of [{ board: 'yes' }, { tts: 1 }, { approval: 'never' }, { example: 'on' }, { board: null }]) assert.equal((await ask('PUT', 'ext/setup', STREAMER, body)).status, 400, JSON.stringify(body));
    assert.deepEqual((await ask('PUT', 'ext/setup', STREAMER, {})).status, 200, 'nothing to change is fine');
    assert.deepEqual(saved, []);
}));

test('a change made on Twitch is in the activity log with where it came from', withSite({}, async ({ ask, sb }) => {
    const actors = [];
    const set = sb.store.setSettingsKey;
    sb.store.setSettingsKey = async (...a) => { actors.push(currentActor()); return set(...a); };
    await ask('PUT', 'ext/setup', STREAMER, { board: true, tts: true });
    assert.deepEqual(actors, [{ kind: 'owner', id: null, name: 'Twitch, extension settings' }, { kind: 'owner', id: null, name: 'Twitch, extension settings' }]);
}));

test('a message from the panel waits, is shown with its sender, and is read or paid back as the streamer decides', withSite({ settings: { ttsPlus: { enabled: true, sources: { extension: { on: true, cost: 40 } }, review: { approval: 'all' } } } }, async ({ ask, calls, purse }) => {
    const viewer = { user_id: '900000002' };
    for (const text of ['first words', 'second words']) assert.equal((await ask('POST', 'ext/tts/send', viewer, { text })).body.status, 'review');
    assert.equal(purse.get('900000002'), 420);
    let messages = (await ask('GET', 'ext/setup', STREAMER)).body.messages;
    assert.deepEqual(messages.review.map((m) => [m.name, m.text, m.source]), [['Juniper', 'first words', 'extension'], ['Juniper', 'second words', 'extension']], 'the name is not repeated in the text');
    assert.equal(calls.some(([what]) => what === 'speak'), false);
    assert.equal((await ask('POST', 'ext/setup/message', STREAMER, { action: 'approve', id: messages.review[0].id })).status, 200);
    await settle();
    assert.deepEqual(calls.filter(([what]) => what === 'speak').map(([, t]) => t), ['Juniper says|first words']);
    assert.equal((await ask('POST', 'ext/setup/message', STREAMER, { action: 'reject', id: messages.review[1].id })).status, 200);
    assert.equal(purse.get('900000002'), 460, 'the second message was paid back');
    messages = (await ask('GET', 'ext/setup', STREAMER)).body.messages;
    assert.deepEqual([messages.review.length, messages.read.map((m) => m.text)], [0, ['first words']]);
    assert.equal((await ask('POST', 'ext/setup/message', STREAMER, { action: 'approve', id: 't99' })).status, 409, 'a message that is gone');
    assert.equal((await ask('POST', 'ext/setup/message', STREAMER, { action: 'approve' })).status, 400, 'approve needs a message');
    assert.equal((await ask('POST', 'ext/setup/message', STREAMER, { action: 'clear', id: 't1' })).status, 400, 'no other action');
    await ask('POST', 'ext/setup/message', STREAMER, { action: 'skip' });
    assert.ok(calls.some(([what, action]) => what === 'ttsctl' && action === 'skip'), 'skip without a message stops the one being read');
}));

test('who skips the check: a moderator by what Twitch says now, not by an old record; VIPs as on the site', async () => {
    const settings = { ttsPlus: { enabled: true, sources: { extension: { on: true, cost: 0 } }, review: { approval: 'viewers' } } };
    const sent = async (roles, role) => {
        const s = await site({ settings, roles });
        try { return (await s.ask('POST', 'ext/tts/send', { user_id: '900000002', role }, { text: 'hello' })).body.status; } finally { await s.close(); }
    };
    assert.equal(await sent([], 'viewer'), 'review');
    assert.equal(await sent(['moderator', 'subscriber'], 'viewer'), 'review', 'was a moderator when they last wrote in chat');
    assert.equal(await sent(['broadcaster'], 'viewer'), 'review');
    assert.equal(await sent([], 'moderator'), 'waiting');
    assert.equal(await sent(['vip'], 'viewer'), 'waiting');
});

test('the panel shows the last message a panel sent, with its sender; messages from elsewhere stay out of it', withSite({ settings: { ttsPlus: { enabled: true, sources: { extension: { on: true, cost: 0 }, bits: { on: true, min: 1 } } } } }, async ({ ask, sb, profile, clock }) => {
    assert.deepEqual((await ask('GET', 'ext/tts/last')).body, { ok: true, last: null, waiting: 0 });
    await ask('POST', 'ext/tts/send', { user_id: '900000002' }, { text: 'hello from the panel' });
    await sb.tts.accept(profile, { source: 'bits', platform: 'twitch', user: { id: '5', login: 'fern', name: 'Fern', roles: [] }, text: 'hello from Bits', amount: 100 });
    await settle();
    assert.deepEqual((await ask('GET', 'ext/tts/last')).body, { ok: true, last: { name: 'Juniper', text: 'hello from the panel' }, waiting: 0 });
    await ask('PUT', 'ext/setup', STREAMER, { tts: false });
    assert.equal((await ask('GET', 'ext/tts/last')).body.last, null, 'switched off: nothing is shown');
    clock.t += 20_000;
    assert.equal((await ask('GET', 'ext/tts/last', { channel_id: UNLINKED })).body.last, null);
}));

test('a sender\'s login is added when the name does not show it', () => {
    assert.equal(messageOf({ id: 't1', user: { name: 'Juniper', login: 'juniper' }, display: 'hi' }).login, null);
    assert.equal(messageOf({ id: 't1', user: { name: '杜松', login: 'juniper' }, display: 'hi' }).login, 'juniper', 'a name in another script');
    assert.deepEqual(messageOf({ id: 't1', user: null, display: 'hi', source: 'automation' }).name, 'Somebody');
});

test('switched-off loyalty points and a missing sound source are said, so nobody waits for nothing', withSite({ tracking: false, soundPages: 0 }, async ({ ask }) => {
    const r = (await ask('GET', 'ext/setup', STREAMER)).body;
    assert.equal(r.points, false);
    assert.equal(r.tts.sound, 0);
    assert.equal(r.channel, 'maplehollow_tv');
}));

// ── example data for Twitch's reviewers ──

test('a channel that is not linked is told so, and nothing can be switched on there', withSite({}, async ({ ask, saved }) => {
    assert.deepEqual((await ask('GET', 'ext/setup', REVIEWER)).body, { ok: true, linked: false });
    const r = await ask('PUT', 'ext/setup', REVIEWER, { board: true });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'not_linked');
    assert.equal((await ask('POST', 'ext/setup/message', REVIEWER, { action: 'skip' })).status, 409);
    assert.deepEqual(saved, []);
}));

test('example data: the same switches, a message from the panel to the check to "read", and every answer says it is an example', withSite({}, async ({ ask, saved, calls, names, clock }) => {
    const channel_id = UNLINKED;
    const viewer = { channel_id, user_id: '900000061' };
    let r = (await ask('PUT', 'ext/setup', REVIEWER, { example: true })).body;
    assert.deepEqual([r.linked, r.example, r.board.on, r.tts.on, r.tts.approval], [false, true, false, false, 'none'], 'it starts like a real channel: everything off');
    assert.deepEqual((await ask('GET', 'ext/parts', { channel_id })).body, { ok: true, example: true, board: false, tts: false });
    assert.deepEqual((await ask('GET', 'ext/board/leaders', viewer)).body, { ok: true, enabled: false });
    r = (await ask('PUT', 'ext/setup', REVIEWER, { board: true, tts: true, approval: 'all' })).body;
    assert.deepEqual([r.board.on, r.tts.on, r.tts.approval], [true, true, 'all']);
    const board = (await ask('GET', 'ext/board/config', { channel_id })).body;
    assert.deepEqual([board.example, board.needsIdentity], [true, true]);
    for (const period of board.periods) assert.ok((await ask('GET', `ext/board/leaders?period=${period}&kind=watch`, viewer)).body.list.length > 0, period);
    const watch = (await ask('GET', 'ext/board/leaders?period=all&kind=watch', viewer)).body.list;
    assert.deepEqual(watch.map((x) => x.value), watch.map((x) => x.value).sort((a, b) => b - a), 'sorted by what is shown');
    assert.equal((await ask('GET', 'ext/board/me', { channel_id })).status, 403, 'the own card needs the identity here too');
    assert.equal((await ask('GET', 'ext/board/me', viewer)).body.card.name, 'Hazel');
    assert.equal((await ask('POST', 'ext/tts/send', { channel_id }, { text: 'hi' })).status, 403, 'a message needs the identity (Twitch rule 7.1)');
    const sent = (await ask('POST', 'ext/tts/send', viewer, { text: 'hello', voice: 'alan' })).body;
    assert.deepEqual([sent.status, sent.cost, sent.balance, sent.example], ['review', 300, 700, true], 'a featured voice costs more');
    r = (await ask('GET', 'ext/setup', REVIEWER)).body;
    assert.deepEqual(r.messages.review.map((m) => [m.name, m.text]), [['Hazel', 'hello']]);
    assert.equal('viewer' in r.messages.review[0], false, 'no account id goes out');
    assert.equal((await ask('GET', 'ext/tts/last', viewer)).body.last, null, 'nothing is shown before the check');
    await ask('POST', 'ext/setup/message', REVIEWER, { action: 'approve', id: r.messages.review[0].id });
    assert.deepEqual((await ask('GET', 'ext/tts/last', viewer)).body.last, { name: 'Hazel', text: 'hello' });
    await ask('POST', 'ext/tts/send', viewer, { text: 'not this one' });
    const again = (await ask('GET', 'ext/setup', REVIEWER)).body.messages;
    await ask('POST', 'ext/setup/message', REVIEWER, { action: 'reject', id: again.review[0].id });
    assert.equal((await ask('GET', 'ext/tts/config', viewer)).body.balance, 700, 'turned down: the points are back');
    clock.t += EXAMPLE_LIMITS.readMs + 1;
    assert.deepEqual((await ask('GET', 'ext/setup', REVIEWER)).body.messages.read.map((m) => m.text), ['hello']);
    assert.deepEqual(names, ['900000061'], 'Twitch is asked for the name once');
    assert.deepEqual([saved, calls], [[], []], 'nothing is saved, nobody hears anything, no points move');
    assert.deepEqual((await ask('PUT', 'ext/setup', REVIEWER, { example: false })).body, { ok: true, linked: false });
    assert.deepEqual((await ask('GET', 'ext/parts', { channel_id })).body, { ok: true, board: false, tts: false });
}));

test('a linked channel never gets example data', withSite({}, async ({ ask, example }) => {
    const r = (await ask('PUT', 'ext/setup', STREAMER, { example: true })).body;
    assert.deepEqual([r.linked, r.example], [true, undefined]);
    assert.equal(example.get(CHANNEL), null);
}));

test('example data stays small: twenty messages a channel, fifty channels, gone after twelve quiet hours', async () => {
    const clock = { t: 1_000_000 };
    const example = createExtExample({ now: () => clock.t, nameOf: async () => null });
    const room = example.start('1');
    Object.assign(room.on, { tts: true, approval: 'all' });
    for (let i = 0; i < EXAMPLE_LIMITS.messages; i++) assert.equal((await room.send({ userId: String(1000 + i), role: 'viewer' }, { text: 'x'.repeat(900) })).ok, true);
    assert.equal((await room.send({ userId: '5', role: 'viewer' }, { text: 'one more' })).error, 'full');
    assert.equal(room.view().review[0].display.length, 300);
    assert.equal(room.view().review[0].user.name, 'Viewer 1000', 'a name Twitch does not give is still told apart');
    for (let i = 2; i <= EXAMPLE_LIMITS.rooms; i++) example.start(String(i));
    assert.equal(example.get('1'), room, 'still there, and used just now');
    example.start('new');
    assert.equal(example.get('2'), null, 'the one used longest ago made room');
    clock.t += EXAMPLE_LIMITS.idleMs + 1;
    assert.equal(example.get('1'), null);
});

test('example data: points run out as on a real channel, and an empty message is refused', async () => {
    const room = createExtExample({ nameOf: async () => 'Hazel' }).start('1');
    const t = { userId: '7', role: 'viewer' };
    assert.equal((await room.send(t, { text: 'hi' })).error, 'off');
    room.on.tts = true;
    assert.equal((await room.send(t, { text: ' \u0007 ' })).error, 'invalid');
    room.on.approval = 'all';
    await room.send(t, { text: 'you bastard, see https://x.example/y' });
    assert.equal(room.view().review[0].display, 'you bleep see a link', 'the word filter of a real channel, as the review text says');
    room.act('reject', room.view().review[0].id);
    for (let i = 0; i < 10; i++) assert.equal((await room.send(t, { text: 'hi' })).ok, true);
    const last = await room.send(t, { text: 'hi' });
    assert.deepEqual([last.error, last.message], ['points', 'That message costs 100 points and you have 0.']);
});

// ── which version is out ──

test('versions compare by number, not by letter', () => {
    assert.equal(PARTS_SINCE, '1.1.0');
    assert.deepEqual(['1.0.0', '1.0.9', '1.1.0', '1.1', '1.10.0', '2.0.0'].map((v) => versionAtLeast(v, PARTS_SINCE)), [false, false, true, true, true, true]);
    assert.equal(versionAtLeast('1.9.0', '1.10.0'), false);
});

test('Twitch is asked for the released version once in half an hour; a failure keeps what is known', async () => {
    const clock = { t: 0 };
    const answers = [{ data: [{ version: '1.0.0', state: 'Released' }] }];
    const asked = [];
    const release = createExtRelease({ now: () => clock.t, token: async () => 'app', extensionId: 'abc', clientId: 'client', fetchImpl: async (url, o) => { asked.push([url, o.headers.Authorization]); const a = answers.shift(); if (!a) throw new Error('down'); return { ok: true, json: async () => a }; } });
    assert.deepEqual(await Promise.all([release.current(), release.current()]), [{ version: '1.0.0', parts: false }, { version: '1.0.0', parts: false }]);
    assert.deepEqual(asked, [['https://api.twitch.tv/helix/extensions/released?extension_id=abc', 'Bearer app']]);
    clock.t += 29 * 60_000;
    await release.current();
    assert.equal(asked.length, 1);
    clock.t += 2 * 60_000;
    answers.push({ data: [{ version: '1.1.0' }] });
    assert.deepEqual(await release.current(), { version: '1.0.0', parts: false }, 'the page does not wait for Twitch');
    await settle();
    assert.deepEqual(await release.current(), { version: '1.1.0', parts: true });
    clock.t += 31 * 60_000;
    await release.current();
    await settle();
    assert.deepEqual(await release.current(), { version: '1.1.0', parts: true }, 'Twitch did not answer');
    const never = createExtRelease({ now: () => clock.t, token: async () => { throw new Error('no app token'); }, fetchImpl: async () => { throw new Error('not reached'); } });
    assert.equal(await never.current(), null);
});

test('both pages on the site get the released version', withSite({}, async ({ ask }) => {
    assert.deepEqual((await ask('GET', 'ext-board', null)).body.release, { version: '1.1.0', parts: true });
    assert.deepEqual((await ask('GET', 'tts', null)).body.extension, { release: { version: '1.1.0', parts: true } });
}));
