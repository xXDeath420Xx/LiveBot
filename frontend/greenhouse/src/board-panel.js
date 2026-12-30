// The channel's leaderboard and the viewer's own card in the Twitch panel (CertiFried Wave H, gap #60; in the package since 1.1.0,
// opened by extras.js). Loyalty points and watch time only: nothing here can be bought.
//
// The own card needs the viewer to share their identity. Everything is built with createElement and text nodes (lib/dom.js h()).
import { h, fill } from './lib/dom.js';
import { shareIdentity } from './lib/twitch.js';
import { ask } from './lib/ext-api.js';

const count = (n) => Number(n || 0).toLocaleString('en-US');
const titled = (word) => word.charAt(0).toUpperCase() + word.slice(1);

function watchText(minutes) {
    const m = Math.max(0, Math.round(Number(minutes) || 0));
    const hrs = Math.floor(m / 60);
    return hrs ? `${hrs.toLocaleString('en-US')}h ${m % 60}m` : `${m}m`;
}

function createBoard() {
    const status = h('p', { class: 'parts-status', role: 'status', 'aria-live': 'polite' });
    const period = h('select', { class: 'parts-select', 'aria-label': 'Period', on: { change: () => { picked = true; loadList(); } } });
    const kind = h('select', { class: 'parts-select', 'aria-label': 'List', on: { change: () => loadList() } });
    const list = h('ol', { class: 'brd-list' });
    const card = h('div', { class: 'card brd-card', hidden: true });
    const share = h('button', { class: 'btn btn-primary', type: 'button', hidden: true, on: { click: shareIdentity } }, 'Share your Twitch identity');
    const tabBoard = h('button', { class: 'brd-tab', type: 'button', 'aria-pressed': 'true', on: { click: () => turnTo(false) } }, 'Leaderboard');
    const tabMe = h('button', { class: 'brd-tab', type: 'button', 'aria-pressed': 'false', on: { click: () => turnTo(true) } }, 'My card');
    const boardView = h('div', { class: 'brd-view' }, h('div', { class: 'brd-tools' }, period, kind), list);
    const meView = h('div', { class: 'brd-view', hidden: true }, card, share);
    const el = h('div', { class: 'parts-body' }, h('div', { class: 'brd-tabs' }, tabBoard, tabMe), boardView, meView, status);
    let cfg = null;
    let picked = false;   // the viewer chose a period

    function turnTo(me) {
        boardView.hidden = me;
        meView.hidden = !me;
        tabBoard.setAttribute('aria-pressed', String(!me));
        tabMe.setAttribute('aria-pressed', String(me));
        load();
    }

    async function loadList() {
        if (!cfg) return;
        const r = await ask('GET', `board/leaders?period=${encodeURIComponent(period.value)}&kind=${encodeURIComponent(kind.value)}`);
        if (!r.ok) { fill(status, r.message || 'The list could not be loaded.'); return; }
        const rows = Array.isArray(r.list) ? r.list : [];
        // Between streams the first period is often empty: open on the first one that has somebody.
        if (!rows.length && !picked && period.selectedIndex < period.options.length - 1) { period.selectedIndex++; await loadList(); return; }
        fill(status);
        fill(list, rows.length ? rows.map((x) => h('li', { class: 'brd-row' },
            h('span', { class: 'brd-place' }, `${x.place}.`), h('span', { class: 'brd-name' }, String(x.name)),
            h('span', { class: 'brd-value' }, r.kind === 'watch' ? watchText(x.value) : `${count(x.value)} ${cfg.currency}`))) : h('li', { class: 'parts-status' }, 'Nobody to list yet.'));
    }

    async function loadCard() {
        if (!cfg) return;
        share.hidden = !cfg.needsIdentity;
        card.hidden = true;
        if (cfg.needsIdentity) { fill(status, 'Share your Twitch identity to see your own card.'); return; }
        const r = await ask('GET', 'board/me');
        if (!r.ok || !r.known) { fill(status, r.message || 'Your card could not be loaded.'); return; }
        const c = r.card || {};
        const line = (label, value) => h('p', { class: 'brd-line' }, h('span', { class: 'brd-label' }, label), h('span', { class: 'brd-value' }, value));
        fill(status);
        fill(card,
            h('p', { class: 'brd-me' }, String(c.name || '')),
            line(titled(r.currency || 'points'), `${count(c.points)}${c.place ? ` (#${c.place})` : ''}`),
            line('Watch time', `${watchText(c.watchMinutes)}${c.watchPlace ? ` (#${c.watchPlace})` : ''}`),
            c.rank ? line('Rank', String(c.rank)) : null,
            c.tier ? line('Tier', String(c.tier)) : null,
            c.warnings != null ? line('Warnings', String(c.warnings)) : null);
        card.hidden = false;
    }

    async function load() {
        const r = await ask('GET', 'board/config');
        if (!r.ok || !r.enabled) { fill(status, r.message || 'The leaderboard is switched off.'); return; }
        const first = !cfg;
        cfg = r;
        if (first) {
            const labels = r.labels || {};
            const options = (keys, names = {}) => (keys || []).map((k) => h('option', { value: k }, names[k] || k));
            fill(period, options(r.periods, labels.periods));
            fill(kind, options(r.kinds, labels.kinds));
            kind.hidden = (r.kinds || []).length < 2;
        }
        await (meView.hidden ? loadList() : loadCard());
    }

    return { el, show: load, hide() {} };
}

export const boardPart = { key: 'board', label: 'Leaderboard', create: createBoard };
