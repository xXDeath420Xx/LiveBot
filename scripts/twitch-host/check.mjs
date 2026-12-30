#!/usr/bin/env node
/*
 * The Twitch extension package the way Twitch shows it, before a version is uploaded (docs/twitch-review/). On this machine only:
 *   - the zip is unpacked and served from the extension's own origin, https://<client id>.ext-twitch.tv, with Twitch's content security
 *     policy, in the sandboxed iframe of a supervisor page inside a channel page (the panel) or the Creator Dashboard (the config view)
 *   - Twitch's real helper script talks to a stand-in for Twitch's side (sign-in, theme, sharing the identity)
 *   - our side is the real routes (dashboard/routes/studio-web-ext-*.js, studio-web-tts.js) with a stand-in stream bot and game
 *
 *   node scripts/twitch-host/check.mjs [--zip=<file>] [--shots=<folder>] [--helper=<file>]
 *       --zip      the package to check; without it a fresh one is built
 *       --shots    save a picture of every step
 *       --helper   a copy of Twitch's helper script; without it the script is fetched from its public address once
 *   node scripts/twitch-host/check.mjs --listing=<folder>     no check: the two pictures of 1.1.0 for the extension's page on Twitch
 *
 * Chrome is told that every address is one server on 127.0.0.1, so nothing goes to Twitch or to the live site. Needs openssl and unzip.
 * Prints one line per step and ends with 1 when something is wrong.
 */
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';
import { WebSocketServer } from 'ws';
import puppeteer from 'puppeteer';
import { buildPanel, checkPanel, HELPER_URL, PANEL_FILES } from '../../frontend/greenhouse/build.mjs';
import { createExtVerifier, extClientId } from '../../core/stream-bot/tts/ext.js';
import { createExtExample } from '../../core/stream-bot/ext-panel/example.js';
import { createExtBoardRouter } from '../../dashboard/routes/studio-web-ext-board.js';
import { createExtSetupRouter } from '../../dashboard/routes/studio-web-ext-setup.js';
import { createTtsRouter } from '../../dashboard/routes/studio-web-tts.js';
import { extBot, extToken, viewers, viewerDb, CHANNEL, UNLINKED, SECRET } from '../../tests/fixtures/ext-bot.js';
import { gameAnswer } from './game.mjs';
import { screenshotHtml, render } from '../../docs/twitch-review/frame.mjs';

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) || null;
const EXT_HOST = `${extClientId()}.ext-twitch.tv`;
const SITE = 'certifriedmultitool.com';
// What Twitch sends with an extension's files (dev.twitch.tv/docs/extensions/technical-background/security-model), with the console's
// "Allowlist for URL Fetching Domains" of this extension.
const CSP = ["default-src 'self'", "block-all-mixed-content", `connect-src 'self' https://api.twitch.tv wss://pubsub-edge.twitch.tv https://${SITE} wss://${SITE}`,
    "font-src 'self'", "img-src 'self' https://static-cdn.jtvnw.net data: blob:", "script-src 'self' https://extension-files.twitch.tv", "style-src 'self' 'unsafe-inline'",
    'frame-ancestors https://supervisor.ext-twitch.tv https://extension-files.twitch.tv https://*.twitch.tv'].join('; ');
const SANDBOX = 'allow-forms allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.txt': 'text/plain' };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twitch-host-'));
const shots = arg('shots');
if (shots) fs.mkdirSync(shots, { recursive: true });
const problems = [];
const hosts = new Set();

// ------------------------------------------------------------------ Twitch's pages

