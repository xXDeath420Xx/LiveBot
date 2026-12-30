/*
 * The Question of the Day page as a new admin uses it: the page's own scripts in a document, talking to the dashboard's real routes over
 * tables in memory (fixtures/qotd-world.js). First a channel, then a deck, then what comes next.
 */
import { G, GENERAL, NEWS_ROLE, OTHER, QUIET, STAFF, TALK, asked, closeServer, putBack, qotdWorld } from './fixtures/qotd-world.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { dialogStandIn } from './fixtures/dialog.js';

const { createViewEngine } = await import('../dashboard/services/view-engine.js');
const { FEATURE_SPECS } = await import('../core/feature-config-spec.js');
const views = path.resolve(import.meta.dirname, '../dashboard/views');
const engine = createViewEngine({ viewsDir: views, cache: false });
const PREVIEW = fs.readFileSync(path.resolve(views, '../public/js/post-preview.js'), 'utf8');
after(async () => { closeServer(); await putBack(); });

const channels = [[GENERAL, 'general'], [TALK, 'talk'], [STAFF, 'staff'], [QUIET, 'quiet']].map(([id, name]) => ({ id, name, type: 0 }));
const roles = [{ id: NEWS_ROLE, name: 'News' }];

/** Open the page over the world's routes. */
async function open(w) {
    const html = await engine.renderFile(path.join(views, 'partials/manage/feature-config.ejs'), { guild: { id: G, name: 'Fixture server', memberCount: 40 }, channels, roles, voiceChannels: [], categories: [], featureKey: 'qotd', featureConfigSpecs: FEATURE_SPECS });
    const { document, window } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    // What a browser has and linkedom does not.
    Object.defineProperty(window.HTMLSelectElement.prototype, 'value', { configurable: true, get() { return (this.querySelector('option[selected]') || (this.multiple ? null : this.options[0]))?.value ?? ''; },
        set(v) { [...this.options].forEach((o) => { if (o.value === v) o.setAttribute('selected', ''); else o.removeAttribute('selected'); }); } });
    Object.defineProperty(window.HTMLSelectElement.prototype, 'selectedOptions', { configurable: true, get() { return [...this.options].filter((o) => o.hasAttribute('selected')); } });
    let busy = 0;
    const errors = [];
    const sandbox = { document, window, CFDialog: dialogStandIn({ text: 'Renamed' }), Intl, setTimeout, clearTimeout, Event: window.Event, console, Array, Object, JSON, URLSearchParams,
        fetch: async (url, o) => { busy++; try { const r = await fetch(w.base + url, o); const text = await r.text(); return { ok: r.ok, status: r.status, json: async () => JSON.parse(text) }; } finally { busy--; } } };
    delete globalThis.CFPostPreview;   // linkedom's window is the process's own global object: the page before left its script there
    const context = vm.createContext(sandbox);
    for (const code of [PREVIEW, ...[...document.querySelectorAll('script:not([src])')].map((s) => s.textContent)]) try { vm.runInContext(`(function () { ${code} })()`, context); } catch (e) { errors.push(e); }
    assert.deepEqual(errors, []);
    const settle = async () => { for (let quiet = 0; quiet < 6;) { await new Promise((r) => setTimeout(r, 5)); quiet = busy ? 0 : quiet + 1; } };
    await settle();
    const $ = (sel) => document.querySelector(sel), all = (sel, inside = document) => [...inside.querySelectorAll(sel)];
    const button = (label, inside = document) => all('button', inside).find((b) => (b.getAttribute('aria-label') || b.textContent) === label);
    return {
        document, $, all, button, settle,
        press: async (label, inside) => { const b = button(label, inside); assert.ok(b, `a button "${label}"`); b.dispatchEvent(new window.Event('click', { bubbles: true })); await settle(); },
        set: async (sel, value) => { const e = $(sel); assert.ok(e, sel); if (e.type === 'checkbox') e.checked = value; else e.value = value; e.dispatchEvent(new window.Event('change', { bubbles: true })); await settle(); },
        openDeck: async (name) => { const d = all('.qd-deck').find((x) => x.querySelector('summary').textContent.startsWith(name)); assert.ok(d, `the deck ${name}`); d.open = true; d.dispatchEvent(new window.Event('toggle')); await settle(); return d; },
        text: (sel) => $(sel).textContent.replace(/\s+/g, ' ').trim(),
    };
}

