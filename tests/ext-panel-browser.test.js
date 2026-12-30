import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { esbuild } from '../frontend/greenhouse/build.mjs';
import { parseHTML } from 'linkedom';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { extPageUrl } from '../core/stream-bot/ext-panel/release.js';
import { ttsPlusOf, TTS2_LIMITS, WHO_LABEL, APPROVAL_LABEL } from '../core/stream-bot/tts/settings.js';

/*
 * The Twitch extension from version 1.1.0 in a small DOM (SBOT-12): the parts next to the game (frontend/greenhouse/src/extras.js,
 * board-panel.js, tts-panel.js) and the config view (config-view.js), bundled from their sources, with a stand-in for Twitch's helper
 * and plain answers for our server. The same in a real browser, in the zip and with Twitch's own helper: scripts/twitch-host/check.mjs.
 */
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../frontend/greenhouse/src');
const bundle = async (contents) => (await esbuild.build({ stdin: { contents, resolveDir: SRC }, bundle: true, write: false, format: 'iife', define: { __GH_TARGET__: '"panel"' }, logLevel: 'silent' })).outputFiles[0].text;
// The game itself is not started here: only its one call to Twitch.
const PANEL = await bundle("import './extras.js'; import { connectTwitch } from './lib/twitch.js'; connectTwitch({ authorized() {}, context() {}, visible() {} });");
const CONFIG = await bundle("import './config-view.js';");

/** answers: { 'GET parts': answer | (body, query) => answer }; code in an answer is its HTTP status, 'down' a failed connection. */
async function open(code, { html, state = 'released', answers = {}, claims = {} }) {
    const { window, document } = parseHTML(html);
    const options = (s) => [...s.querySelectorAll('option')];
    const define = (proto, name, get, set) => Object.defineProperty(proto, name, { get, set, configurable: true });
    // What browsers have and linkedom does not.
    define(window.HTMLSelectElement.prototype, 'selectedIndex', function () { return Math.max(0, options(this).findIndex((o) => o.hasAttribute('selected'))); }, function (i) { options(this).forEach((o, n) => (n === i ? o.setAttribute('selected', '') : o.removeAttribute('selected'))); });
    define(window.HTMLSelectElement.prototype, 'value', function () { return options(this)[this.selectedIndex]?.value ?? ''; }, function (v) { this.selectedIndex = options(this).findIndex((o) => o.value === v); });
    define(window.HTMLInputElement.prototype, 'checked', function () { return this.hasAttribute('checked'); }, function (v) { this.toggleAttribute('checked', !!v); });
    window.HTMLElement.prototype.focus = function () { document.focused = this; };
    const asked = [];
    const timers = [];
    let auth = null;
    const twitch = { shares: 0 };
    window.Twitch = { ext: { onAuthorized: (cb) => { auth = cb; }, onContext: (cb) => { twitch.context = cb; }, onVisibilityChanged() {}, onError() {}, actions: { requestIdShare() { twitch.shares++; } } } };
    const fetchStub = async (url, { method, body, headers }) => {
        const u = new URL(url);
        const key = `${method} ${u.pathname.replace('/stream/bot/api/ext/', '')}`;
        const sent = body ? JSON.parse(body) : undefined;
        asked.push({ key, body: sent, query: u.search, origin: u.origin, token: headers.Authorization });
        const a = typeof answers[key] === 'function' ? answers[key](sent, u.searchParams) : answers[key];
        if (a === 'down') throw new TypeError('Failed to fetch');
        const { code: status = a ? 200 : 404, ...out } = a || {};
        return { ok: status < 400, status, json: async () => structuredClone({ ok: status < 400, ...out }) };
    };
    const context = vm.createContext({ window, document, Node: window.Node, fetch: fetchStub, URLSearchParams, AbortController, atob, navigator: {}, console,
        location: { hostname: 'abc.ext-twitch.tv', origin: 'https://abc.ext-twitch.tv', search: `?state=${state}` }, setTimeout: () => 0, clearTimeout() {}, setInterval: (fn) => timers.push(fn), clearInterval(n) { if (n) timers[n - 1] = null; } });
    vm.runInContext(code, context);
    const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
    const fire = (el, type) => { el.dispatchEvent(new window.Event(type, { bubbles: true })); return settle(); };
    const p = {
        document, asked, answers, twitch, settle,
        /** Is there one? Tests compare this and never an element: a failed assertion would print the whole page. */
        has: (css) => !!document.querySelector(css),
        signIn: async (c = claims) => { auth({ token: `x.${btoa(JSON.stringify({ role: 'viewer', channel_id: '1', ...c }))}.y` }); await settle(); },
        /** Everything on the page a viewer can see. */
        seen: () => { const walk = (n) => (n.nodeType === 3 ? n.textContent : n.hidden ? '' : [...n.childNodes].map(walk).join(' ')); return walk(document.body).replace(/\s+/g, ' ').trim(); },
        button: (label) => [...document.querySelectorAll('button')].find((b) => b.textContent === label && !b.closest('[hidden]')) || null,
        press: (label) => { const b = p.button(label); assert.ok(b, `there is a "${label}" to press`); return fire(b, 'click'); },
        change: (el, v) => { if (typeof v === 'boolean') el.checked = v; else el.value = v; return fire(el, 'change'); },
        tick: async () => { for (const fn of timers.filter(Boolean)) fn(); await settle(); },
    };
    if (claims) await p.signIn();
    return p;
}

