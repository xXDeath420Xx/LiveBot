import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { dialogStandIn } from './fixtures/dialog.js';

/*
 * A greeting card (dashboard/views/birthday-card.ejs and its three layouts) without a mouse: the page's own scripts run on the
 * rendered page in a small DOM. Attributes such as onkeydown are not run by that DOM, so the function they name is called.
 * Elements are compared with ===: assert.equal would print the whole document when it fails.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const engine = createViewEngine({ viewsDir: path.join(root, 'dashboard/views'), cache: false });
const sig = (id, o = {}) => ({ id, signer_username: 'Juniper', message: 'Well done', likes: 0, created_at: new Date('2026-12-01T10:00:00Z'), page_number: 1, ...o });

function open({ card = {}, signatures = [], user = { id: '100000000000000009', username: 'rowan' }, fetch = async () => ({ ok: true, json: async () => ({ success: true }) }) } = {}) {
    const html = engine.renderFile(path.join(root, 'dashboard/views/birthday-card.ejs'), {
        user, csrfToken: 't', uiTheme: 'dark', uiStyle: 'cards', uiDensity: 'comfortable', signatures, alreadySigned: false, userLikes: [], repliesMap: {}, canModerate: false,
        card: { id: 7, card_name: 'For Hazel', username: 'Hazel', card_type: 'board', slug: 'for-hazel', share_token: 'demo', is_posted: 0, is_frozen: 0, ...card },
    });
    const dom = parseHTML(html), { document } = dom;
    let active = document.body;
    Object.defineProperty(document, 'activeElement', { get: () => active });
    dom.HTMLElement.prototype.focus = function () { active = this; };
    // A window of its own: linkedom's writes through to Node's globals.
    const window = {
        document, fetch, URLSearchParams, console, setTimeout: () => 0, setInterval: () => 0, clearInterval: () => {}, addEventListener: () => {}, CFDialog: dialogStandIn(),
        Event: dom.Event, getComputedStyle: () => ({ display: 'none' }), location: { href: '', search: '', pathname: '/card/for-hazel' }, localStorage: { getItem: () => null, setItem: () => {} },
    };
    window.window = window;
    const ctx = vm.createContext(window);
    for (const s of document.querySelectorAll('script:not([src])')) if (!s.type || s.type === 'text/javascript') vm.runInContext(s.textContent, ctx);
    const key = (k, target = document.body) => { const e = Object.assign(new dom.Event('keydown', { bubbles: true, cancelable: true }), { key: k }); target.dispatchEvent(e); return e; };
    return { document, window, ctx, key, Event: dom.Event, active: () => active };
}
const settle = () => new Promise((r) => setTimeout(r, 5));

test('a video in a note starts with Enter or the space bar, and the focus goes on into the player', () => {
    for (const card_type of ['board', 'greeting_card', 'one_person']) {
        for (const k of ['Enter', ' ']) {
            const p = open({ card: { card_type }, signatures: [sig(1, { video: { embedUrl: 'https://www.youtube.com/embed/x', thumbnailUrl: '/t.png' } })] });
            const v = p.document.querySelector('.sig-video');
            assert.deepEqual([v.getAttribute('role'), v.getAttribute('tabindex'), v.getAttribute('aria-label'), v.getAttribute('onkeydown')], ['button', '0', 'Play the video from Juniper', 'playVideoKey(event, this)'], card_type);
            p.ctx.playVideoKey({ key: 'x', target: v, preventDefault() {} }, v);
            assert.ok(!v.querySelector('iframe'), 'another key does nothing');
            p.ctx.playVideoKey({ key: k, target: v, preventDefault() {} }, v);
            assert.ok(p.active() === v.querySelector('iframe'), 'the focus is in the player');
            assert.equal(v.getAttribute('role'), null, 'a player is no longer a button');
        }
    }
});

test('the music bar moves with the arrow keys, Home and End', async () => {
    const p = open({ card: { background_music_url: 'https://youtu.be/abcdefghijk' }, fetch: async () => ({ ok: true, json: async () => ({}) }) });
    const bar = p.document.getElementById('music-seek'), audio = p.document.getElementById('bg-music');
    assert.deepEqual([bar.getAttribute('role'), bar.getAttribute('tabindex'), bar.getAttribute('onkeydown')], ['slider', '0', 'seekMusicKey(event)']);
    let stopped = 0; const press = (k) => p.window.seekMusicKey({ key: k, preventDefault() { stopped++; } });
    Object.assign(audio, { duration: 200, currentTime: 60 });
    press('ArrowRight'); assert.equal(audio.currentTime, 65);
    press('ArrowLeft'); press('ArrowLeft'); assert.equal(audio.currentTime, 55);
    press('End'); assert.equal(audio.currentTime, 199); press('ArrowRight'); assert.equal(audio.currentTime, 200, 'never past the end');
    press('Home'); assert.equal(audio.currentTime, 0); press('ArrowLeft'); assert.equal(audio.currentTime, 0);
    const before = stopped; press('Tab'); assert.equal(stopped, before, 'other keys are left alone');
    audio.currentTime = 50; audio.dispatchEvent(new p.Event('timeupdate'));
    assert.deepEqual([bar.getAttribute('aria-valuetext'), p.document.getElementById('music-time').textContent, p.document.getElementById('music-progress').style.width], ['0:50 of 3:20', '0:50 / 3:20', '25%'], 'the bar and the time follow the song');
});

test('in a card with pages the arrow keys turn them, but not while somebody types', () => {
    const p = open({ card: { card_type: 'greeting_card' }, signatures: [sig(1), sig(2, { page_number: 2 })] });
    const label = () => p.document.getElementById('gc-label').textContent;
    const field = p.document.getElementById('sign-message');
    assert.equal(p.key('ArrowRight', field).defaultPrevented, false, 'the cursor in the text moves');
    assert.equal(label(), 'Cover');
    assert.equal(p.key('ArrowRight').defaultPrevented, true);
    assert.match(label(), /^Page 1 of/);
});

test('Like and Reply work in every layout and say what they are', async () => {
    for (const card_type of ['board', 'greeting_card']) {
        const p = open({ card: { card_type }, signatures: [sig(1, { likes: 2 })] });
        const like = [...p.document.querySelectorAll('button')].find((b) => (b.getAttribute('onclick') || '').startsWith('toggleLike'));
        assert.match(like.textContent.replace(/\s+/g, ' '), /Like\. Likes: 2/, card_type);
        p.ctx.toggleLike(like, 1); await settle();
        assert.deepEqual([like.querySelector('.like-count').textContent, like.getAttribute('aria-pressed')], ['3', 'true'], card_type);
        const reply = [...p.document.querySelectorAll('button')].find((b) => (b.getAttribute('onclick') || '').startsWith('toggleReply'));
        p.ctx.toggleReply(1, reply);
        assert.ok(p.active() === p.document.getElementById('reply-input-1'), `${card_type}: the focus is in the reply`);
        assert.equal(reply.getAttribute('aria-expanded'), 'true');
    }
});

test('an open window keeps the Tab key inside and gives the focus back', () => {
    const p = open({ signatures: [sig(1), sig(2)] });
    const start = p.document.getElementById('view-slideshow'), overlay = p.document.getElementById('slideshow-overlay');
    start.focus(); p.window.startSlideshow();
    const close = overlay.querySelector('.slideshow-close'), buttons = [...overlay.querySelectorAll('button')];
    assert.ok(p.active() === close, 'the focus starts on Close');
    buttons.at(-1).focus(); p.key('Tab', buttons.at(-1)); assert.ok(p.active() === close, 'from the last button to the first');
    const pause = p.document.getElementById('autoplay-btn');
    assert.equal(p.key(' ', pause).defaultPrevented, false, 'the space bar presses the button that has the focus');
    assert.equal(p.key(' ').defaultPrevented, true, 'and elsewhere shows the next message');
    p.window.toggleAutoplay(); assert.equal(pause.getAttribute('aria-label'), 'Play');
    p.window.stopSlideshow(); assert.ok(p.active() === start, 'back where it was');
});