test('a new server: the page starts with "Add a channel", and with that a first question is on its way', async () => {
    const w = await qotdWorld({ timezone: 'Europe/Berlin' });
    w.library(12);
    const p = await open(w);
    const order = p.all('#fc-root > *').map((n) => n.id || n.className);
    assert.equal(order[0], 'fc-list', 'the channels come before the settings');
    assert.match(p.text('#fc-list'), /No channel asks a question yet/);
    assert.match(p.text('#cfk-qd-next'), /Add a channel above/);
    const defaults = p.$('details.cf-fold');
    assert.match(defaults.querySelector('summary').textContent, /For new channels/);
    assert.ok(!defaults.hasAttribute('open') && defaults.querySelector('#fc-f-enabled') && !p.$('#fc-f-default_timezone'), 'folded away, and no timezone of its own');

    await p.press('Add a channel');
    const shown = () => p.all('.fc-form [data-rkey]').filter((c) => !c.closest('.cf-row').hidden).map((c) => c.getAttribute('data-rkey'));
    assert.deepEqual(shown(), ['channel_id', 'source_mode', 'schedule_type', 'schedule_time', 'timezone']);
    assert.deepEqual([p.$('#fc-l-schedule_time').value, p.$('#fc-l-timezone').value], ['09:00', 'Europe/Berlin']);
    await p.press('Add the channel');
    assert.match(p.text('.fc-form .cf-status-line'), /Choose "Channel" first/);
    await p.set('#fc-l-channel_id', STAFF);
    await p.press('Add the channel');
    assert.match(p.text('.fc-form .cf-status-line'), /You cannot write in #staff yourself/);
    await p.set('#fc-l-channel_id', GENERAL);
    await p.press('Add the channel');

    assert.equal(w.posts.length, 0, 'nothing is asked before its time');
    assert.equal(w.row(GENERAL).timezone, 'Europe/Berlin');
    const item = p.text('.fc-item');
    for (const part of ['#general', 'On', 'Every day at 09:00, Europe/Berlin', 'From the library, 12 questions before one can come again']) assert.ok(item.includes(part), part);
    assert.match(p.text('.fc-item [data-pp="line"]'), /^Next post: (today|tomorrow), 09:00\.$/);
    assert.match(p.text('#cfk-qd-next'), /^(Today|Tomorrow), 09:00Library, topic|Library question \d+\?\s*(Today|Tomorrow), 09:00/);
    assert.equal(p.all('#cfk-qd-next .cf-list-item').length, 7);
    assert.ok(w.summaries.includes('Added the question of the day in #general'));
});

test('a deck of your own: made, filled line by line, chosen in the open form, and asked', async () => {
    const w = await qotdWorld();
    w.library(5);
    w.channel(GENERAL, { last_posted_at: new Date() });
    const p = await open(w);
    assert.match(p.text('#cfk-qd-decks'), /No deck of your own yet/);
    await p.press('Edit: #general');
    await p.set('#fc-l-source_mode', 'deck');
    assert.equal(p.text('#fc-l-active_deck_id'), 'There is no deck yet, make one below');

    await p.press('Make a deck');
    assert.match(p.text('#cfk-qd-decks .cf-section-foot .cf-status-line'), /Give the deck a name first/);
    await p.set('#cfk-qd-deck', 'Movies');
    await p.press('Make a deck');
    assert.ok(p.$('.qd-deck').open, 'the new deck is open');
    await p.set('.qd-deck textarea', 'Best film?\n\n  Worst film?  \nBest sequel?');
    await p.press('Add to Movies');
    assert.deepEqual(w.db.rows('qotd_cards').map((c) => c.content), ['Best film?', 'Worst film?', 'Best sequel?']);
    assert.match(p.text('.qd-deck summary'), /Movies ?3 questions/);
    assert.deepEqual(p.all('#fc-l-active_deck_id option').map((o) => o.textContent), ['Choose a deck', 'Movies (3 questions)'], 'the open form offers it now');
    assert.equal(p.$('#fc-l-source_mode').value, 'deck', 'and keeps what was chosen in it');
    await p.set('#fc-l-active_deck_id', '1');
    await p.set('#fc-l-mode', 'sequential');
    await p.press('Save channel');
    assert.match(p.text('.fc-item'), /From the deck "Movies", 3 of 3 left, then it starts over/);
    assert.match(p.text('.qd-deck summary'), /Used in #general/);
    assert.deepEqual(p.all('#cfk-qd-next .cf-list-body').slice(0, 4).map((n) => n.textContent), ['Best film?', 'Worst film?', 'Best sequel?', 'Best film?']);

    await p.press('Post one now: #general');
    assert.equal(asked(w.posts[0]), 'Best film?');
    assert.match(p.text('.fc-item > .cf-status-line'), /^Posted in #general\. The next one comes tomorrow, 09:00\.$/);
    assert.match(p.text('.fc-item'), /2 of 3 left/);
    assert.equal(p.$('#cfk-qd-next .cf-list-body').textContent, 'Worst film?');
});

test('questions are changed, get answers for a poll, are asked next, and go', async () => {
    const w = await qotdWorld();
    w.library(3);
    const deck = w.deck('Movies', ['Best film?', 'Worst film?']);
    w.deck('Theirs', ['Secret?'], OTHER);
    w.channel(GENERAL, { source_mode: 'mixed', mode: 'sequential', active_deck_id: deck, post_format: 'mixed', last_posted_at: new Date() });
    const p = await open(w);
    assert.doesNotMatch(p.document.body.textContent, /Theirs/);
    await p.openDeck('Movies');
    await p.press('Edit: Worst film?');
    for (const c of p.all('.qd-form input, .qd-form textarea')) assert.ok(p.$(`label[for="${c.id}"]`), `${c.id} has a label`);
    await p.set('#cfk-qd-card-2-text', 'Popcorn?');
    await p.set('#cfk-qd-card-2-answers', 'Sweet');
    await p.press('Save question');
    assert.match(p.text('.qd-deck'), /Discord allows 2 to 10 answers in a poll/);
    await p.set('#cfk-qd-card-2-answers', 'Sweet\nSalty');
    await p.press('Save question');
    assert.match(p.text('.qd-deck'), /Popcorn\?Answers: Sweet, Salty/);
    await p.press('Put in the queue: Popcorn?');
    const first = p.$('#cfk-qd-next .cf-list-item').textContent;
    assert.match(first, /Popcorn\?.*Queue/);
    await p.press('Post one now: #general');
    assert.deepEqual(w.posts[0].poll.answers.map((a) => a.text), ['Sweet', 'Salty']);

    await p.set('#cfk-qd-new', 'What are you up to?');
    await p.press('Add to the queue');
    assert.match(p.text('#cfk-qd-next'), /What are you up to\?/);
    await p.press('Remove: What are you up to?');
    assert.equal(w.db.rows('qotd_queue').length, 0);
    await p.openDeck('Movies');
    await p.press('Delete: Best film?');
    await p.press('Delete Movies');
    assert.match(p.text('#cfk-qd-decks'), /Deleted\. #general takes its questions from the library now\./);
    assert.equal(w.row(GENERAL).source_mode, 'library');
    assert.ok(w.summaries.some((s) => s === 'Deleted the deck "Movies"') && w.summaries.some((s) => /^Queued a question in #general: Popcorn\?/.test(s)));
});

test('what is in the way is said at the channel', async () => {
    const w = await qotdWorld({ config: { enabled: 0 } });
    w.library(3);
    w.channel(GENERAL);
    w.channel(QUIET);
    w.channel(TALK, { enabled: 0 });
    w.channel('100000000000000077');
    const p = await open(w);
    const texts = p.all('.fc-item').map((n) => n.textContent.replace(/\s+/g, ' '));
    const of = (name) => texts.find((t) => t.includes(name));
    assert.match(of('#general'), /Not posting.*Nothing comes yet: switch Question of the Day on at the top of this page\./);
    assert.match(of('#quiet'), /Not posting.*Nothing comes yet: .*the bot may not write in #quiet, it needs Send Messages and Embed Links there\./);
    assert.match(of('#talk'), /Paused.*switch the channel on/);
    assert.match(of('#unknown-channel'), /Deleted channel.*This channel was deleted in Discord\. Remove it here\./);
    assert.ok(!p.button('Post one now: #unknown-channel') && p.button('Remove: #unknown-channel'));
    await p.press('Remove: #unknown-channel');
    assert.equal(w.db.rows('qotd_channels').length, 3);
});

test('nothing on the page is undefined, every control has a name, and no id is there twice', async () => {
    const w = await qotdWorld();
    w.library(4);
    w.deck('Movies', ['Best film?']);
    w.db.insert('qotd_decks', { deck_name: 'Ice breakers', is_community: 1, card_count: 1 });
    w.db.insert('qotd_suggestions', { guild_id: G, user_id: OTHER, content: 'Cats or dogs?', suggestion_type: 'question', created_at: new Date() });
    w.channel(GENERAL);
    const p = await open(w);
    await p.press('Edit: #general');
    const shared = await p.openDeck('Ice breakers');
    assert.equal(p.all('textarea', shared).length, 0, 'a shared deck cannot be changed');
    await p.openDeck('Movies');
    for (const c of p.all('#fc-page input, #fc-page select, #fc-page textarea')) {
        if (c.closest('template')) continue;
        assert.ok(c.getAttribute('aria-label') || p.$(`label[for="${c.id}"]`), `${c.id || c.outerHTML} has a name`);
    }
    const ids = p.all('[id]').map((n) => n.id).filter(Boolean);
    assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), []);
    for (const s of p.all('script, style, template')) s.remove();
    assert.doesNotMatch(p.document.body.innerHTML, /undefined|NaN|\[object/);
    await p.press('Approve: Cats or dogs?');
    assert.match(p.text('#cfk-qd-sugg'), /No suggestions waiting/);
    assert.match(p.text('#cfk-qd-decks'), /Member suggestions/);
});