const PANEL_HTML = fs.readFileSync(path.join(SRC, 'panel.html'), 'utf8').replace(/<script\b[^>]*><\/script>/g, '');
const CONFIG_HTML = fs.readFileSync(path.join(SRC, 'config.html'), 'utf8').replace(/<script\b[^>]*><\/script>/g, '');
const panel = (answers, o = {}) => open(PANEL, { html: PANEL_HTML, answers, ...o });
const config = (answers, o = {}) => open(CONFIG, { html: CONFIG_HTML, answers, claims: { role: 'broadcaster' }, ...o });

const BOARD = { enabled: true, periods: ['stream', 'week', 'all'], kinds: ['points', 'watch'], needsIdentity: true, currency: 'acorns', labels: { periods: { stream: 'This stream', week: 'This week', all: 'All time' }, kinds: { points: 'Points', watch: 'Watch time' } } };
const TTS = { enabled: true, needsIdentity: false, known: true, balance: 500, currency: 'acorns', cost: 40, premiumCost: 90, caps: { chars: 200 }, review: true, voices: [{ tag: 'joe', label: 'Joe', isDefault: false }, { tag: 'amy', label: 'Amy', premium: true, isDefault: true }] };
const list = (...names) => ({ kind: 'points', list: names.map((name, i) => ({ place: i + 1, name, value: 1000 - i })) });

// ── the panel ──

test('with both parts off nothing is added to the page, also after Twitch renews the token, and nothing else is asked', async () => {
    const p = await panel({ 'GET parts': { board: false, tts: false } });
    const before = p.document.body.outerHTML;
    await p.signIn();
    assert.equal(p.document.body.outerHTML, before);
    assert.deepEqual([...p.document.body.children].map((e) => e.id), ['gh-app']);
    assert.equal(p.document.body.className || '', '');
    assert.deepEqual([...new Set(p.asked.map((a) => a.key))], ['GET parts']);
    assert.equal(p.asked[0].origin, 'https://certifriedmultitool.com');
    assert.match(p.asked[0].token, /^Bearer x\./);
});

test('a channel without CertiFried, a signed-out viewer and a server with a problem: the game alone', async () => {
    for (const answer of [{ code: 404 }, { code: 401, error: 'signed_out' }, { code: 500 }, 'down']) {
        const p = await panel({ 'GET parts': answer });
        assert.equal(p.has('.parts-row'), false, JSON.stringify(answer));
        assert.equal(p.document.getElementById('gh-app').hidden, false);
    }
});

