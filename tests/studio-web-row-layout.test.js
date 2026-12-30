import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanTtsPlus, TTS2_LIMITS, WHO_LABEL, APPROVAL_LABEL } from '../core/stream-bot/tts/settings.js';
import { openPage, ROOT } from './fixtures/page-script.js';

/*
 * The settings rows of Studio Web. Several controls in one row stood in a column, each button in the middle of its own line, because the
 * kit's rule for a row's controls beat the page's own; the buttons below a card had no style on most pages; the speech queue had no card.
 * Checked on the styles and views; the pages themselves were looked at in a browser, at desktop and phone width.
 */
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const css = read('dashboard/public/css/studio-web.css');
const classes = (sel) => (sel.match(/\.[\w-]+/g) || []).length;
const views = fs.readdirSync(path.join(ROOT, 'dashboard/views')).filter((f) => /^studio-web.*\.ejs$/.test(f)).map((f) => [f, read(`dashboard/views/${f}`)]);

test('several controls in one row stand side by side: the page\'s rule outweighs the kit\'s column', () => {
    const kit = read('dashboard/public/css/cf-settings.css').match(/(\.cf-rows \.cf-row-control) \{[^}]*flex-direction: column/);
    const own = css.match(/(\.cf-rows \.cf-row-control\.sw-inline-tools) \{[^}]*flex-flow: row wrap/);
    assert.ok(kit && own && classes(own[1]) > classes(kit[1]));
    assert.match(css, /@media \(max-width: 640px\) \{ \.cf-rows \.cf-row--switch:has\(> \.sw-inline-tools\) \{ grid-template-columns: minmax\(0, 1fr\)/, 'on a phone a switch with a field goes below its text');
    assert.ok(views.filter(([, v]) => v.includes('cf-row-control sw-inline-tools')).length >= 12, 'the pages it is for');
});

test('the buttons below a card are styled in the sheet that every page with such buttons loads, and only there', () => {
    const rule = '.sw-page .cf-section > .cf-section-foot';
    assert.ok(css.includes(rule));
    const others = fs.readdirSync(path.join(ROOT, 'dashboard/public/css')).filter((f) => f.endsWith('.css') && f !== 'studio-web.css' && read(`dashboard/public/css/${f}`).includes(rule));
    assert.deepEqual(others, []);
    const pages = views.filter(([, v]) => v.includes('cf-section-foot') && /studio-web-page-open|sw-page/.test(v));
    assert.ok(pages.length >= 15);
    assert.deepEqual(pages.filter(([, v]) => !v.includes('/css/studio-web.css')).map(([f]) => f), []);
});

test('text to speech: what waits is drawn in cards, with its source once', async () => {
    const say = (id, name, o) => ({ id, source: 'chat', platform: 'twitch', user: { name }, display: 'hello', cost: 0, payment: 'free', ...o });
    const page = await openPage({
        view: 'studio-web-tts', locals: { extUrl: 'https://example.com/extension', limits: TTS2_LIMITS, who: WHO_LABEL, approval: APPROVAL_LABEL }, scripts: ['studio-web/common.js', 'studio-web/tts.js'],
        prepare: (document) => { for (const c of document.querySelectorAll('canvas')) c.getContext = () => ({ fillRect() {}, fillText() {} }); },   // the pictures for the panels
        routes: {
            'GET /stream/bot/api/tts': {
                ok: true, settings: cleanTtsPlus({ enabled: true }, {}).value, voices: [], sounds: [], conflicts: [], permissions: {}, volume: 80, mediaPage: { open: 1, settingsHref: '/x' },
                queue: { review: [say('t1', 'Wren', { cost: 100, payment: 'points' })], waiting: [say('t2', 'Pip', { source: 'points', payment: 'channel_points' })], recent: [] },
            },
            'GET /stream/bot/api/tts/viewers': { ok: true, tablesReady: true, viewers: [] }, 'GET /stream/bot/api/rewards': { ok: true },
        },
    });
    for (const id of ['tts-review', 'tts-waiting', 'tts-recent']) assert.equal(page.$(`#${id}`).classList.contains('cf-rows'), true, id);
    assert.deepEqual([page.text('#tts-review .cf-row-label'), page.text('#tts-waiting .cf-row-label')], ['Wren · chat · 100 points held', 'Pip · channel points']);
    assert.deepEqual(page.$$('#tts-review button').map((b) => b.textContent), ['Approve', 'Turn down']);
});