/** Twitch's supervisor: hands the page inside its token and theme, and loads it again with the identity when the viewer shares it. */
const SUPERVISOR = `
const frame = document.querySelector('iframe');
const cfg = JSON.parse(document.getElementById('cfg').textContent);
let auth = cfg.auth;
addEventListener('message', (e) => {
    if (e.source !== frame.contentWindow || !e.data) return;
    if (e.data.action === 'twitch-ext-loaded') {
        frame.contentWindow.postMessage({ action: 'twitch-ext-bootstrap', auth, features: { isChatEnabled: false, isBitsEnabled: false, isSubscriptionStatusAvailable: false }, configuration: {}, viewerInfo: {} }, '*');
        frame.contentWindow.postMessage({ action: 'twitch-ext-context', context: { theme: cfg.theme, mode: cfg.mode, language: 'en', game: 'Just Chatting' }, updatedFields: ['theme', 'mode', 'language', 'game'] }, '*');
    }
    if (e.data.action === 'twitch-ext-id-share-request') { auth = cfg.shared; frame.src = frame.src; }
});`;

function supervisorPage(o) {
    const query = new URLSearchParams({ anchor: o.anchor || 'panel', language: 'en', locale: 'en-US', mode: o.mode, state: o.state, platform: o.platform || 'web', ...(o.popout ? { popout: 'true' } : {}) });
    const auth = (claims) => ({ channelId: o.channel, clientId: extClientId(), token: extToken({ channel_id: o.channel, role: o.role, opaque_user_id: 'U123', ...claims }), userId: 'U123', helixToken: '' });
    const cfg = { theme: o.theme, mode: o.mode, auth: auth(o.user ? { user_id: o.user } : {}), shared: auth({ user_id: o.shares || '900000002' }) };
    return `<!DOCTYPE html><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;border:0;width:100%;height:100%}</style>
<iframe src="https://${EXT_HOST}/${extClientId()}/1.1.0/0/${o.page}?${query}" sandbox="${SANDBOX}" ${o.page === 'panel.html' ? 'scrolling="no"' : ''}></iframe>
<script type="application/json" id="cfg">${JSON.stringify(cfg).replace(/</g, '\\u003c')}</script><script>${SUPERVISOR}</script>`;
}

// ------------------------------------------------------------------ one server for every address

async function serve({ files, helper }) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=twitch-host-check', '-days', '2', '-keyout', path.join(tmp, 'key.pem'), '-out', path.join(tmp, 'cert.pem')], { stdio: 'ignore' });
    const our = { app: null };
    const pages = new Map();   // step id -> what the supervisor shows
    const server = https.createServer({ key: fs.readFileSync(path.join(tmp, 'key.pem')), cert: fs.readFileSync(path.join(tmp, 'cert.pem')) }, (req, res) => {
        const host = String(req.headers.host).replace(/:.*/, '');
        const url = new URL(req.url, `https://${host}`);
        const send = (status, type, body, headers = {}) => { res.writeHead(status, { 'Content-Type': type, ...headers }); res.end(body); };
        if (host === EXT_HOST) {
            const f = path.join(files, path.basename(url.pathname));
            return fs.existsSync(f) ? send(200, TYPES[path.extname(f)] || 'application/octet-stream', fs.readFileSync(f), { 'Content-Security-Policy': CSP }) : send(404, 'text/plain', 'not in the package');
        }
        if (host === 'extension-files.twitch.tv') return send(200, 'application/javascript', helper);
        if (host === 'supervisor.ext-twitch.tv') return send(200, 'text/html; charset=utf-8', supervisorPage(pages.get(url.searchParams.get('step'))));
        if (host.endsWith('.twitch.tv')) {
            const o = pages.get(url.searchParams.get('step'));
            const bg = o.theme === 'light' ? '#ffffff' : '#18181b';
            return send(200, 'text/html; charset=utf-8', `<!DOCTYPE html><meta charset="utf-8"><link rel="icon" href="data:,"><style>html,body{margin:0;background:${bg}}iframe{display:block;border:0;width:${o.width}px;height:${o.height}px}</style><iframe src="https://supervisor.ext-twitch.tv/?step=${url.searchParams.get('step')}"></iframe>`);
        }
        if (host === SITE) return our.app(req, res);
        return send(404, 'text/plain', `nobody answers for ${host} here`);
    });
    const ws = new WebSocketServer({ server });   // the game's live hints: connected and quiet
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { port: server.address().port, pages, our, close: () => new Promise((resolve) => { ws.close(); server.closeAllConnections(); server.close(resolve); }) };
}