test('a part that is on gets its button above the game; only one of them shows at a time, and the game comes back', async () => {
    const p = await panel({ 'GET parts': { board: true, tts: false }, 'GET board/config': BOARD, 'GET board/leaders': list('Rowan') });
    const game = p.document.getElementById('gh-app');
    const labels = () => [...p.document.querySelectorAll('.parts-tab')].map((b) => `${b.textContent}${b.getAttribute('aria-current') ? '*' : ''}`);
    assert.deepEqual(labels(), ['Game*', 'Leaderboard']);
    assert.equal(p.document.body.firstElementChild.className, 'parts-row');
    assert.equal(p.document.querySelector('.parts-page').hidden, true);
    assert.equal(p.asked.some((a) => a.key.startsWith('GET board')), false, 'nothing is loaded before it is opened');
    await p.press('Leaderboard');
    assert.deepEqual([labels(), game.hidden, p.document.querySelector('.parts-page').hidden], [['Game', 'Leaderboard*'], true, false]);
    await p.press('Game');
    assert.deepEqual([labels(), game.hidden, p.document.querySelector('.parts-page').hidden], [['Game*', 'Leaderboard'], false, true]);
});

test('the streamer switches a part off while a viewer has it open: back to the game, without a row', async () => {
    const p = await panel({ 'GET parts': { board: true, tts: false }, 'GET board/config': BOARD, 'GET board/leaders': list('Rowan') });
    await p.press('Leaderboard');
    p.answers['GET parts'] = 'down';
    await p.signIn();
    assert.ok(p.has('.parts-row'), 'a connection that fails once changes nothing');
    p.answers['GET parts'] = { board: false, tts: false };
    await p.signIn();
    assert.deepEqual([...p.document.body.children].map((e) => e.id), ['gh-app']);
    assert.equal(p.document.getElementById('gh-app').hidden, false);
    assert.equal(p.document.body.classList.contains('has-parts'), false);
});

test('example data is for the review only: a released panel shows nothing of it, a reviewed one says what it is', async () => {
    const answers = { 'GET parts': { example: true, board: true, tts: true }, 'GET board/config': { ...BOARD, example: true }, 'GET board/leaders': list('Juniper') };
    assert.equal((await panel(answers)).has('.parts-row'), false);
    for (const state of ['testing', 'hosted_test', 'ready_for_review', 'in_review']) {
        const p = await panel(answers, { state });
        await p.press('Leaderboard');
        assert.match(p.seen(), /Example data for the review of this version\. The names are made up\./, state);
    }
    assert.equal((await panel(answers, { state: 'approved' })).has('.parts-row'), false);
});

test('leaderboard: between streams it opens on the first period with somebody in it; a period the viewer picks stays', async () => {
    const p = await panel({ 'GET parts': { board: true }, 'GET board/config': BOARD, 'GET board/leaders': (body, q) => (q.get('period') === 'week' ? list('Rowan', 'Alder') : list()) });
    await p.press('Leaderboard');
    const [period] = p.document.querySelectorAll('select');
    assert.equal(period.value, 'week');
    assert.match(p.seen(), /1\. Rowan 1,000 acorns 2\. Alder 999 acorns/);
    await p.change(period, 'stream');
    assert.equal(period.value, 'stream');
    assert.match(p.seen(), /Nobody to list yet\./);
    const empty = await panel({ 'GET parts': { board: true }, 'GET board/config': BOARD, 'GET board/leaders': list() });
    await empty.press('Leaderboard');
    assert.match(empty.seen(), /Nobody to list yet\./, 'nobody anywhere: it stops at the last period');
});

