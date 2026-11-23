import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import * as demo from '../scripts/site-shots/demo-data.mjs';
import { overlayDemo } from '../scripts/site-shots/stream-bot-overlays-demo.mjs';
import { validateConfig, defaultConfig, withDefaults, OVERLAY_TYPES, LAYOUT_LIMITS, ALERT_CODE_EXAMPLE } from '../core/stream-bot/overlays/config.js';
import { createOverlayService } from '../core/stream-bot/overlays/service.js';
import { frameDocument, alertCodeOf } from '../core/stream-bot/wave4b/widgets.js';
import { WIDGET_CODE_LIMITS } from '../core/stream-bot/overlays/types-wave4b.js';

/*
 * Studio Web hub, Phase 2.3 and 2.4 (2026-11-22): the alert editor and the layout editor, without a database.
 *   layout       validation (inside the canvas, at most 16 boxes, only the profile's own overlays, never another layout), defaults
 *   alert code   general.code: the Custom widget's limits, defaults, never sent to the overlay page itself, only to the frame
 *   service      previewAlert builds from UNSAVED settings with nothing read aloud; replayAlert reaches open alert boxes only,
 *                nothing counted (goals untouched), and says why when nothing was shown
 *   frame        the frame's bootstrap turns media/<id> into this overlay's own media address and nothing else
 *   pages        the editor inside the hub (menu instead of tabs, Preview buttons, code section, layout canvas) in Dark,
 *                Light and Sand; one h1, unique ids, every label has a control; the layout OBS page and the scripts
 * Assertions on rendered pages are booleans (a failing assert.match on a whole page makes node's diff spin).
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
const common = (theme) => ({
    user: demo.user, uiTheme: theme, uiStyle: 'cards', uiDensity: 'comfortable',
    userPrefs: { pinnedPages: [], recentPages: [], siteStyle: 'cards', theme, dashboardLayout: 'grid', density: 'comfortable' },
    csrfToken: 'stream-bot-test', clientId: demo.BOT_ID,
});
const render = (template, locals, theme = 'dark') => engine.renderFile(path.join(views, `${template}.ejs`), { ...common(theme), ...locals, settings: locals.settings ?? {}, _locals: {} });
let D;
test.before(async () => { D = await overlayDemo({ root }); });

function wellFormed(html, label) {
    const h1 = html.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/g) || [];
    assert.equal(h1.length, 1, `${label}: one h1`);
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), [], `${label}: ids are unique`);
    for (const m of html.matchAll(/<label\b[^>]*\bfor="([^"]+)"/g)) assert.ok(ids.includes(m[1]), `${label}: label for="${m[1]}" has a control`);
    assert.ok(!/localhost/i.test(html), `${label}: no localhost`);
}

// ── layout ──

test('layout: boxes stay inside the 1920×1080 canvas, point only at the profile\'s own overlays, at most 16', () => {
    assert.ok(OVERLAY_TYPES.some((t) => t.type === 'layout' && t.sourceName === 'CertiFried Layout'));
    assert.deepEqual(defaultConfig('layout'), { items: [] });
    const ids = { overlayIds: new Set([3, 4]) };
    const ok = validateConfig('layout', { items: [{ overlayId: 3, x: 1900, y: -20, w: 300, h: 5000, pos: 'top-left' }, { overlayId: '4', x: 10, y: 20, w: 30, h: 40, pos: 'nowhere' }] }, ids);
    assert.equal(ok.ok, true, ok.errors.join(' '));
    assert.deepEqual(ok.value.items[0], { overlayId: 3, w: 300, h: 1080, x: 1620, y: 0, pos: 'top-left' }, 'moved back inside, height capped');
    assert.deepEqual(ok.value.items[1], { overlayId: 4, w: LAYOUT_LIMITS.min, h: 40, x: 10, y: 20, pos: 'center' }, 'a minimum size, an unknown place falls back to centre');
    const gone = validateConfig('layout', { items: [{ overlayId: 9, x: 0, y: 0, w: 100, h: 100 }] }, ids);
    assert.equal(gone.ok, false);
    assert.ok(gone.errors.some((e) => /no longer exists/.test(e)));
    assert.equal(gone.value.items.length, 0);
    const none = validateConfig('layout', { items: [{ x: 0 }] }, ids);
    assert.ok(none.errors.some((e) => /choose an overlay/.test(e)));
    const many = validateConfig('layout', { items: Array.from({ length: 20 }, () => ({ overlayId: 3, w: 100, h: 100 })) }, ids);
    assert.equal(many.ok, false);
    assert.equal(many.value.items.length, LAYOUT_LIMITS.items);
    // a stored row (no id list): only the shape is checked
    assert.equal(withDefaults('layout', { items: [{ overlayId: 77, w: 100, h: 100 }] }).items[0].overlayId, 77);
    assert.deepEqual(withDefaults('layout', { items: 'junk' }).items, []);
});

test('layoutChoices never offers a layout (no nesting) or the layout itself', async () => {
    const { layoutChoices } = await import('../dashboard/routes/stream-bot-overlays.js');
    const list = [{ id: 1, type: 'alerts', name: 'Alerts' }, { id: 2, type: 'layout', name: 'Other layout' }, { id: 3, type: 'goal', name: 'Goal' }];
    assert.deepEqual(layoutChoices(list, 3).map((x) => x.id), [1]);
    assert.equal(layoutChoices(list)[0].typeLabel, 'Alert box');
});

// ── the alert box's own code ──

test('alert code: off by default with the example, the Custom widget limits, and a clean round trip', () => {
    const d = defaultConfig('alerts').general.code;
    assert.equal(d.enabled, false);
    assert.equal(d.html, ALERT_CODE_EXAMPLE.html);
    assert.match(d.js, /CertiFried\.on\('alert'/);
    const v = validateConfig('alerts', { general: { code: { enabled: true, html: '<p id="x"></p>', css: 'p{}', js: 'CertiFried.on("alert",function(){})' } } });
    assert.equal(v.ok, true);
    assert.deepEqual(v.value.general.code, { enabled: true, html: '<p id="x"></p>', css: 'p{}', js: 'CertiFried.on("alert",function(){})' });
    const big = validateConfig('alerts', { general: { code: { enabled: true, js: 'x'.repeat(WIDGET_CODE_LIMITS.js + 5) } } });
    assert.equal(big.ok, false);
    assert.ok(big.errors.some((e) => /JS is longer than/.test(e)));
    assert.equal(big.value.general.code.js.length, WIDGET_CODE_LIMITS.js);
    const junk = validateConfig('alerts', { general: { code: { enabled: 'true', html: 'a\u0000b' } } });
    assert.equal(junk.value.general.code.html, 'ab', 'control characters dropped');
    assert.deepEqual(alertCodeOf(junk.value), { html: 'ab', css: ALERT_CODE_EXAMPLE.css, js: ALERT_CODE_EXAMPLE.js });
    assert.equal(alertCodeOf(defaultConfig('alerts')), null, 'off: no code is served');
});

test('the overlay page never receives the code itself; the frame does, and maps media/<id> to its own media address only', () => {
    const svc = createOverlayService({ store: {}, ostore: {}, timers: false });
    const cfg = validateConfig('alerts', { general: { code: { enabled: true, html: '<b>secret-html</b>', js: 'var secretJs=1' } } }).value;
    const page = svc.pageConfig({ id: 5, type: 'alerts', profileId: 1, config: cfg });
    assert.deepEqual(page.config.general.code, { enabled: true });
    assert.ok(!JSON.stringify(page).includes('secret-html') && !JSON.stringify(page).includes('secretJs'));
    assert.equal(page.config.alerts, undefined);
    const base = 'https://certifriedmultitool.com/stream/bot/widget-media/5/' + 'A'.repeat(43) + '/';
    const doc = frameDocument(alertCodeOf(cfg), { mediaBase: base, hostOrigins: ['https://certifriedmultitool.com'] });
    assert.ok(doc.includes('<b>secret-html</b>') && doc.includes('var secretJs=1'));
    // run the frame's bootstrap with a fake window and feed it an alert from its parent
    const boot = doc.match(/<script>([\s\S]*?)<\/script>/)[1];
    const listeners = {};
    const parent = { postMessage() {} };
    const win = { addEventListener: (t, fn) => { listeners[t] = fn; }, parent };
    const ctx = { window: win, setTimeout, Object, String, Array, JSON };
    win.window = win;
    vm.createContext(ctx);
    vm.runInContext(boot, ctx);
    const got = [];
    ctx.window.CertiFried.on('alert', (a) => got.push(a));
    const send = (alert) => listeners.message({ source: parent, origin: 'https://certifriedmultitool.com', data: { cf: 1, kind: 'alert', alert } });
    send({ title: 'A', media: { kind: 'image', src: 'media/0f1e2d3c4b5a6978' } });
    send({ title: 'B', media: { kind: 'image', src: 'https://evil.example/x.png' } });
    listeners.message({ source: {}, origin: 'https://certifriedmultitool.com', data: { cf: 1, kind: 'alert', alert: { title: 'not from the parent' } } });
    assert.deepEqual(got.map((a) => a.title), ['A', 'B']);
    assert.equal(got[0].media.src, `${base}media/0f1e2d3c4b5a6978`);
    assert.equal(got[1].media.src, '', 'anything else is dropped');
});

// ── preview and replay ──

function service() {
    const sent = [];
    const ostore = { touch: async () => {}, list: async () => [], setState: async () => {} };
    const render = async (t, { ev }) => String(t).replace('{amount}', String(ev.amount)).replace('{user.name}', ev.user?.name || '');
    const svc = createOverlayService({ store: {}, ostore, timers: false, render, synthesize: async () => Buffer.from('wav') });
    const client = (preview) => ({ preview, send: (event, data) => sent.push({ event, data }), close() {} });
    return { svc, sent, client };
}

test('previewAlert: the alert built from unsaved settings, with the look, and nothing read aloud', async () => {
    const { svc } = service();
    const o = { id: 8, type: 'alerts', profileId: 1, config: defaultConfig('alerts') };
    const cfg = validateConfig('alerts', { general: { textColor: '#ff0000', fontSize: 60 }, alerts: { cheer: { message: 'Unsaved {amount}!', tts: true, variations: [{ min: 1000, message: 'Big {amount}' }] } } }).value;
    const out = await svc.previewAlert(o, cfg, 'cheer', 1500);
    assert.equal(out.alert.title, 'Big 1500');
    assert.equal(out.alert.test, true);
    assert.equal(out.alert.tts, null, 'never read aloud from a preview');
    assert.equal(out.alert.variation, 0);
    assert.equal(out.general.textColor, '#ff0000');
    assert.match(out.general.fontCss, /Segoe/);
    assert.equal(out.general.code.enabled, false);
    assert.equal(await svc.previewAlert({ ...o, type: 'goal' }, cfg, 'cheer'), null);
    assert.equal(await svc.previewAlert(o, cfg, 'nope'), null);
});

test('replayAlert: the stored event again on the open alert boxes only, marked replay, goals untouched', async () => {
    const { svc, sent, client } = service();
    const alerts = { id: 21, type: 'alerts', profileId: 4, config: defaultConfig('alerts') };
    const other = { id: 22, type: 'alerts', profileId: 9, config: defaultConfig('alerts') };
    const ev = { id: 501, platform: 'twitch', type: 'cheer', user: { id: '1', name: 'MapleFan_88' }, amount: 300, metadata: {}, occurredAt: new Date() };
    assert.deepEqual(await svc.replayAlert(4, ev), { sent: 0, reason: 'not_open' }, 'no alert box open anywhere');
    await svc.attach(alerts, client(true), { preview: true });
    await svc.attach(other, client(true), { preview: true });
    sent.length = 0;
    const r = await svc.replayAlert(4, ev);
    assert.equal(r.sent, 1);
    const a = sent.filter((s) => s.event === 'alert');
    assert.equal(a.length, 1, 'only this profile');
    assert.equal(a[0].data.replay, true);
    assert.equal(a[0].data.key, 'cheer');
    assert.equal(a[0].data.amount, 300);
    // switched off: says so
    alerts.config = validateConfig('alerts', { alerts: { cheer: { enabled: false } } }).value;
    assert.deepEqual(await svc.replayAlert(4, ev), { sent: 0, reason: 'no_alert' });
    assert.deepEqual(await svc.replayAlert(4, null), { sent: 0, reason: 'no_event' });
});

// ── pages ──

test('the alert editor inside the Studio Web hub: the menu instead of the tabs, Preview and Test on every alert, the code section', () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const e = D.edit('alerts');
        const html = render(e.template, { ...e.locals, hub: 'alerts', codeExample: ALERT_CODE_EXAMPLE }, theme);
        wellFormed(html, `alerts/${theme}`);
        assert.ok(html.includes(`<html data-theme="${theme}"`));
        assert.ok(html.includes('<nav class="sw-nav" aria-label="Studio Web">'), 'hub menu');
        assert.ok(html.includes('href="/studio/web/alerts" aria-current="page">Alerts</a>'), 'Alerts is current');
        assert.ok(!html.includes('<nav class="sb-tabs"'), 'no stream bot tabs in the hub');
        assert.ok(html.includes('href="/studio/web/alerts">All alert boxes</a>'));
        const kinds = (html.match(/data-alert="/g) || []).length;
        assert.equal((html.match(/data-preview-alert="/g) || []).length, kinds, 'a Preview button on every alert');
        assert.ok(html.includes('data-cfg="general.code.enabled"') && html.includes('data-cfg="general.code.js"'));
        assert.ok(html.includes('id="sbo-code-example-data"'));
        assert.ok(html.includes('/js/studio-web/nav.js'));
    }
    // outside the hub nothing changes: the tabs, no menu
    const plain = render(D.edit('alerts').template, D.edit('alerts').locals);
    assert.ok(plain.includes('<nav class="sb-tabs" aria-label="Stream bot">') && !plain.includes('class="sw-nav"'));
});

test('the layout editor page: the canvas, the box fields with labels, the editor script; the layout OBS page draws frames', () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const e = D.edit('layout');
        const html = render(e.template, { ...e.locals, hub: 'layout' }, theme);
        wellFormed(html, `layout/${theme}`);
        assert.ok(html.includes('id="sbo-lay-canvas"') && html.includes('role="group"'));
        assert.ok(html.includes('/js/stream-bot-layout-editor.js'));
        assert.ok(html.includes('href="/studio/web/layout" aria-current="page">Layout editor</a>'));
    }
    const p = D.page('layout');
    const page = render(p.template, p.locals);
    assert.ok(!/https?:\/\//.test(page), 'the OBS page names no other site');
    const js = read('dashboard/public/js/stream-bot-overlay.js');
    assert.ok(js.includes("if (type === 'layout') { buildLayout(); return; }"));
    assert.ok(/CHILD_SRC = \/\^\\\/stream\\\/bot\\\/overlay\\\//.test(js), 'boxes load only this site\'s own overlay pages');
    assert.ok(js.includes("e.origin !== window.location.origin"), 'previews accept messages from their own origin only');
    for (const f of ['dashboard/public/js/stream-bot-layout-editor.js', 'dashboard/public/js/studio-web/live.js', 'dashboard/public/js/studio-web/lists.js']) {
        assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML|document\.write/.test(read(f)), `${f}: no markup from strings`);
    }
});

test('routes: the preview API needs a session and is rate limited; the hub editor paths share the overlay page handler', () => {
    const src = read('dashboard/routes/stream-bot-overlays.js');
    assert.ok(/router\.post\('\/stream\/bot\/api\/overlays\/:id\/preview-alert', needApi, previewLimiter,/.test(src));
    assert.ok(src.includes("router.get(['/stream/bot/overlays/:id', '/studio/web/alerts/:id', '/studio/web/layout/:id'], needPage,"));
    assert.ok(src.indexOf("'/stream/bot/api/overlays/:id/preview-alert'") < src.indexOf("router.put('/stream/bot/api/overlays/:id'"));
    assert.ok(read('dashboard/server.js').includes("'/stream/bot/overlay/layout/',"), 'the layout OBS page has its CSRF exemption like every type');
    const w = read('dashboard/routes/stream-bot-wave4b.js');
    assert.ok(w.includes("row.type === 'alerts' ? alertCodeOf(withDefaults('alerts', row.config))"), 'the frame route serves only switched-on alert code');
});