/** Our server's part: the real routes, a stand-in stream bot for one linked channel, a game that stands still. */
async function ourSide(o = {}) {
    const bot = await extBot(o);
    const app = express();
    const example = createExtExample({ nameOf: async (id) => (id === UNLINKED ? 'Hazel' : 'Juniper') });
    const shared = { getSb: async () => bot.sb, verifyExt: createExtVerifier({ secret: SECRET }), example };
    app.use('/gh-api', (req, res) => {
        res.set({ 'Access-Control-Allow-Origin': `https://${EXT_HOST}`, 'Access-Control-Allow-Headers': 'authorization, content-type, idempotency-key', 'Access-Control-Allow-Methods': 'GET, POST' });
        if (req.method === 'OPTIONS') return res.status(204).end();
        const r = gameAnswer(req.method, req.originalUrl);
        return res.status(r.status).json(r.body);
    });
    app.use('/', createExtBoardRouter({ ...shared, db: viewerDb(o.rows || viewers()), release: { current: async () => null } }));
    app.use('/', createTtsRouter({ ...shared, db: null, release: { current: async () => null } }));
    app.use('/', createExtSetupRouter(shared));
    return { app, bot, example };
}

// ------------------------------------------------------------------ the steps

const ON = { extBoard: { enabled: true }, ttsPlus: { enabled: true, sources: { extension: { on: true, cost: 40 } } } };
const PANEL = { page: 'panel.html', mode: 'viewer', role: 'viewer', channel: CHANNEL, state: 'released', theme: 'dark', width: 318, height: 496 };
const CONFIG = { page: 'config.html', mode: 'config', role: 'broadcaster', channel: CHANNEL, state: 'released', theme: 'dark', width: 900, height: 900 };