test('my card needs the identity; names are text, never markup', async () => {
    const p = await panel({ 'GET parts': { board: true }, 'GET board/config': BOARD, 'GET board/leaders': list('<b>Rowan</b>'), 'GET board/me': { known: true, currency: 'acorns', card: { name: 'Fern', points: 50, place: 4, watchMinutes: 125, rank: 'Regular' } } });
    await p.press('Leaderboard');
    assert.equal(p.document.querySelector('.brd-name').textContent, '<b>Rowan</b>');
    assert.equal(p.has('.brd-name b'), false);
    await p.press('My card');
    assert.match(p.seen(), /Share your Twitch identity to see your own card\./);
    assert.equal(p.asked.some((a) => a.key === 'GET board/me'), false);
    await p.press('Share your Twitch identity');
    assert.equal(p.twitch.shares, 1);
    p.answers['GET board/config'] = { ...BOARD, needsIdentity: false };
    await p.signIn({ user_id: '7' });
    assert.match(p.seen(), /Fern Acorns 50 \(#4\) Watch time 2h 5m Rank Regular/);
});

test('text to speech: without the identity there is only the button that shares it', async () => {
    const p = await panel({ 'GET parts': { tts: true }, 'GET tts/config': { ...TTS, needsIdentity: true, known: false, balance: null }, 'GET tts/last': { last: null } });
    await p.press('Text to speech');
    assert.equal(!!p.button('Read it on stream'), false);
    assert.equal(!!p.button('Share your Twitch identity'), true);
    assert.match(p.seen(), /your name is shown with your message/);
});

test('text to speech: the price follows the voice, a message that waits for a check says so, a refused one is not lost', async () => {
    const p = await panel({ 'GET parts': { tts: true }, 'GET tts/config': TTS, 'GET tts/last': { last: { name: 'Fern', text: 'earlier words' } }, 'POST tts/send': { status: 'review', cost: 90, balance: 410 } });
    await p.press('Text to speech');
    const voice = p.document.getElementById('tts-voice');
    const text = p.document.getElementById('tts-text');
    assert.equal(voice.value, 'amy', 'the streamer\'s default voice');
    assert.match(p.seen(), /Costs 90 acorns \(featured voice\)\. You have 500\. It may be checked before it is read\./);
    assert.match(p.seen(), /Read on stream Fern earlier words/);
    await p.change(voice, 'joe');
    assert.match(p.seen(), /Costs 40 acorns\. You have 500\./);
    assert.equal(text.getAttribute('maxlength'), '200');
    await p.press('Read it on stream');
    assert.match(p.seen(), /Type a message first\./);
    assert.equal(p.asked.some((a) => a.key === 'POST tts/send'), false);
    text.value = '  hello  ';
    await p.press('Read it on stream');
    assert.deepEqual(p.asked.find((a) => a.key === 'POST tts/send').body, { text: 'hello', voice: 'joe' });
    assert.match(p.seen(), /Sent\. The streamer or a moderator checks it before it is read\./);
    assert.match(p.seen(), /You have 410\./);
    assert.equal(text.value, '');
    p.answers['POST tts/send'] = { status: 'waiting', balance: 370 };
    text.value = 'again';
    await p.press('Read it on stream');
    assert.match(p.seen(), /Sent\. It will be read in a moment\./);
    p.answers['POST tts/send'] = { code: 409, message: 'The queue is full. Try again in a minute.' };
    text.value = 'keep me';
    await p.press('Read it on stream');
    assert.match(p.seen(), /The queue is full\./);
    assert.equal(text.value, 'keep me');
    await p.tick();
    const looks = p.asked.filter((a) => a.key === 'GET tts/last').length;
    await p.press('Game');
    await p.tick();
    assert.equal(p.asked.filter((a) => a.key === 'GET tts/last').length, looks, 'it stops looking once the viewer is back in the game');
});

// ── the config view ──

const setup = (o = {}) => ({ linked: true, points: true, board: { on: false }, messages: { review: [], waiting: [], read: [] }, ...o, tts: { on: false, ready: true, approval: 'none', alsoStarts: [], sound: 1, ...o.tts } });

test('config view: a switch saves at once and says so; a save that fails puts it back and says why', async () => {
    let now = setup({ tts: { alsoStarts: ['the chat command'] } });
    const p = await config({ 'GET setup': () => now, 'PUT setup': (body) => { now = setup({ board: { on: body.board ?? now.board.on }, tts: { on: body.tts ?? now.tts.on } }); return now; } });
    const board = p.document.getElementById('board');
    const tts = p.document.getElementById('tts');
    assert.deepEqual([board.checked, tts.checked], [false, false]);
    assert.match(p.seen(), /The game has nothing to set up\./);
    assert.match(p.seen(), /This also starts: the chat command\./);
    assert.doesNotMatch(p.seen(), /Messages|Check messages first|Sound|switched off/, 'only what matters while it is off');
    await p.change(board, true);
    assert.deepEqual(p.asked.at(-1).body, { board: true });
    assert.match(p.seen(), /Next to the game Saved\./);
    await p.change(tts, true);
    assert.match(p.seen(), /Check messages first .* Sound Your CertiFried sound source is open in OBS\. Messages are read there\. .*Messages No messages right now\./);
    p.answers['PUT setup'] = { code: 500, message: 'Something went wrong. Try again.' };
    await p.change(board, false);
    assert.equal(board.checked, true, 'it shows what is saved');
    assert.match(p.seen(), /Something went wrong\. Try again\./);
});

test('config view: what keeps a message from being heard is said', async () => {
    const p = await config({ 'GET setup': setup({ points: false, tts: { on: true, sound: 0 } }) });
    assert.match(p.seen(), /Loyalty points are switched off on your channel/);
    assert.match(p.seen(), /Your CertiFried sound source is not open in OBS\. Until it is, messages are not read and the points go back\. Set it up/);
    const starting = await config({ 'GET setup': setup({ tts: { ready: false } }) });
    assert.equal(starting.document.getElementById('tts').disabled, true);
    assert.match(starting.seen(), /Text to speech is starting\./);
});

test('config view: messages show their sender, are text, and each button acts on its own message', async () => {
    const m = (id, name, text, login = null) => ({ id, name, login, text, source: 'extension' });
    let messages = { review: [m('t1', 'Fern', '<img src=x>'), m('t2', '杜松', 'hello', 'juniper')], waiting: [m('t3', 'Alder', 'soon')], read: [] };
    const answer = () => setup({ tts: { on: true, approval: 'all' }, messages });
    const p = await config({ 'GET setup': answer, 'POST setup/message': () => { messages = { review: messages.review.slice(1), waiting: [], read: [m('t1', 'Fern', '<img src=x>')] }; return answer(); } });
    assert.match(p.seen(), /Waiting for your check Fern <img src=x> from the panel Read it Turn it down 杜松 hello juniper, from the panel/);
    assert.equal(p.has('img'), false);
    assert.match(p.seen(), /Read next Alder soon from the panel Remove/);
    const first = p.button('Read it');
    await p.tick();
    assert.ok(p.button('Read it') === first, 'a look that finds nothing new leaves the buttons alone');
    await p.press('Read it');
    assert.deepEqual(p.asked.filter((a) => a.key === 'POST setup/message').at(-1).body, { action: 'approve', id: 't1' });
    assert.match(p.seen(), /It will be read\./);
    await p.press('Turn it down');
    assert.deepEqual(p.asked.filter((a) => a.key === 'POST setup/message').at(-1).body, { action: 'reject', id: 't2' });
    await p.press('Stop the message being read');
    assert.deepEqual(p.asked.filter((a) => a.key === 'POST setup/message').at(-1).body, { action: 'skip' });
});

test('config view: a channel that is not linked gets the steps; example data is offered only while a version is reviewed', async () => {
    const p = await config({ 'GET setup': { linked: false } });
    assert.match(p.seen(), /this channel is not linked with it yet.*On the Connections page, link this Twitch channel\./);
    assert.doesNotMatch(p.seen(), /reviewers|example/i);
    const link = [...p.document.querySelectorAll('a')].find((a) => a.textContent === 'Open CertiFried');
    assert.deepEqual([link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('rel')], ['https://certifriedmultitool.com/stream/bot/connections', '_blank', 'noopener']);
    p.answers['GET setup'] = setup();
    await p.press('Check again');
    assert.match(p.seen(), /Next to the game/);

    const example = { ...setup({ tts: { sound: null } }), linked: false, example: true };
    const r = await config({ 'GET setup': { linked: false }, 'PUT setup': (body) => (body.example === false ? { linked: false } : example) }, { state: 'in_review' });
    await r.press('Use example data');
    assert.deepEqual(r.asked.at(-1).body, { example: true });
    assert.match(r.seen(), /This channel uses example data: the names are made up/);
    assert.match(r.seen(), /Next to the game/);
    await r.press('Stop using example data');
    assert.deepEqual(r.asked.at(-1).body, { example: false });
    const linked = await config({ 'GET setup': setup() }, { state: 'in_review' });
    assert.doesNotMatch(linked.seen(), /reviewers/i, 'a linked channel has its own data');
});

test('config view follows Twitch\'s light and dark theme', async () => {
    const p = await config({ 'GET setup': setup() });
    p.twitch.context({ theme: 'light' });
    assert.equal(p.document.documentElement.getAttribute('data-theme'), 'light');
    p.twitch.context({ theme: 'dark' });
    assert.equal(p.document.documentElement.getAttribute('data-theme'), null);
});

// ── our own two pages: what works now, and what comes with 1.1.0 ──

/** A Studio Web page with its real view and scripts; api: the answers of our server. */
async function studioPage(view, script, locals, api) {
    const root = path.resolve(SRC, '../../..');
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
    const html = engine.renderFile(path.join(views, `${view}.ejs`), { user: { id: '1', username: 'juniper' }, uiTheme: 'dark', uiStyle: 'cards', uiDensity: 'comfortable', csrfToken: 't', settings: {}, _locals: {}, extUrl: extPageUrl(), ...locals });
    const { window, document } = parseHTML(html.replace(/<script\b[^>]*\bsrc=[^>]*><\/script>/g, ''));
    for (const c of document.querySelectorAll('canvas')) c.getContext = () => new Proxy({}, { get: () => () => ({ width: 0 }), set: () => true });   // nothing is drawn here
    const fetchStub = async (url) => { const a = api[String(url).split('?')[0]]; return { ok: !!a, status: a ? 200 : 404, json: async () => structuredClone(a || { ok: false }) }; };
    const context = vm.createContext({ window, document, fetch: fetchStub, navigator: {}, URLSearchParams, Intl, console, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, getComputedStyle: () => ({ getPropertyValue: () => '#000' }), location: { search: '', pathname: '/', origin: 'https://site.example' } });
    for (const s of ['common.js', script]) {
        vm.runInContext(fs.readFileSync(path.join(root, 'dashboard/public/js/studio-web', s), 'utf8'), context, { filename: s });
        if (window.SW) context.SW = window.SW;
    }
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    return { text: (id) => document.getElementById(id).textContent.replace(/\s+/g, ' ').trim(), links: [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')) };
}

test('the leaderboard page says what works now, and changes by itself once Twitch has 1.1.0 out', async () => {
    const answer = (release) => ({ '/stream/bot/api/ext-board': { ok: true, settings: { enabled: false, periods: ['all'], kinds: ['points'], size: 10 }, twitchLinked: true, preview: [], release } });
    const page = (release) => studioPage('studio-web-ext-board', 'ext-board.js', { periods: [['all', 'All time']], kinds: [['points', 'Points']] }, answer(release));
    for (const release of [null, { version: '1.0.0', parts: false }]) {
        const p = await page(release);
        assert.match(p.text('xb-when'), /What works now: the panel with the game\. The leaderboard comes with version 1\.1\.0/);
        assert.ok(p.links.includes(extPageUrl()));
    }
    assert.match((await page({ version: '1.1.0', parts: true })).text('xb-when'), /^What you switch on here shows the next time somebody opens the panel\./);
});

test('the text to speech page does the same for its panel', async () => {
    const answer = (release) => ({ '/stream/bot/api/tts': { ok: true, tablesReady: true, settings: ttsPlusOf(null), voices: [], sounds: [], defaultVoice: '', queue: { review: [], held: [], waiting: [], playing: [], recent: [] }, volume: 70, mask: true, mediaPage: { open: 0, settingsHref: '/x' }, conflicts: [], permissions: { channels: [] }, extension: { release } } });
    const page = (release) => studioPage('studio-web-tts', 'tts.js', { limits: TTS2_LIMITS, who: WHO_LABEL, approval: APPROVAL_LABEL }, answer(release));
    assert.match((await page({ version: '1.0.0', parts: false })).text('tts-ext-when'), /This comes with version 1\.1\.0 of the extension.*until then nothing reaches this source\./);
    assert.match((await page({ version: '1.1.0', parts: true })).text('tts-ext-when'), /^You can also switch it on, and check messages, in the extension's settings on Twitch\.$/);
});
