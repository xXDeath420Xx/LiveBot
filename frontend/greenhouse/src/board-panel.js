// CertiFried leaderboard and "My card" in the Twitch panel (Wave H, gap #60). Built ONLY with
// `node frontend/greenhouse/build.mjs --panel --with-board` (entry src/panel-board-entry.js); the default panel build does not
// contain this file. Loyalty points and watch time only: no Bits product, no Twitch.ext.bits call, nothing to buy.
//
// Fetched URLs (Twitch guideline 2.12): https://certifriedmultitool.com/stream/bot/api/ext/board/config, .../leaders and .../me,
// with the panel's extension token (Authorization: Bearer). The own card needs the viewer to share their identity.
// Everything is built with createElement and text nodes (lib/dom.js h()); no HTML string is parsed.
import { h, fill } from './lib/dom.js';
import { SITE_ORIGIN } from './config.js';

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/;
const BOARD_API = `${LOOPBACK.test(location.hostname) ? location.origin : SITE_ORIGIN}/stream/bot/api/ext/board`;

let boardAuth = null;
const boardListeners = [];

// Catch the extension token as the game asks Twitch for it (the same wrapper pattern as the text to speech bar).
const boardExt = window.Twitch && window.Twitch.ext;
if (boardExt && typeof boardExt.onAuthorized === 'function') {
    const original = boardExt.onAuthorized.bind(boardExt);
    boardExt.onAuthorized = (cb) => original((auth) => {
        boardAuth = auth;
        for (const fn of boardListeners) fn(auth);
        cb(auth);
    });
}

async function boardCall(pathName) {
    if (!boardAuth || !boardAuth.token) return { ok: false, message: 'Twitch has not signed the panel in yet.' };
    try {
        const res = await fetch(`${BOARD_API}/${pathName}`, { headers: { Authorization: `Bearer ${boardAuth.token}` } });
        const data = await res.json().catch(() => ({}));
        return { ok: res.ok && data.ok !== false, ...data };
    } catch {
        return { ok: false, message: 'The connection failed. Try again.' };
    }
}

function watchText(minutes) {
    const m = Math.max(0, Math.round(Number(minutes) || 0));
    const hrs = Math.floor(m / 60);
    return hrs ? `${hrs.toLocaleString('en-US')}h ${m % 60}m` : `${m}m`;
}

function mountBoard() {
    const status = h('p', { class: 'brd-status', role: 'status', 'aria-live': 'polite' });
    const periodSel = h('select', { class: 'brd-select', 'aria-label': 'Period' });
    const kindSel = h('select', { class: 'brd-select', 'aria-label': 'List' });
    const list = h('ol', { class: 'brd-list' });
    const card = h('div', { class: 'brd-card', hidden: true });
    const share = h('button', { class: 'btn brd-share', type: 'button', hidden: true }, 'Share your Twitch identity');
    const tabBoard = h('button', { class: 'brd-tab', type: 'button', 'aria-pressed': 'true' }, 'Leaderboard');
    const tabMe = h('button', { class: 'brd-tab', type: 'button', 'aria-pressed': 'false' }, 'My card');
    const boardView = h('div', { class: 'brd-view' }, h('div', { class: 'brd-tools' }, periodSel, kindSel), list);
    const meView = h('div', { class: 'brd-view', hidden: true }, card, share);
    const body = h('div', { class: 'brd-body', hidden: true }, h('div', { class: 'brd-tabs' }, tabBoard, tabMe), boardView, meView, status);
    const toggle = h('button', { class: 'brd-toggle', type: 'button', 'aria-expanded': 'false' }, 'Leaderboard');
    const bar = h('section', { class: 'brd-bar', hidden: true, 'aria-label': 'Leaderboard' }, toggle, body);
    document.body.appendChild(bar);
    let cfg = null;

    toggle.addEventListener('click', () => {
        body.hidden = !body.hidden;
        toggle.setAttribute('aria-expanded', String(!body.hidden));
        if (!body.hidden) loadList();
    });
    share.addEventListener('click', () => { if (boardExt && boardExt.actions && typeof boardExt.actions.requestIdShare === 'function') boardExt.actions.requestIdShare(); });
    function show(me) {
        boardView.hidden = me;
        meView.hidden = !me;
        tabBoard.setAttribute('aria-pressed', String(!me));
        tabMe.setAttribute('aria-pressed', String(me));
        fill(status, '');
        if (me) loadCard(); else loadList();
    }
    tabBoard.addEventListener('click', () => show(false));
    tabMe.addEventListener('click', () => show(true));
    periodSel.addEventListener('change', loadList);
    kindSel.addEventListener('change', loadList);

    async function loadList() {
        if (!cfg) return;
        const r = await boardCall(`leaders?period=${encodeURIComponent(periodSel.value)}&kind=${encodeURIComponent(kindSel.value)}`);
        if (!r.ok) { fill(status, r.message || 'The list could not be loaded.'); return; }
        const rows = Array.isArray(r.list) ? r.list : [];
        fill(list, rows.length ? rows.map((x) => h('li', { class: 'brd-row' },
            h('span', { class: 'brd-place' }, `${x.place}.`), h('span', { class: 'brd-name' }, String(x.name)),
            h('span', { class: 'brd-value' }, r.kind === 'watch' ? watchText(x.value) : `${Number(x.value).toLocaleString('en-US')} ${cfg.currency}`))) : [h('li', { class: 'brd-empty' }, 'Nobody to list yet.')]);
    }
    async function loadCard() {
        if (!cfg) return;
        share.hidden = !cfg.needsIdentity;
        if (cfg.needsIdentity) { card.hidden = true; fill(status, 'Share your Twitch identity to see your own card.'); return; }
        const r = await boardCall('me');
        if (!r.ok) { fill(status, r.message || 'Your card could not be loaded.'); return; }
        if (!r.known) { card.hidden = true; fill(status, r.message || 'Say something in chat first.'); return; }
        const c = r.card || {};
        const line = (label, value) => h('p', { class: 'brd-line' }, h('span', { class: 'brd-label' }, label), h('span', { class: 'brd-value' }, value));
        fill(card, [
            h('p', { class: 'brd-me' }, String(c.name || '')),
            line(r.currency || 'Points', `${Number(c.points || 0).toLocaleString('en-US')}${c.place ? ` (#${c.place})` : ''}`),
            line('Watch time', `${watchText(c.watchMinutes)}${c.watchPlace ? ` (#${c.watchPlace})` : ''}`),
            c.rank ? line('Rank', String(c.rank)) : null,
            c.tier ? line('Tier', String(c.tier)) : null,
            c.warnings != null ? line('Warnings', String(c.warnings)) : null,
        ]);
        card.hidden = false;
    }
    async function loadConfig() {
        const r = await boardCall('config');
        if (!r.ok || !r.enabled) { bar.hidden = true; return; }
        cfg = r;
        bar.hidden = false;
        const labels = r.labels || {};
        fill(periodSel, (r.periods || []).map((k) => h('option', { value: k }, (labels.periods && labels.periods[k]) || k)));
        fill(kindSel, (r.kinds || []).map((k) => h('option', { value: k }, (labels.kinds && labels.kinds[k]) || k)));
        kindSel.hidden = (r.kinds || []).length < 2;
        if (!body.hidden) loadList();
    }
    boardListeners.push(() => { loadConfig(); });
    if (boardAuth) loadConfig();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountBoard);
else mountBoard();