async function run() {
    const zip = arg('zip') || (await buildPanel({ outDir: path.join(tmp, 'build'), zipPath: path.join(tmp, 'panel.zip') })).zipPath;
    const files = path.join(tmp, 'zip');
    execFileSync('unzip', ['-q', zip, '-d', files]);
    if (!arg('zip')) problems.push(...checkPanel(files).map((p) => `package: ${p}`));
    console.log(`package: ${fs.statSync(zip).size} bytes, ${fs.readdirSync(files).length} of ${PANEL_FILES.length} files`);
    const helper = arg('helper') ? fs.readFileSync(arg('helper')) : Buffer.from(await (await fetch(HELPER_URL)).arrayBuffer());
    const web = await serve({ files, helper });
    // Every address is the server above. No site isolation: Chrome then reports what happens inside the frames too.
    const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--no-first-run', '--disable-gpu', '--disable-dev-shm-usage', '--ignore-certificate-errors',
        `--host-resolver-rules=MAP * 127.0.0.1:${web.port}`, '--disable-site-isolation-trials', '--disable-features=IsolateOrigins,site-per-process'] });
    let n = 0;

    /** Open a page on "Twitch"; do(frame, page) works in the extension's frame. Anything Chrome complains about is a problem. */
    async function step(name, options, work = async () => {}) {
        const o = { ...options };
        const id = String(++n);
        web.pages.set(id, o);
        const page = await browser.newPage();
        const bad = (what) => problems.push(`${name}: ${what}`);
        page.on('console', (m) => { if (['error', 'warn'].includes(m.type())) bad(`console ${m.type()}: ${m.text()}`); });
        page.on('pageerror', (e) => bad(`script error: ${e.message}`));
        page.on('request', (r) => { const u = new URL(r.url()); if (/^(https?|wss?):$/.test(u.protocol)) hosts.add(u.host); });
        await page.setViewport({ width: o.width, height: o.height, deviceScaleFactor: 2, isMobile: !!o.mobile, hasTouch: !!o.mobile });
        await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
        await page.goto(`https://${o.page === 'config.html' ? 'dashboard' : 'www'}.twitch.tv/?step=${id}`, { waitUntil: 'networkidle0', timeout: 30_000 });
        const frame = () => page.frames().find((f) => f.url().startsWith(`https://${EXT_HOST}/`));
        const at = {
            page, frame, bad,
            see: async (text, ms = 5000) => {
                try { await frame().waitForFunction((t) => document.body.innerText.includes(t), { timeout: ms }, text); } catch { bad(`"${text}" does not appear. The page says: ${(await frame().evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 300)}`); }
            },
            gone: async (text) => { if (await frame().evaluate((t) => document.body.innerText.includes(t), text)) bad(`"${text}" should not be there`); },
            press: async (text) => {
                const el = await frame().evaluateHandle((t) => [...document.querySelectorAll('button, a')].find((b) => b.offsetParent && b.textContent.trim() === t) || null, text);
                if (!el.asElement()) { bad(`there is no "${text}" to press`); return; }
                await el.asElement().click();
                await wait(250);
            },
            shot: async (suffix = '') => {
                const fits = await frame().evaluate(() => ({ w: document.documentElement.scrollWidth - innerWidth, h: document.documentElement.scrollHeight - innerHeight }));
                if (fits.w > 0) bad(`${suffix || 'the page'} is ${fits.w} px too wide`);
                if (o.page === 'panel.html' && fits.h > 0) bad(`${suffix || 'the page'} is ${fits.h} px too high, and Twitch does not scroll a panel`);
                if (shots) await page.screenshot({ path: path.join(shots, `${name.replace(/\W+/g, '-')}${suffix ? `-${suffix}` : ''}.png`) });
            },
        };
        const before = problems.length;
        try { await work(at); await at.shot('end'); } catch (err) { bad(err.message); }
        await page.close();
        console.log(`${problems.length === before ? 'ok  ' : 'FAIL'} ${name}`);
    }

    try {
        if (arg('listing')) return await listing({ browser, web, step });
        // Both parts off: the panel of a channel that never touched the new settings.
        let side = await ourSide();
        web.our.app = side.app;
        for (const theme of ['dark', 'light']) {
            await step(`panel off ${theme}`, { ...PANEL, theme }, async ({ see, gone, frame, bad }) => {
                await see('Juniper');
                await gone('Text to speech');
                const added = await frame().evaluate(() => ({ row: document.querySelectorAll('.parts-row, .parts-page').length, body: document.body.className, children: [...document.body.children].map((e) => e.id || e.className) }));
                if (added.row || added.body || added.children.join() !== 'gh-app') bad(`something was added to the page: ${JSON.stringify(added)}`);
            });
        }
        await step('panel of a channel without CertiFried', { ...PANEL, channel: UNLINKED }, async ({ see, gone }) => { await see('Juniper'); await gone('Leaderboard'); });

        // The streamer switches both on in the config view; then the panel has them.
        await step('config first use', { ...CONFIG }, async ({ see, frame, shot, bad }) => {
            await see('nothing to set up');
            await see('This also starts: !voice');
            await frame().click('#board');
            await see('Saved.');
            await frame().click('#tts');
            await see('Your CertiFried sound source is open in OBS');
            await frame().select('#check', 'all');
            await wait(400);
            await see('No messages right now');
            const s = side.bot.profile.settings;
            if (!s.extBoard?.enabled || !s.ttsPlus?.sources?.extension?.on || s.ttsPlus.review.approval !== 'all') bad(`not saved: ${JSON.stringify(s)}`);
            await shot('on');
        });
        for (const [theme, size] of [['dark', {}], ['light', {}], ['dark', { mobile: true, platform: 'mobile', width: 375, height: 640 }], ['light', { popout: true, width: 700, height: 600 }]]) {
            const name = `panel on ${theme} ${size.mobile ? 'phone' : size.popout ? 'popout' : ''}`.trim();
            await step(name, { ...PANEL, theme, ...size }, async ({ see, press, shot, frame, bad }) => {
                await see('Juniper');
                await shot('game');
                const tabs = await frame().evaluate(() => { const nav = document.querySelector('.tabbar').getBoundingClientRect(); return { bottom: nav.bottom, height: nav.height, page: innerHeight }; });
                if (tabs.bottom > tabs.page + 0.5 || tabs.height < 40) bad(`the game's own tabs are covered: ${JSON.stringify(tabs)}`);
                await press('Leaderboard');
                await see('Alder');
                await shot('leaderboard');
                await press('My card');
                await see('Share your Twitch identity to see your own card.');
                await press('Text to speech');
                await see('Share your Twitch identity so your points can be used');
                await shot('identity');
                await press('Share your Twitch identity');
                await wait(1500);
                await press('Leaderboard');
                await press('My card');
                await see('Regular');
                await shot('card');
                await press('Text to speech');
                await see('Costs 100 acorns.');
                await frame().type('#tts-text', 'Good luck with the last boss.');
                await press('Read it on stream');
                await see('checks it before it is read');
                await shot('sent');
                await press('Game');
                await see('Juniper');
            });
            side.bot.purse.set('900000002', 500);
        }
        await step('config messages', { ...CONFIG }, async ({ see, press, shot, bad }) => {
            await see('Waiting for your check');
            await see('Good luck with the last boss.');
            await shot('waiting');
            await press('Read it');
            await see('Sent to your stream');
            await press('Turn it down');
            await see('The viewer has the points back');
            if (!side.bot.calls.some(([what, text]) => what === 'speak' && /last boss/.test(text))) bad('the message did not reach the stream');
            if (!side.bot.calls.some(([what, , n2]) => what === 'points' && n2 > 0)) bad('the points did not come back');
        });
        await step('panel shows whose message was read', { ...PANEL, user: '900000002' }, async ({ see, press }) => {
            await see('Juniper');
            await press('Text to speech');
            await see('Read on stream');
        });
        for (const theme of ['dark', 'light']) await step(`config ${theme} phone`, { ...CONFIG, theme, width: 375, height: 1300 }, async ({ see }) => { await see('Sent to your stream'); });

        // A streamer without CertiFried, and Twitch's reviewers on their own channel.
        side.bot.sb.community.media.pageCount = () => 0;
        side.bot.sb.viewers.service.settingsFor = async () => ({ tracking: false, currency: 'acorns', ignore: [] });
        await step('config without points or sound', { ...CONFIG }, async ({ see }) => { await see('Loyalty points are switched off'); await see('is not open in OBS'); });
        await step('config not linked', { ...CONFIG, channel: UNLINKED }, async ({ see, gone }) => { await see('this channel is not linked with it yet'); await gone('For Twitch reviewers'); });
        await step('review config', { ...CONFIG, channel: UNLINKED, state: 'in_review' }, async ({ see, press, frame, shot }) => {
            await see('For Twitch reviewers');
            await shot('before');
            await press('Use example data');
            await see('This channel uses example data');
            await frame().click('#board');
            await wait(400);
            await frame().click('#tts');
            await wait(400);
            await frame().select('#check', 'all');
            await wait(400);
        });
        await step('review panel', { ...PANEL, channel: UNLINKED, state: 'in_review', shares: UNLINKED }, async ({ see, press, frame, shot }) => {
            await see('Juniper');
            await press('Leaderboard');
            await see('Example data for the review');
            await shot('leaderboard');
            await press('Text to speech');
            await press('Share your Twitch identity');
            await wait(1500);
            await press('Text to speech');
            await see('You have 1,000.');
            await frame().type('#tts-text', 'Hello from the review.');
            await press('Read it on stream');
            await see('checks it before it is read');
        });
        await step('review config approves', { ...CONFIG, channel: UNLINKED, state: 'in_review' }, async ({ see, press }) => { await see('Hazel'); await press('Read it'); await see('Sent to your stream'); });
        await step('review panel read', { ...PANEL, channel: UNLINKED, state: 'in_review', user: UNLINKED }, async ({ see, press }) => { await press('Text to speech'); await see('Hello from the review.'); });
        await step('released panel ignores example data', { ...PANEL, channel: UNLINKED }, async ({ see, gone }) => { await see('Juniper'); await gone('Leaderboard'); });

        // Our server does not answer: the game goes on, the parts are simply not there.
        side = await ourSide({ settings: ON });
        side.bot.broken = true;
        web.our.app = side.app;
        const known = problems.length;
        await step('our server has a problem', { ...PANEL }, async ({ see, gone }) => { await see('Juniper'); await gone('Leaderboard'); });
        // The browser writes the failed answer into its console by itself; nothing else may be there.
        for (let i = problems.length - 1; i >= known; i--) if (/console error: Failed to load resource: the server responded with a status of 500/.test(problems[i])) problems.splice(i, 1);

        const allowed = new Set(['www.twitch.tv', 'dashboard.twitch.tv', 'supervisor.ext-twitch.tv', EXT_HOST, 'extension-files.twitch.tv', SITE]);
        console.log(`addresses used: ${[...hosts].sort().join(', ')}`);
        for (const h of hosts) if (!allowed.has(h)) problems.push(`the package asks ${h}`);
    } finally {
        await browser.close();
        await web.close();
    }
}

