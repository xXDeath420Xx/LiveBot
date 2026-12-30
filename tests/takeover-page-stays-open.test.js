/* "Replace other bots" (dashboard/views/partials/manage/takeover.ejs): ticking something must not close what is open. */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const view = fs.readFileSync(path.join(root, 'dashboard/views/partials/manage/takeover.ejs'), 'utf8');
const settle = () => new Promise((r) => setTimeout(r, 20));

async function page() {
    const { parseHTML } = await import('linkedom');
    const script = view.slice(view.lastIndexOf('<script>') + 8, view.lastIndexOf('</script>'));
    const html = view.slice(view.indexOf('</style>') + 8, view.lastIndexOf('<script>')).replace(/<%[\s\S]*?%>/g, 'x');
    const { window, document } = parseHTML(`<html><body>${html}</body></html>`);
    // linkedom has no live `checked`: the attribute is the start value, as in a browser.
    Object.defineProperty(Object.getPrototypeOf(document.createElement('input')), 'checked', {
        configurable: true, get() { return this._checked ?? this.hasAttribute('checked'); }, set(v) { this._checked = !!v; },
    });

    const ticked = { a: 0, b: 0 };
    const hold = {};
    const fail = {};
    const fam = (key) => ({ key, says: `Did ${key}`, kind: 'feature', feature: key, replacement: '/x', confidence: 'certain', shapes: 1, attributed: ticked[key], occurrences: 5, templateIds: [key], examples: [`example ${key}`], commands: [] });
    const bot = (id) => ({ bot_id: id, name: `Bot ${id}`, kind: 'bot', present: true, known: true, coverage: 'full', features: [], channels: [], messages: 3 });
    const srv = { scanning: false, order: ['a', 'b'] };
    const steps = [{ key: 's1', label: 'One', status: 'ready' }, { key: 's2', label: 'Two', status: 'ready' }];
    const answer = async (url, opt) => {
        const p = url.split('/takeover')[1];
        if (p === '/') return { isOwner: true, scanning: srv.scanning, scan: { status: 'complete', pct: 100, channels_done: 1, channels_total: 1, messages_scanned: 3 }, bots: [bot('1'), bot('2')] };
        if (p.endsWith('/templates')) return { templates: [{ attributed: ticked.a }, { attributed: ticked.b }], families: srv.order.map(fam) };
        if (p.endsWith('/gates')) return { ready: true, gates: [{ id: 'soak', label: 'Soak', pass: true }] };
        if (p === '/plan') return { steps, actionable: steps, summary: { counts: {} } };
        if (p === '/scan/resume') return {};
        if (p === '/apply') return { results: [] };
        if (p.endsWith('/attribute-family')) {
            const b = JSON.parse(opt.body); const k = b.templateIds[0];
            if (hold[k]) await hold[k];
            if (fail[k]) throw new Error('not saved');
            ticked[k] = b.attributed ? 1 : 0; return { success: true };
        }
        throw new Error('not in this test');
    };
    const fetch = async (url, opt) => { try { const b = await answer(url, opt); return { ok: true, json: async () => b }; } catch (err) { return { ok: false, status: 500, json: async () => ({ error: err.message }) }; } };
    let every = null;
    vm.runInNewContext(script, { window, document, fetch, console, navigator: {}, CFDialog: { ask: async () => true }, setInterval: (f) => { every = f; return 1; }, clearInterval: () => { every = null; }, setTimeout });
    await settle();

    const $ = (q) => document.querySelector(q);
    const click = async (q) => { $(q).dispatchEvent(new window.Event('click', { bubbles: true })); await settle(); };
    const tick = (key, bot = '1') => { const t = $(`[data-body="${bot}"] [data-famkey="${key}"] [data-famtick]`); t.checked = !t.checked; t.dispatchEvent(new window.Event('change', { bubbles: true })); };
    const isOpen = (bot) => $(`.to-bot[data-bot="${bot}"]`).classList.contains('open');
    const famOpen = (key) => $(`[data-body="1"] [data-famkey="${key}"]`).classList.contains('open');
    const boxOf = (key) => $(`[data-body="1"] [data-famkey="${key}"] [data-famtick]`).checked;
    return { $, click, tick, isOpen, famOpen, boxOf, srv, hold, fail, poll: async () => { await every(); await settle(); } };
}

test('a tick keeps the bot, the unfolded row and the typed name, and the numbers are fresh', async () => {
    const p = await page();
    await p.click('[data-toggle="1"]');
    await p.click('[data-body="1"] [data-famkey="b"] [data-fam]');
    p.$('[data-confirm="1"]').value = 'half a na';
    p.srv.order = ['b', 'a'];
    p.tick('a'); await settle();
    assert.deepEqual([p.isOpen('1'), p.isOpen('2'), p.famOpen('a'), p.famOpen('b')], [true, false, false, true]);
    assert.equal(p.$('[data-confirm="1"]').value, 'half a na');
    assert.match(p.$('[data-body="1"] .to-actions').textContent, /1 of 2 shapes unexplained/);
    assert.equal(p.boxOf('a'), true);
});

test('a box that was closed stays closed', async () => {
    const p = await page();
    await p.click('[data-toggle="1"]'); await p.click('[data-toggle="2"]'); await p.click('[data-toggle="2"]');
    p.tick('a'); await settle();
    assert.deepEqual([p.isOpen('1'), p.isOpen('2')], [true, false]);
});

test('a running scan updates the list every few seconds and closes nothing', async () => {
    const p = await page();
    p.srv.scanning = true; await p.click('#toResume');
    await p.click('[data-toggle="1"]'); await p.click('[data-body="1"] [data-famkey="a"] [data-fam]');
    await p.poll();
    assert.deepEqual([p.isOpen('1'), p.famOpen('a')], [true, true]);
});

test('two quick ticks: the first being saved does not undo the second', async () => {
    const p = await page();
    await p.click('[data-toggle="1"]');
    let go; p.hold.b = new Promise((r) => { go = r; });
    p.tick('a'); p.tick('b'); await settle();
    assert.deepEqual([p.boxOf('a'), p.boxOf('b')], [true, true]);
    go(); await settle();
    assert.deepEqual([p.boxOf('a'), p.boxOf('b'), p.isOpen('1')], [true, true, true]);
});

test('a tick that could not be saved goes back and says so', async () => {
    const p = await page();
    await p.click('[data-toggle="1"]');
    p.fail.a = true; p.tick('a'); await settle();
    assert.deepEqual([p.boxOf('a'), p.isOpen('1'), p.$('#toError').textContent], [false, true, 'not saved']);
});

test('a step that was unticked stays unticked after applying the others', async () => {
    const p = await page();
    await p.click('#toPlan');
    p.$('[data-step="s2"]').checked = false;
    await p.click('#toApply');
    assert.deepEqual([p.$('[data-step="s1"]').checked, p.$('[data-step="s2"]').checked], [true, false]);
});
