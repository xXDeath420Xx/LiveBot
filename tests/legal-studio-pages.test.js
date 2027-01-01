import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { cfTime } from '../dashboard/services/time-tag.js';

/*
 * The public CertiFried Studio pages, the legal hub and "Data we collect" (dashboard/routes/legal-pages.js,
 * dashboard/content/legal/data-inventory.js), and the legal documents they sit beside (2026-11-19).
 *
 *   - The Studio facts the pages state still hold in desktop/studio/src: defaults (microphone off, start with Windows
 *     off, update checks on, OBS port), log rotation, update interval, the default device name.
 *   - "No telemetry" stays true: Studio's dependencies are the four the privacy page names, its source has no
 *     analytics or crash-reporting code, its window may not load remote content, and the OBS report it sends has
 *     exactly the fields /studio/privacy lists. A change here means /studio/privacy must change first.
 *   - The stream bot retention shown on /legal/data and /privacy equals the migrations' data_retention_policy rows.
 *   - The pages render, carry the source code link (AGPL section 13), and the legal documents say AGPL, not MIT.
 * Link checking for these pages is in tests/public-site-links.test.js.
 * Assertions on rendered pages are booleans: a failing assert.match on a whole page makes node's diff spin for minutes.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const studio = path.join(root, 'desktop/studio');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const require = createRequire(import.meta.url);

const inv = await import('../dashboard/content/legal/data-inventory.js');
const { CATEGORIES, LEGAL_DOCS, STUDIO_FACTS, retentionText } = inv;
const render = (view, locals) => ejs.render(fs.readFileSync(path.join(views, view + '.ejs'), 'utf8'), { cfTime, ...locals }, { filename: path.join(views, view + '.ejs') });

// ── Studio facts ──────────────────────────────────────────────────────────────────────────────

test('Studio facts on the pages match the app', () => {
    const { DEFAULTS } = require(path.join(studio, 'src/main/config.js'));
    assert.equal(DEFAULTS.voice.enabled, false, 'microphone off by default');
    assert.equal(DEFAULTS.app.startWithWindows, false);
    assert.equal(DEFAULTS.app.checkUpdates, true, 'update checks on by default, can be turned off');
    assert.equal(DEFAULTS.obs.port, STUDIO_FACTS.obsPort);
    assert.equal(DEFAULTS.obs.host, '127.0.0.1');
    const logger = fs.readFileSync(path.join(studio, 'src/main/logger.js'), 'utf8');
    assert.ok(logger.includes(`maxBytes = ${STUDIO_FACTS.logMb === 1 ? '1024 * 1024' : 'x'}`), 'log files of 1 MB');
    assert.ok(logger.includes(`keep = ${STUDIO_FACTS.logKeep}`), `${STUDIO_FACTS.logKeep} old log files`);
    for (const re of [/SECRET_KEY = \/pass\(word\)\?\|token\|secret/, /TOKEN_RE = \/sbd_/, /CODE_RE/]) assert.ok(re.test(logger), `logger redacts ${re}`);
    const updater = fs.readFileSync(path.join(studio, 'src/main/updater.js'), 'utf8');
    assert.ok(updater.includes(`CHECK_EVERY_MS = ${STUDIO_FACTS.updateHours} * 60 * 60 * 1000`), 'update interval');
    assert.ok(updater.includes(`RETRY_MS = [${STUDIO_FACTS.updateRetryMinutes.map((m) => (m === 1 ? '60 * 1000' : `${m} * 60 * 1000`)).join(', ')}]`), 'retries after a failed check');
    const main = fs.readFileSync(path.join(studio, 'src/main/main.js'), 'utf8');
    assert.ok(main.includes("`CertiFried Studio on ${require('node:os').hostname()}`"), 'default device name is "CertiFried Studio on <PC name>"');
    assert.ok(main.includes("path.join(app.getPath('pictures'), 'CertiFried Studio')"), 'screenshots folder');
    const pkg = JSON.parse(fs.readFileSync(path.join(studio, 'package.json'), 'utf8'));
    assert.equal(pkg.build.nsis.deleteAppDataOnUninstall, false, 'uninstalling keeps the settings folder (the pages say so)');
});

test('no telemetry: dependencies, source, window policy and the OBS report are what /studio/privacy says', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(studio, 'package.json'), 'utf8'));
    // 0.2.6 (Phase 5): multicast-dns (finding lights), node-hid (Logitech Litra over USB), koffi (Voicemeeter's Remote API).
    // 0.2.12: onnxruntime-node (the voice detector); its official build has Microsoft's 1DS telemetry, which Studio 0.2.13
    // switches off (ORT_DISABLE_TELEMETRY) before onnxruntime loads, and the privacy page says so.
    const allowed = ['electron-updater', 'obs-websocket-js', 'uiohook-napi', 'ws', 'multicast-dns', 'node-hid', 'koffi', 'onnxruntime-node'];
    if (pkg.dependencies?.['onnxruntime-node']) {
        const mainSrc = fs.readFileSync(path.join(studio, 'src/main/main.js'), 'utf8');
        assert.ok(mainSrc.indexOf("process.env.ORT_DISABLE_TELEMETRY = '1';") > 0 && mainSrc.indexOf("process.env.ORT_DISABLE_TELEMETRY = '1';") < mainSrc.indexOf('require('), 'onnxruntime telemetry off before anything is loaded');
        const vadSrc = fs.readFileSync(path.join(studio, 'src/main/voice-vad.js'), 'utf8');
        assert.ok(vadSrc.indexOf("process.env.ORT_DISABLE_TELEMETRY = '1';") > 0 && vadSrc.indexOf("process.env.ORT_DISABLE_TELEMETRY = '1';") < vadSrc.indexOf("require('onnxruntime-node')"), 'and again just before onnxruntime loads');
    }
    for (const dep of Object.keys(pkg.dependencies || {})) {
        assert.ok(allowed.includes(dep), `new Studio dependency ${dep}: review it and update /studio/privacy ("No telemetry") first`);
    }
    const files = [];
    (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(js|html|ps1)$/.test(e.name)) files.push(p); } })(path.join(studio, 'src'));
    const banned = /crashReporter\.start|sentry|posthog|mixpanel|amplitude|segment\.io|google-analytics|googletagmanager|gtag\(|appinsights|bugsnag|datadog|telemetry\s*=\s*true/i;
    for (const f of files) assert.ok(!banned.test(fs.readFileSync(f, 'utf8')), `${path.relative(studio, f)}: analytics or crash reporting found; /studio/privacy says there is none`);
    const html = fs.readFileSync(path.join(studio, 'src/renderer/index.html'), 'utf8');
    assert.ok(/Content-Security-Policy" content="default-src 'none'/.test(html), 'the window loads nothing remote');
    const site = require(path.join(studio, 'src/main/site.js'));
    assert.equal(site.SITE, 'https://certifriedmultitool.com');
    // The OBS report (main.js fitState): exactly the fields the privacy page lists.
    const main = fs.readFileSync(path.join(studio, 'src/main/main.js'), 'utf8');
    const fit = main.slice(main.indexOf('function fitState('), main.indexOf('let stateTimer'));
    const obsKeys = (fit.match(/obs: \{([^}]*)\}/) || [])[1].split(',').map((s) => s.split(':')[0].trim()).sort();
    assert.deepEqual(obsKeys, ['connected', 'currentScene', 'filters', 'inputs', 'scenes', 'sources', 'studioMode', 'version'].sort(), 'OBS report fields changed: update /studio/privacy');
    const musicKeys = (fit.match(/state\.music = \{([^}]*)\}/) || [])[1].split(',').map((s) => s.split(':')[0].trim()).sort();
    assert.deepEqual(musicKeys, ['checkedAt', 'live', 'liveTrack', 'reason', 'sourceReady', 'vodSafe', 'vodTrack'].sort(), 'VOD status fields changed: update /studio/privacy');
    assert.ok(/sounds: sounds\.slice\(0, 500\)/.test(fit), 'only sound names are reported');
    // Phase 5 device report (main.js devicesReport): exactly the fields /studio/privacy lists, never an address or a token.
    assert.ok(fit.includes('state.devices = devicesReport();'), 'the device report goes with the OBS report');
    const dev = main.slice(main.indexOf('function devicesReport('), main.indexOf('function lightsView('));
    const lightKeys = (dev.match(/map\(\(d\) => \(\{ ([^}]*?),\s*caps:/) || [])[1].split(',').map((x) => x.split(':')[0].trim()).sort();
    assert.deepEqual(lightKeys, ['driver', 'id', 'kind', 'model', 'name', 'needsPairing', 'online'].sort(), 'light fields changed: update /studio/privacy');
    assert.ok(!/address|serial|token|secret/i.test(dev.replace(/\/\*\*[^]*?\*\//, '')), 'no address, token or secret in the device report');
    assert.ok(/voicemeeter: \{ enabled:[^]*?profiles: vmInfo\?\.profiles/.test(dev) && /streamdeck: \{ enabled: [^,]*, clients:/.test(dev), 'Voicemeeter and Stream Deck parts as listed');
    // The Stream Deck connection listens on this PC only and refuses web pages.
    const bridge = fs.readFileSync(path.join(studio, 'src/main/bridge-server.js'), 'utf8');
    assert.ok(bridge.includes("const HOST = '127.0.0.1';") && /origin/i.test(bridge), 'Stream Deck bridge: 127.0.0.1, Origin refused');
    // Lights are only searched for after Find lights; Voicemeeter and the Stream Deck are off by default.
    const { DEFAULTS: D } = require(path.join(studio, 'src/main/config.js'));
    assert.equal(D.lights.enabled, false);
    assert.equal(D.voicemeeter.enabled, false);
    assert.equal(D.streamdeck.enabled, false);
    // VOD-safe music only while song requests are on (H-771): unknown means not enforced; the minute timer waits for it.
    assert.ok(main.includes("enforced: config.get().music.songRequests === true") && main.includes('if (obs.connected && vodSafe.enforced())'), 'VOD protection waits for song requests');
    const vodSrc = fs.readFileSync(path.join(studio, 'src/main/vod-safe.js'), 'utf8');
    assert.ok(vodSrc.includes('if (!enforcing) return inform();') && vodSrc.includes('async removeSource()'), 'off: read only; the source is removed only on a click');
    // Voice: only the phrase and its confidence leave the PC.
    assert.ok(main.includes("sendEvent({ type: 'voice.phrase', metadata: { phrase: text, confidence } })"), 'voice sends the phrase and confidence only');
    const obs = fs.readFileSync(path.join(studio, 'src/main/obs.js'), 'utf8');
    assert.ok(obs.includes('path.basename(String(d.savedReplayPath))'), 'a saved replay is reported by file name only');
});

// ── retention ─────────────────────────────────────────────────────────────────────────────────

test('Studio 0.2.15: triggers, files and apps are off by default, local only, and on the privacy page', () => {
    const { DEFAULTS } = require(path.join(studio, 'src/main/config.js'));
    for (const k of ['midi', 'gamepad', 'mouse']) assert.equal(DEFAULTS[k].enabled, false, `${k} off by default`);
    assert.deepEqual(DEFAULTS.files.folders, [], 'no folders until the streamer picks one');
    assert.deepEqual(DEFAULTS.triggers, []);
    assert.equal(DEFAULTS.obs.allowRaw, false, 'raw OBS requests off');
    for (const [k, v] of Object.entries(DEFAULTS.integrations)) assert.equal(v.enabled, false, `${k} off by default`);
    const dir = path.join(studio, 'src/main/integrations');
    for (const f of fs.readdirSync(dir)) {
        const src = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\/\*[^]*?\*\//g, '');
        const hosts = src.match(/(?:wss?|https?):\/\/[^'"`/:$]+|host: '[^']+'|, '\d+\.\d+\.\d+\.\d+'/g) || [];
        for (const h of hosts) assert.ok(h.includes('127.0.0.1'), `${f}: connects only to 127.0.0.1 (${h})`);
    }
    const helper = fs.readFileSync(path.join(studio, 'src/input/input-helper.cs'), 'utf8');
    assert.ok(!/System\.Net|Socket|HttpClient|WebClient/.test(helper), 'the input helper has no network code');
    const audio = fs.readFileSync(path.join(studio, 'src/renderer/audio.js'), 'utf8');
    assert.ok(audio.includes("bridge.voiceState('error', 'NoDeviceError'); return;"), 'no microphone is opened without a device id');
    const page = render('studio-privacy', { user: null, facts: STUDIO_FACTS });
    for (const s of ['VTube Studio, Voicemod, Wave Link, Lumia Stream, T.I.T.S. and OBSBOT Center', 'Which automation to run, when one of your triggers', 'input helper for MIDI and game controllers', 'Lumia Stream token']) {
        assert.ok(page.includes(s), `privacy: ${s}`);
    }
});

test('Studio 0.2.18: a trigger sends what it saw only when ticked, obs.read only reads, and the pages say so', () => {
    const { validateTrigger, triggerValues } = require(path.join(studio, 'src/main/triggers.js'));
    const act = { kind: 'automation', automationId: 1 };
    assert.equal(validateTrigger({ source: 'process', match: { name: 'Game.exe' }, action: act }).value.sendValues, false, 'off by default');
    assert.equal(validateTrigger({ source: 'process', match: { name: 'Game.exe' }, action: { kind: 'action', type: 'obs.scene', params: { scene: 'x' } }, sendValues: true }).value.sendValues, false);
    for (const [src, ev, keys] of [['midi', { kind: 'note_on', channel: 1, number: 60, velocity: 9, device: 'Pad' }, ['device', 'kind', 'channel', 'number', 'note', 'velocity']],
        ['gamepad', { pad: 'p', control: 'A' }, ['pad', 'control']], ['mouse', { button: 'middle' }, ['button']],
        ['file', { type: 'file.line', folder: 'F', file: 'f.log', line: 'x' }, ['folder', 'file', 'line']], ['process', { name: 'game.exe' }, ['program']]]) {
        assert.deepEqual(Object.keys(triggerValues(src, ev)), keys, `${src}: exactly what /studio/privacy lists`);
    }
    const { OBS_READ } = require(path.join(studio, 'src/main/obs-actions.js'));
    assert.equal(OBS_READ.length, 14);
    const obsSrc = fs.readFileSync(path.join(studio, 'src/main/obs-actions.js'), 'utf8');
    const start = obsSrc.indexOf("case 'obs.read':");
    const readCase = obsSrc.slice(start, obsSrc.indexOf("throw fail('unknown_action'", start));
    const requests = readCase.match(/call\(obs, '([A-Za-z]+)'/g) || [];
    assert.ok(requests.length >= 10 && requests.every((r) => r.includes("'Get")), 'obs.read sends only Get requests');
    const privacy = render('studio-privacy', { user: null, facts: STUDIO_FACTS });
    for (const s of ['What the trigger saw, only for a trigger where you ticked', 'One value from OBS, when an automation has', 'Studio 0.2.18: a trigger can send what it saw']) assert.ok(privacy.includes(s), `privacy: ${s}`);
    const how = render('studio-how-it-works', { user: null, facts: STUDIO_FACTS });
    for (const s of ['Send what it saw to the automation', 'It is off for every trigger until you tick it', 'OBS: read a value into an argument']) assert.ok(how.includes(s), `how it works: ${s}`);
    const html = fs.readFileSync(path.join(studio, 'src/renderer/index.html'), 'utf8');
    assert.ok(html.includes('id="tr-send"> Send what it saw to the automation'), 'the window uses the same words');
});

test('/studio/privacy was checked against the newest Studio', () => {
    const version = JSON.parse(fs.readFileSync(path.join(studio, 'package.json'), 'utf8')).version;
    assert.equal(STUDIO_FACTS.checkedVersion, version, `Studio is ${version}: read what changed in desktop/studio/src, bring /studio/privacy up to date (what is kept, sent and looked up), then set STUDIO_FACTS.checkedVersion`);
    assert.ok(render('studio-privacy', { user: null, facts: STUDIO_FACTS }).includes(`source code of Studio ${version}`));
});

test('control of the PC by voice: off, paused while live, nothing of it reaches CertiFried, and the pages say what is looked up', async () => {
    const { DEFAULTS } = require(path.join(studio, 'src/main/config.js'));
    assert.equal(DEFAULTS.voice.pc.enabled, false, 'off by default');
    assert.equal(DEFAULTS.voice.pc.whileLive, false, 'paused while live by default');
    assert.equal(DEFAULTS.tools.privacy.enabled, false, 'the privacy guard is off by default');

    const { voiceSummary } = require(path.join(studio, 'src/main/voice-server-log.js'));
    for (const outcome of ['pc-done', 'pc-refused', 'pc-confirm', 'pc-cancelled']) {
        const line = voiceSummary({ id: 'a1', t: 5, outcome, heard: 'computer close my bank', phrase: 'my bank', closest: 'my bank', action: 'app.close', url: 'https://my-bank.example', error: 'my bank' }, { logAllSpeech: true, shareSpeechText: true });
        assert.equal(line.outcome, 'noise');
        assert.ok(!/bank|app\.close/.test(JSON.stringify(line)), `${outcome}: no words, no action`);
    }

    // The lookup in the order the page gives it: known addresses touch nothing; then DNS, the local AI, and only then a search.
    const { createWebResolver } = require(path.join(studio, 'src/main/web-resolve.js'));
    const seen = [];
    let live = false, exists = false, settings = { sites: [{ name: 'kumabot', url: 'example.org' }] };
    const web = createWebResolver({
        lookup: async (host) => { seen.push(`dns ${host}`); return exists; },
        fetchImpl: async (url) => { seen.push(`ai ${new URL(url).host}`); return { ok: true, json: async () => ({ response: 'none' }) }; },
        getSettings: () => settings, isLiveLocked: () => live,
    });
    for (const [words, step] of [['example dot com', 0], ['kumabot', 1], ['youtube', 2]]) assert.equal((await web.resolve(words)).step, step, words);
    assert.deepEqual(seen, [], 'nothing is looked up for a site Studio knows');
    live = true;
    assert.deepEqual(await web.resolve('blue garden club'), { ok: false, code: 'live' });
    assert.deepEqual(seen, [], 'nor while streaming');
    live = false;
    const first = await web.resolve('blue garden club');
    assert.deepEqual([...new Set(seen)].sort(), ['ai 127.0.0.1:11434', 'dns bluegardenclub.com']);
    assert.equal(new URL(first.url).hostname, 'duckduckgo.com');
    settings = { webGuessAi: false, webFirstResult: false };
    seen.length = 0;
    assert.equal(new URL((await web.resolve('blue garden club')).url).hostname, 'www.google.com');
    assert.deepEqual(seen, ['dns bluegardenclub.com'], 'the AI guess can be turned off');
    exists = true;
    assert.equal((await web.resolve('blue garden club')).url, 'https://bluegardenclub.com');

    const f = { user: null, facts: STUDIO_FACTS };
    const privacy = render('studio-privacy', f);
    assert.ok(privacy.includes('id="voice-web"') && privacy.includes('DuckDuckGo') && privacy.includes('that one name'), 'privacy: what is looked up');
    assert.ok(!privacy.includes('It only opens addresses on certifriedmultitool.com'), 'privacy: the sentence that stopped being true');
    assert.ok(render('studio-how-it-works', f).includes('id="pc-voice"'), 'how it works: a section');
    const { BROWSERS } = require(path.join(studio, 'src/main/web-browser.js'));
    for (const b of Object.values(BROWSERS)) for (const page of ['studio-privacy', 'studio-how-it-works']) assert.ok(render(page, f).includes(b.name), `${page} names ${b.name}`);
    assert.ok(render('studio-overview', f).includes('href="/studio/how-it-works#pc-voice"'), 'overview: a line');
    assert.ok(render('studio-faq', f).includes('id="pc-voice-others"'), 'questions: who can use it');
    const { getGuide } = await import('../dashboard/content/guides/index.js');
    assert.ok(getGuide('studio').steps.some((s) => /by voice/.test(s.title)), 'the guide has a step');
});

test('stream bot retention on /legal/data equals the migrations, and every table row has a fallback', async () => {
    const rows = new Map();
    for (const m of ['454_stream_bot.js', '455_stream_bot_imports.js', '457_stream_bot_music.js', '462_stream_bot_device_retention.js', '464_stream_bot_viewers.js', '470_stream_bot_youtube.js', '475_stream_bot_community.js', '481_youtube_google_verification.js']) {
        for (const [table, , days] of (await import(`../migrations/${m}`)).RETENTION_ROWS) rows.set(table, days);
    }
    let checked = 0;
    for (const c of CATEGORIES) {
        for (const r of c.rows) {
            assert.ok(r.data && r.purpose && r.where && r.who && r.remove, `${c.id}: every column is filled (${r.data})`);
            const t = r.retention || {};
            assert.ok(t.table || t.feature || t.none, `${c.id}: ${r.data} says how long`);
            if (t.table) assert.ok(Number.isInteger(t.days) && t.days > 0, `${t.table}: written fallback`);
            if (t.table && rows.has(t.table)) { assert.equal(t.days, rows.get(t.table), `${t.table} retention`); checked++; }
        }
    }
    assert.ok(checked >= 8, `${checked} stream bot rows checked`);
    const privacy = read('dashboard/views/privacy-tailwind.ejs');
    for (const [label, table] of [['Stream bot event log', 'stream_bot_events'], ['Stream bot run history', 'stream_bot_runs'], ['Stream bot actions sent to CertiFried Studio', 'stream_bot_dispatch_queue'], ['Stream bot pairing codes', 'stream_bot_pairing_codes'], ['Song requests (who asked', 'stream_bot_music_requests'], ['Song likes', 'stream_bot_music_likes'], ['Firebot and Streamer.bot import reports', 'stream_bot_imports'], ['Revoked stream bot devices', 'stream_bot_devices'], ['Stream bot viewer records', 'stream_bot_viewers'], ['Stream bot viewer point history', 'stream_bot_viewer_history'], ['Stream bot YouTube quota use', 'stream_bot_youtube_quota'], ['Stream bot loyalty store redemptions', 'stream_bot_store_redemptions'], ['Stream bot media share requests', 'stream_bot_media_requests'], ['Data from YouTube in the stream bot', 'stream_bot_events__youtube'], ['YouTube viewer records and their history', 'stream_bot_viewers__youtube'], ['Live state of a linked YouTube channel', 'stream_bot_youtube_live']]) {
        const i = privacy.indexOf(label);
        assert.ok(i > 0, `/privacy lists ${label}`);
        const days = rows.get(table);
        assert.ok(privacy.slice(i, i + 400).includes(`${days === 1 ? '1 day' : `${days} days`}`), `/privacy: ${label} is ${days} days`);
    }
});

test('retentionText: the live table wins, the written value is the fallback, no limit is said plainly', () => {
    const row = { retention: { table: 'stream_bot_events', days: 90, after: '' } };
    assert.deepEqual(retentionText(row, new Map([['stream_bot_events', { days: 60, enabled: true }]])), { text: '60 days', kind: 'policy' });
    assert.deepEqual(retentionText(row, null), { text: '90 days', kind: 'written' });
    assert.deepEqual(retentionText(row, new Map()), { text: '90 days', kind: 'written' });
    assert.deepEqual(retentionText({ retention: { table: 'x', days: 1, after: '(24 hours)' } }, null), { text: '1 day (24 hours)', kind: 'written' });
    assert.equal(retentionText({ retention: { none: true, text: 'Kept until you delete it' } }, null).kind, 'none');
    assert.equal(retentionText({ retention: { feature: true, text: '30 days' } }, null).kind, 'feature');
});

test('retentionPolicies reads data_retention_policy once per 10 minutes and survives a database error', async () => {
    const { retentionPolicies } = await import('../dashboard/routes/legal-pages.js');
    let calls = 0;
    const load = async () => { calls++; return [{ table_name: 'stream_bot_runs', retain_days: 30, enabled: 1 }]; };
    const failing = async () => { throw new Error('down'); };
    const t0 = 5_000_000_000_000;
    assert.equal(await retentionPolicies({ now: t0 - 3_600_000, load: failing }), null, 'an error gives null (the page shows the written values)');
    const m = await retentionPolicies({ now: t0, load });
    assert.deepEqual(m.get('stream_bot_runs'), { days: 30, enabled: true });
    await retentionPolicies({ now: t0 + 60_000, load });
    assert.equal(calls, 1, 'cached');
});

// ── routes and pages ──────────────────────────────────────────────────────────────────────────

test('the routes exist and server.js mounts them', () => {
    const src = read('dashboard/routes/legal-pages.js');
    for (const p of ['/studio', '/studio/how-it-works', '/studio/privacy', '/studio/faq', '/studio/eula', '/legal', '/legal/data']) {
        assert.ok(src.includes(`router.get('${p}',`), `GET ${p}`);
    }
    assert.ok(/import\('\.\/routes\/legal-pages\.js'\)\.then\(\(\{ default: legalPagesRouter \}\) => \{\s*app\.use\('\/', legalPagesRouter\);/.test(read('dashboard/server.js')), 'mounted in server.js');
});

test('the pages render with the source code link, AGPL wording and their key statements', () => {
    const f = { facts: STUDIO_FACTS, user: null };
    const pages = {
        overview: render('studio-overview', f), how: render('studio-how-it-works', f), privacy: render('studio-privacy', f), faq: render('studio-faq', f),
        hub: render('legal-hub', { user: null, docs: LEGAL_DOCS }),
        data: render('legal-data', { user: null, categories: CATEGORIES, retention: (r) => retentionText(r, null), liveRetention: false }),
    };
    const repo = 'href="https://github.com/xXDeath420Xx/LiveBot"';
    for (const [k, html] of Object.entries(pages)) {
        assert.ok(html.includes(repo), `${k}: links the source code`);
        assert.ok(!/\bMIT\b/.test(html), `${k}: no MIT wording (the licence is AGPL-3.0-or-later)`);
    }
    assert.ok(pages.overview.includes('AGPL-3.0-or-later') && pages.overview.includes(STUDIO_FACTS.dbad), 'overview: AGPL and the DBAD note');
    assert.ok(pages.privacy.includes('no analytics, telemetry, crash reporting or advertising code'), 'privacy: no telemetry');
    assert.ok(pages.privacy.includes('x-user-staging-id') === false && pages.privacy.includes('.updaterId'), 'privacy: the updater ID is disclosed in plain words');
    // H-767 (Studio 0.2.5): no per-install ID any more; the page says the file is removed and the same all-zero ID is sent.
    assert.ok(pages.privacy.includes('0.2.5 and later delete that file') && pages.privacy.includes('same all-zero ID from every PC'), 'privacy: no install ID from 0.2.5');
    const upd = fs.readFileSync(path.join(root, 'desktop/studio/src/main/updater.js'), 'utf8');
    assert.ok(upd.includes("const NIL_UUID = '00000000-0000-0000-0000-000000000000';") && upd.includes('blankStagingId(au, userData)'), 'the app does what the page says');
    assert.ok(pages.how.includes('id="changes-to-obs"') && pages.how.includes('id="smartscreen"'), 'how it works: OBS changes and SmartScreen');
    // H-771: the pages say the OBS changes happen only for streamers who use song requests.
    assert.ok(pages.how.includes('only while a song request command is switched on') && pages.how.includes('Streamers who do not use song requests get no change at all'), 'how it works: song requests only');
    assert.ok(pages.faq.includes('Only if you use song requests'), 'faq: song requests only');
    for (const id of ['lights', 'voicemeeter', 'stream-deck']) assert.ok(pages.how.includes(`id="${id}"`), `how it works: #${id}`);
    assert.ok(pages.privacy.includes('Device report') && pages.privacy.includes('multicast-dns') && pages.privacy.includes('node-hid') && pages.privacy.includes('koffi'), 'privacy: Phase 5 report and dependencies');
    assert.ok(pages.privacy.includes('Never a network address, a token'), 'privacy: no addresses or tokens in the report');
    assert.ok(pages.faq.includes('id="kick-vods"') && pages.faq.includes('id="clips"') && pages.faq.includes('id="antivirus"'), 'faq: Kick VODs, clips, antivirus');
    for (const c of CATEGORIES) assert.ok(pages.data.includes(`id="${c.id}"`), `data: section ${c.id}`);
    assert.ok(pages.data.includes('No automatic deletion'), 'data: undefined retention is said honestly');
    for (const d of LEGAL_DOCS) assert.ok(pages.hub.includes(`href="${d.href}"`), `hub: ${d.title}`);
});

test('the legal documents cover the stream bot, Studio and song requests, keep the cap and Disputes, and say AGPL', () => {
    const terms = render('terms-tailwind', { user: null });
    const privacy = render('privacy-tailwind', { user: null });
    const eula = render('eula-tailwind', { user: null });
    for (const [name, html] of [['terms', terms], ['privacy', privacy], ['eula', eula]]) {
        assert.match(html, /Last updated (November (19|20|21|22|23)|December (1|8|10|20|29|30|31)), 2026/, `${name}: last updated`);   // terms: December 29 (linked Spotify accounts); privacy and /legal/data: December 20 (viewer opt-out)
        assert.ok(html.includes('id="changelog"'), `${name}: changelog`);
        assert.ok(!/\bMIT\b/.test(html), `${name}: no MIT wording`);
    }
    for (const id of ['stream-bot-studio-and-song-requests', 'copyright-complaints', 'age-requirements', 'disputes', 'limitation-of-liability']) assert.ok(terms.includes(`id="${id}"`), `terms: #${id}`);
    assert.ok(terms.includes('$100 USD') && eula.includes('$100 USD'), 'the $100 cap stays');
    assert.ok(terms.includes('best effort'), 'terms: VOD protection is best effort');
    for (const id of ['open-source-and-this-agreement', 'certifried-studio', 'streaming-content-and-copyright', 'third-party-services', 'age']) assert.ok(eula.includes(`id="${id}"`), `eula: #${id}`);
    assert.ok(eula.includes('GNU AGPL-3.0-or-later') && eula.includes('/terms#disputes'), 'eula: AGPL and Disputes');
    assert.ok(!/reverse engineer, decompile/.test(eula), 'eula: no restriction the AGPL does not allow');
    for (const id of ['stream-bot-data', 'viewer-data', 'song-requests', 'certifried-studio']) assert.ok(privacy.includes(`id="${id}"`), `privacy: #${id}`);
    assert.ok(privacy.includes('Cloudflare'), 'privacy: Cloudflare named');
});
