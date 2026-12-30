// The parts next to the game in the Twitch panel, from version 1.1.0 on: the channel's leaderboard (board-panel.js) and text to speech
// (tts-panel.js). Both are off until the streamer switches them on, in the extension's config view (config-view.js) or on CertiFried.
// While both are off this file adds nothing to the page, so the panel looks and works as it did in 1.0.0.
//
// With a part on, a row above the game switches between the game and the parts. One of them shows at a time and has the whole height
// below the row. The game keeps running while a part is shown.
import { h, fill } from './lib/dom.js';
import { onToken } from './lib/twitch.js';
import { ask, usable, EXAMPLE_NOTE } from './lib/ext-api.js';
import { boardPart } from './board-panel.js';
import { ttsPart } from './tts-panel.js';

const PARTS = [boardPart, ttsPart];   // { key, label, create() -> { el, show(), hide() } }
const game = document.getElementById('gh-app');
const row = h('nav', { class: 'parts-row', 'aria-label': 'Panel' });
const page = h('section', { class: 'parts-page', hidden: true });
const views = new Map();
let on = [];
let example = false;
let current = null;   // the part that is open; null is the game

function open(part) {
    if (current && current !== part) views.get(current).hide();
    current = part;
    game.hidden = !!part;
    page.hidden = !part;
    if (part) {
        if (!views.has(part)) views.set(part, part.create());
        page.setAttribute('aria-label', part.label);
        fill(page, example ? h('p', { class: 'parts-note' }, EXAMPLE_NOTE) : null, views.get(part).el);
        page.scrollTop = 0;
        views.get(part).show();
    }
    for (const button of row.children) {
        if (button.dataset.part === (part ? part.key : 'game')) button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
    }
}

function show(parts, isExample) {
    const same = parts.length === on.length && parts.every((p) => on.includes(p)) && isExample === example;
    if (same) {   // a new token, perhaps because the viewer shared their identity
        if (current) views.get(current).show();
        return;
    }
    on = parts;
    example = isExample;
    document.body.classList.toggle('has-parts', on.length > 0);
    if (!on.length) {
        open(null);
        row.remove();
        page.remove();
        return;
    }
    fill(row, [null, ...on].map((part) => h('button', {
        type: 'button', class: 'parts-tab', dataset: { part: part ? part.key : 'game' }, on: { click: () => open(part) }
    }, part ? part.label : 'Game')));
    document.body.insertBefore(row, game);
    document.body.appendChild(page);
    open(on.includes(current) ? current : null);
}

onToken(async () => {
    const answer = await ask('GET', 'parts');
    if (!answer.ok && (answer.code === 0 || answer.code >= 429)) return;   // not reachable right now: leave the panel as it is
    show(PARTS.filter((part) => usable(answer) && answer[part.key] === true), usable(answer) && !!answer.example);
});
