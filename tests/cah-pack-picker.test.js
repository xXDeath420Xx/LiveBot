/* The card pack picker (/cah): the page brings a few packs, the rest are fetched when it is opened, and what is ticked survives filtering (dashboard/services/cah-packs.js, public/js/cah-packs.js). */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createPackList, firstPacks, compact, FIRST } from '../dashboard/services/cah-packs.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const deck = (id, o = {}) => ({ id, name: `Pack ${id}`, cast_id: `C${id}`, nsfw: 0, source: 'cast', white_count: 10, black_count: 3, owner_user_id: null, language: 'en', ...o });

test('the public list is counted once in ten minutes; a player\'s own packs are read fresh and come first', async () => {
    let t = 0, lists = 0; const own = [deck(1, { source: 'custom', owner_user_id: '7', name: 'Mine, edited' }), deck(9, { source: 'custom', owner_user_id: '7', white_count: 0, black_count: 0 })];
    const p = createPackList({ now: () => t, list: async () => { lists++; return [deck(1, { source: 'custom', owner_user_id: '7' }), deck(2), deck(3)]; }, db: { execute: async (_q, [id]) => [id === '7' ? own : []] } });
    assert.deepEqual((await p.packsFor(null)).map((d) => d.id), [1, 2, 3]);
    assert.deepEqual((await p.packsFor('7')).map((d) => d.name), ['Mine, edited', 'Pack 2', 'Pack 3'], 'no empty pack, no copy');
    assert.equal(lists, 1); t = 11 * 60_000; await p.packsFor(null); assert.equal(lists, 2);
    let fail = true; const q = createPackList({ list: async () => { if (fail) throw new Error('db'); return [deck(4)]; }, db: { execute: async () => [[]] } });
    await assert.rejects(q.packsFor(null)); fail = false; assert.equal((await q.packsFor(null)).length, 1, 'a failure is not kept');
});

test('the first packs are the ones ticked from the start, the player\'s own, then the newest', () => {
    const packs = [...Array.from({ length: 100 }, (_, i) => deck(i + 10)), deck(1, { source: 'builtin' }), deck(2, { source: 'builtin', nsfw: 1 }), deck(3, { source: 'custom', owner_user_id: '7' })];
    const first = firstPacks(packs, '7');
    assert.equal(first.length, FIRST); assert.deepEqual(first.slice(0, 3).map((p) => [p[0], p[6]]), [[1, 1], [3, 0], [10, 0]]);
    assert.deepEqual(compact(deck(5, { nsfw: 1, name: null })), [5, '', 'C5', 1, 10, 3, 0]);
});

async function page({ first, total, rest, fail = false }) {
    const { parseHTML } = await import('linkedom');
    const { window, document } = parseHTML(`<html><body><span id="deck-count-label"></span><input id="deck-filter"><div id="deck-picker" data-total="${total}"></div><p id="deck-note"></p><script type="application/json" id="cah-first-packs">${JSON.stringify(first)}</script></body></html>`);
    let asked = 0;
    const ctx = { window, document, fetch: async () => { asked++; return fail ? { ok: false, status: 500 } : { ok: true, json: async () => ({ packs: [...first, ...rest] }) }; }, Number, JSON, Map, Set, Array, String, Promise, Error };
    vm.runInNewContext(fs.readFileSync(path.join(root, 'dashboard/public/js/cah-packs.js'), 'utf8'), ctx);
    const $ = (id) => document.getElementById(id);
    const type = (v) => { $('deck-filter').value = v; $('deck-filter').dispatchEvent(new window.Event('input')); };
    return { api: window.cahPacks, $, document, window, type, asked: () => asked, rows: () => [...document.querySelectorAll('.deck-row')], settle: () => new Promise((r) => setTimeout(r, 5)) };
}
const first = [[1, 'Base <set>', 'B', 0, 5, 5, 1], [2, 'Rude', 'R', 1, 5, 5, 0]];
const rest = Array.from({ length: 500 }, (_, i) => [100 + i, `Extra ${i}`, `X${i}`, i % 2, 1, 1, 0]);

test('the page starts with the first packs; opening the tab fetches the rest once and draws at most 200', async () => {
    const p = await page({ first, total: 502, rest });
    assert.deepEqual([p.rows().length, p.asked(), p.$('deck-count-label').textContent, p.rows()[0].querySelector('.deck-name').textContent], [2, 0, '(1)', 'Base <set>']);
    p.api.load(); p.api.load(); await p.settle();
    assert.deepEqual([p.asked(), p.rows().length, p.$('deck-note').textContent], [1, 200, 'Showing 200 of 502. Type a name to narrow it down.']);
});

test('what is ticked survives filtering, and Select all works on everything that matches, drawn or not', async () => {
    const p = await page({ first, total: 502, rest });
    p.type('extra 49'); await p.settle();
    assert.equal(p.rows().length, 11);
    const box = p.document.getElementById('deck-590'); box.checked = true; box.dispatchEvent(new p.window.Event('change', { bubbles: true }));
    p.type('nothing like it'); assert.match(p.document.querySelector('.deck-empty').textContent, /No pack has that name/);
    assert.deepEqual([...p.api.ids()].sort(), [1, 590]);
    p.type(''); await p.api.select(true); assert.equal(p.api.ids().length, 502);
    await p.api.select('sfw'); assert.equal(p.api.ids().length, 251); await p.api.select(false); assert.equal(p.api.ids().length, 0);
});

test('a friend\'s pack by code is ticked and its code goes with the game; a failed download can be tried again', async () => {
    const p = await page({ first, total: 502, rest, fail: true });
    p.api.add({ id: 77, name: 'Friends', share_code: 'k7q2m' }, 'K7Q2M');
    assert.deepEqual([[...p.api.ids()], [...p.api.codes()], p.rows()[0].querySelector('.deck-name').textContent], [[1, 77], ['K7Q2M'], 'Friends']);
    await p.api.load(); assert.match(p.$('deck-note').textContent, /could not be loaded/); await p.api.load(); assert.equal(p.asked(), 2);
});

test('the page no longer carries the whole list', () => {
    const v = fs.readFileSync(path.join(root, 'dashboard/views/cah-lobby.ejs'), 'utf8');
    assert.doesNotMatch(v, /decks\.forEach|selectAllDecks/); assert.match(v, /JSON\.stringify\(firstPacks\)/); assert.match(v, /cahPacks\.load\(\)/);
});