/** The two pictures for the extension's page on Twitch: the package with made-up viewers. */
async function listing({ browser, web, step }) {
    const out = path.resolve(arg('listing'));
    fs.mkdirSync(out, { recursive: true });
    const names = [['juniper', 5230], ['rowan', 4110], ['alder', 3675], ['fern', 2980], ['wren', 2140], ['hazel', 1725], ['linden', 1310], ['sorrel', 905]];
    const rows = names.map(([login, points], i) => ({ ...viewers()[0], id: i + 1, platform_user_id: i ? `90000010${i}` : '900000002', login, display_name: login[0].toUpperCase() + login.slice(1), points, last_seen_at: new Date() }));
    const { app, bot } = await ourSide({ settings: { ...ON, ttsPlus: { ...ON.ttsPlus, sources: { extension: { on: true, cost: 100 } } } }, points: { 900000002: 5230, 900000101: 4110 }, rows });
    bot.sb.viewers.service.settingsFor = async () => ({ currency: 'points', ignore: [] });
    const byAccount = bot.sb.viewers.vstore.byAccount;
    bot.sb.viewers.vstore.byAccount = async (p, platform, id) => { const v = await byAccount(p, platform, id); return v && id === '900000101' ? { ...v, login: 'rowan', name: 'Rowan' } : v; };
    await bot.sb.tts.accept(bot.profile, { source: 'extension', platform: 'twitch', user: { id: '900000101', login: 'rowan', name: 'Rowan', roles: [] }, text: 'Good luck with the last boss.' });
    web.our.app = app;
    const take = async (file, caption, work) => step(file, { ...PANEL, user: '900000002' }, async (at) => {
        await work(at);
        await at.page.mouse.move(PANEL.width - 5, PANEL.height - 5);
        await at.frame().evaluate(() => document.activeElement && document.activeElement.blur());
        await wait(200);
        const panel = await at.page.screenshot({ type: 'png' });
        await render(browser, screenshotHtml(Buffer.from(panel).toString('base64'), caption), { w: 1024, h: 768 }, file, out);
    });
    await take('screenshot-4-leaderboard.png', 'See who watches most', async ({ press, see }) => { await press('Leaderboard'); await see('Sorrel'); });
    await take('screenshot-5-text-to-speech.png', 'Send a message to the stream', async ({ press, see, frame }) => {
        await press('Text to speech');
        await see('Read on stream');
        await frame().type('#tts-text', 'That jump was perfect. Do it again.');
    });
}

let failed = null;
try { await run(); } catch (err) { failed = err; }
fs.rmSync(tmp, { recursive: true, force: true });
if (failed) { console.error(failed); process.exit(1); }
console.log(problems.length ? `\n${problems.length} problems:\n  ${problems.join('\n  ')}` : '\nno problems');
process.exit(problems.length ? 1 : 0);
