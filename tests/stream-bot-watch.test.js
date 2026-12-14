import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanWatch, WATCH_DEFAULTS } from '../core/stream-bot/watch/settings.js';
import { createWatchStore, isJpeg, watchDir, NORMAL } from '../core/stream-bot/watch/frames.js';
import { watchActionDefs, registerWatchActions } from '../core/stream-bot/watch/steps.js';
import { OVERLAY_TYPES, defaultConfig, validateConfig } from '../core/stream-bot/overlays/config.js';
import * as actionsMod from '../core/stream-bot/actions.js';

/*
 * Game watcher (2026-12-13, Member72's R.E.P.O. cart-hit counter): the overlay type's settings, the pictures kept on disk (the last
 * 30 s, one ordinary-play picture a minute, examples saved by a step), the "save the last seconds as examples" step, and the
 * wiring (the frame route, the OBS WebSocket CSP exception, CSRF, the pages). A temporary folder and a fake clock: nothing touches
 * real media, OBS or Discord.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const jpeg = (n = 200, fill = 1) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, fill)]);

test('settings: the area always fits, numbers are clamped, the password is never a setting', () => {
    assert.deepEqual(cleanWatch({}), WATCH_DEFAULTS());
    assert.deepEqual(cleanWatch({ source: ' Game\u0007 Capture ', x: 60, y: '10', w: 80, h: 200, everyMs: 50, width: 9999, obsPort: 'x' }),
        { source: 'Game Capture', x: 60, y: 10, w: 40, h: 90, everyMs: 500, width: 640, obsPort: 4455, detect: false, threshold: 0.05, cooldownSec: 8 });
    assert.deepEqual([cleanWatch({ detect: true, threshold: 2, cooldownSec: 0 }).detect, cleanWatch({ threshold: 2 }).threshold, cleanWatch({ cooldownSec: 0 }).cooldownSec], [true, 0.3, 2]);
    const t = OVERLAY_TYPES.find((o) => o.type === 'watch');
    assert.ok(t && t.capabilities.length === 0 && t.audio === false);
    assert.deepEqual(defaultConfig('watch'), WATCH_DEFAULTS());
    const v = validateConfig('watch', { source: 'Game Capture', obsPassword: 'secret', x: 0, y: 70, w: 100, h: 30 });
    assert.ok(v.ok, v.errors.join(' '));
    assert.equal(v.value.obsPassword, undefined, 'a password sent by mistake is dropped, never stored');
    assert.equal(v.value.h, 30);
});

test('pictures: JPEG only, the last 30 s kept, one ordinary-play picture a minute', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbw-'));
    try {
        let clock = 1_800_000_000_000;
        const store = createWatchStore({ dir, now: () => clock });
        assert.equal(isJpeg(jpeg()), true);
        assert.deepEqual(await store.addFrame(7, Buffer.from('GIF89a' + 'x'.repeat(200))), { ok: false, error: 'bad_frame' });
        assert.deepEqual(await store.addFrame(7, jpeg(400 * 1024)), { ok: false, error: 'bad_frame' });
        for (let i = 0; i < 45; i++) { await store.addFrame(7, jpeg()); clock += 1000; }
        const recent = fs.readdirSync(path.join(watchDir(7, dir), 'recent'));
        assert.ok(recent.length >= 30 && recent.length <= 32, `kept ${recent.length}`);
        const s = await store.summary(7);
        assert.equal(s.labels[NORMAL], 1, 'one ordinary-play picture in 45 s');
        assert.equal(s.lastFrameAt, clock - 1000);
        clock += 20_000;
        await store.addFrame(7, jpeg());
        assert.equal((await store.summary(7)).labels[NORMAL], 2, 'a minute later, another');
        assert.throws(() => watchDir('../etc', dir));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('examples: the last N seconds are saved under the moment\'s name; ordinary-play pictures from then are dropped; limits hold', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbw-'));
    try {
        let clock = 1_800_000_000_000;
        const store = createWatchStore({ dir, now: () => clock, limits: { files: 8 } });
        assert.deepEqual(await store.saveExamples(7, 'cart_hit', 4), { ok: false, error: 'no_frames' });
        for (let i = 0; i < 10; i++) { await store.addFrame(7, jpeg()); clock += 1000; }
        clock -= 1000;
        assert.equal((await store.summary(7)).labels[NORMAL], 1, 'the first picture was kept as ordinary play');
        const r = await store.saveExamples(7, 'Cart_Hit', 4);
        assert.deepEqual(r, { ok: true, saved: 5 }, 'now and the 4 seconds before');
        let s = await store.summary(7);
        assert.equal(s.labels.cart_hit, 5);
        assert.equal(s.labels[NORMAL] || 0, 0, 'the ordinary-play picture from 9 s before is dropped (it may show the hit)');
        for (const bad of ['', 'cart hit', '_normal', 'x'.repeat(33)]) assert.deepEqual(await store.saveExamples(7, bad, 4), { ok: false, error: 'bad_label' }, bad);
        const more = await store.saveExamples(7, 'cart_hit', 10);
        assert.equal(more.saved, 3, 'the 5 already saved are not copied twice; stops at the 8-picture limit');
        assert.equal((await store.summary(7)).labels.cart_hit, 8);
        assert.deepEqual(await store.saveExamples(7, 'cart_hit', 3), { ok: false, error: 'full' });
        assert.equal(await store.removeLabel(7, 'cart_hit'), true);
        s = await store.summary(7);
        assert.equal(s.labels.cart_hit, undefined);
        assert.equal(await store.removeLabel(7, '../x'), false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the step: a moment name, 1-10 seconds, a dry run saves nothing, a closed watcher is explained', async () => {
    registerWatchActions(actionsMod, { store: { saveExamples: async () => ({ ok: true, saved: 0 }) } });
    const v = actionsMod.validateActions([{ type: 'watch.example', label: 'Cart_Hit', seconds: 40 }]);
    assert.ok(v.ok, v.errors.join(' '));
    assert.deepEqual({ label: v.value[0].label, seconds: v.value[0].seconds }, { label: 'cart_hit', seconds: 10 });
    assert.equal(actionsMod.validateActions([{ type: 'watch.example', label: 'cart hit!' }]).ok, false);
    const calls = [];
    const [def] = watchActionDefs({ store: { saveExamples: async (...a) => { calls.push(a); return a[1] === 'cart_hit' ? { ok: true, saved: 5 } : { ok: false, error: 'no_frames' }; } } });
    assert.equal((await def.execute({ label: 'cart_hit', seconds: 4 }, { profile: { id: 1637 }, dryRun: true })).status, 'dry');
    assert.equal(calls.length, 0);
    assert.deepEqual(await def.execute({ label: 'cart_hit', seconds: 4 }, { profile: { id: 1637 } }), { status: 'ok', detail: 'saved 5 pictures as cart_hit' });
    assert.deepEqual(calls[0], [1637, 'cart_hit', 4]);
    assert.match((await def.execute({ label: 'other', seconds: 4 }, { profile: { id: 1637 } })).detail, /Game watcher open in OBS/);
});

test('wired: the frame route (watch only), the OBS socket CSP on its page, CSRF, the scripts, no password stored', () => {
    const route = read('dashboard/routes/stream-bot-overlays.js');
    assert.match(route, /router\.post\('\/stream\/bot\/overlay\/:type\/:key\/frame', skipOther, frameLimiter/);
    assert.match(route, /if \(req\.params\.type !== 'watch'\) return res\.status\(404\)/);
    assert.match(route, /if \(t === 'watch'\) allowObsSocket\(res\);/);
    assert.match(route, /connect-src ws:\/\/127\.0\.0\.1:\* ws:\/\/localhost:\* /);
    assert.ok(read('dashboard/server.js').includes("'/stream/bot/overlay/watch/'"), 'CSRF exempt like every overlay (the key is the credential)');
    assert.ok(read('dashboard/views/stream-bot/overlay.ejs').includes("type === 'watch'"));
    const page = read('dashboard/public/js/stream-bot-overlay-watch.js');
    assert.match(page, /credentials: 'omit'/);
    assert.match(page, /location\.hash/);
    assert.ok(!/fetch\([^)]*password/.test(page), 'the password is never sent with a picture');
    const form = read('dashboard/views/stream-bot/_watch-overlay-settings.ejs');
    assert.ok(form.includes('id="sbw-pw"') && !/id="sbw-pw"[^>]*data-cfg/.test(form), 'the password field is not a saved setting');
});

// ── the detector (2026-12-14) ──────────────────────────────────────────────────────────────────────────────────────────────
import { scoreFrame, createGameWatchDetector, DETECT } from '../core/stream-bot/watch/detector.js';
import { GAME_MOMENT } from '../core/stream-bot/watch/index.js';

const unit = (...v) => { const n = Math.hypot(...v); return Float32Array.from(v, (x) => x / n); };
// A fake fingerprint: the picture's fill byte picks a direction (1 ordinary play, 2 a cart hit, 3 something else).
const fakeEmbedder = { embeds: 0, async embed(buf) { this.embeds++; const f = buf[10]; return f === 2 ? unit(0.1, 1, 0) : f === 3 ? unit(0, 0, 1) : unit(1, 0.1, 0); } };

test('scoring: closer to the moment\'s examples than to ordinary play; too few examples score nothing', () => {
    const bank = { normals: Array(10).fill(unit(1, 0.1, 0)), labels: { cart_hit: Array(8).fill(unit(0.1, 1, 0)), rare: Array(3).fill(unit(0, 0, 1)) } };
    const [hit] = scoreFrame(unit(0.1, 1, 0), bank);
    assert.equal(hit.label, 'cart_hit');
    assert.ok(hit.margin > 0.5);
    assert.ok(scoreFrame(unit(1, 0.1, 0), bank)[0].margin < 0, 'ordinary play is closer to ordinary play');
    assert.ok(!scoreFrame(unit(0, 0, 1), bank).some((s) => s.label === 'rare'), `fewer than ${DETECT.minPositives} examples: not scored`);
    assert.deepEqual(scoreFrame(unit(0.1, 1, 0), { normals: [], labels: bank.labels }), []);
});

test('live: shadow mode only notes a moment; counting raises it once per cooldown; stale or repeated pictures are skipped', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbw-'));
    try {
        let clock = 1_800_000_000_000;
        const w = path.join(watchDir(9, dir));
        const put = (sub, n, fill) => { fs.mkdirSync(path.join(w, sub), { recursive: true }); fs.writeFileSync(path.join(w, sub, `${clock - 100000 + n}-1.jpg`), jpeg(200, fill)); };
        for (let i = 0; i < 10; i++) put('examples/_normal', i, 1);
        for (let i = 0; i < 8; i++) put('examples/cart_hit', 100 + i, 2);
        let settings = { detect: false, threshold: 0.05, cooldownSec: 8 };
        const raised = [];
        const det = createGameWatchDetector({ dir, embedder: fakeEmbedder, settingsFor: async (pid) => (pid === 9 ? settings : null), onMoment: async (pid, m) => { raised.push([pid, m]); }, now: () => clock });
        const frame = (fill) => { fs.mkdirSync(path.join(w, 'recent'), { recursive: true }); fs.writeFileSync(path.join(w, 'recent', `${clock}-1.jpg`), jpeg(200, fill)); };
        const log = () => (fs.existsSync(path.join(w, 'detections.jsonl')) ? fs.readFileSync(path.join(w, 'detections.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

        frame(1); await det.tick();
        assert.deepEqual(log(), [], 'ordinary play: nothing');
        clock += 1000; frame(2); await det.tick();
        assert.deepEqual(log().map((d) => [d.label, d.counted]), [['cart_hit', false]], 'shadow mode notes it');
        assert.deepEqual(raised.map(([, m]) => m.counted), [false], 'shadow mode raises it as a guess (an automation may say it; nothing counts)');
        const embeds = fakeEmbedder.embeds;
        await det.tick();
        assert.equal(fakeEmbedder.embeds, embeds, 'the same picture is not looked at twice');

        settings = { ...settings, detect: true };
        clock += 3000; frame(2); await det.tick();
        assert.equal(raised.length, 1, 'within the 8 s cooldown');
        clock += 6000; frame(2); await det.tick();
        assert.equal(raised.length, 2);
        assert.equal(raised[1][0], 9);
        assert.deepEqual([raised[1][1].label, raised[1][1].counted], ['cart_hit', true]);
        assert.equal(log().at(-1).counted, true);

        clock += 20000; await det.tick();
        assert.equal(raised.length, 2, 'no new picture for 20 s (the watcher stopped): nothing');
        const s = await createWatchStore({ dir, now: () => clock }).summary(9);
        assert.deepEqual({ day: s.seen.cart_hit.day, counted: s.seen.cart_hit.counted }, { day: 2, counted: 1 }, 'the editor\'s "spotted" line');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('look-alikes: a fall or a monster saved as not_cart_hit stops a cart-hit match, and is never a moment itself', () => {
    const cart = unit(0.1, 1, 0.2), fall = unit(0.1, 1, -0.6);   // both "knocked over", but different
    const base = { normals: Array(10).fill(unit(1, 0, 0)), labels: { cart_hit: Array(8).fill(cart) } };
    assert.ok(scoreFrame(fall, base)[0].margin > 0.3, 'without look-alikes a fall looks like a cart hit');
    const taught = { ...base, labels: { ...base.labels, not_cart_hit: Array(5).fill(fall) } };
    assert.ok(scoreFrame(fall, taught)[0].margin < 0, 'taught: a fall is closer to its look-alikes');
    assert.ok(scoreFrame(cart, taught)[0].margin > 0.05, 'a real cart hit still matches');
    assert.deepEqual(scoreFrame(fall, taught).map((x) => x.label), ['cart_hit'], 'not_cart_hit is never a moment');
});

test('the trigger: an optional moment name; wired into the stream bot (bot process only)', () => {
    const counted = { metadata: { label: 'cart_hit', counted: true } }, guess = { metadata: { label: 'cart_hit', counted: false } };
    assert.deepEqual([GAME_MOMENT.match({}, counted), GAME_MOMENT.match({}, guess)], [true, false], 'by default only counted moments');
    assert.deepEqual([GAME_MOMENT.match({ when: 'guess' }, counted), GAME_MOMENT.match({ when: 'guess' }, guess)], [false, true]);
    assert.deepEqual([GAME_MOMENT.match({ when: 'any' }, counted), GAME_MOMENT.match({ when: 'any' }, guess)], [true, true]);
    assert.equal(GAME_MOMENT.match({ label: '' }, { metadata: { label: 'cart_hit' } }), true);
    assert.equal(GAME_MOMENT.match({ label: 'Cart_Hit ' }, { metadata: { label: 'cart_hit' } }), true);
    assert.equal(GAME_MOMENT.match({ label: 'win' }, { metadata: { label: 'cart_hit' } }), false);
    const sb = read('core/stream-bot/index.js');
    assert.match(sb, /box\.watch = await attachWatch\(box\);/);
    assert.match(sb, /sb\.watch\?\.start\(\);/);
    assert.ok(sb.indexOf('sb.watch?.start()') > sb.indexOf('export async function startStreamBot'), 'started with the runtime, never in the dashboard workers');
});
