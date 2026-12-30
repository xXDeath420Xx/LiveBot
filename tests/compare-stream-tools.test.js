/*
 * "Stream tools" on /compare (dashboard/content/compare/stream-tools.js): the page had only Discord bots, so somebody who streams with
 * StreamElements, Nightbot, Streamer.bot, Firebot or Restream did not find what CertiFried does for a stream.
 * Every mark rests on a page of the tool itself, nothing judges, and our own column says what the code does.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { COMPARE } from '../dashboard/content/compare/bots.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { EVENT_TYPES, TIP_SOURCES } from '../core/stream-bot/events.js';
import { OVERLAY_TYPES } from '../core/stream-bot/overlays/config.js';

const ROOT = path.join(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const ST = COMPARE.streamTools;
const ids = ST.rows.map((r) => r[0]);
const ours = (id) => ST.certifried.cells[id][1];

test('every tool has a mark for every row; a mark rests on a sentence and on a page of that tool', () => {
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(ST.tools.map((t) => t.name), ['StreamElements', 'Nightbot', 'Streamer.bot', 'Firebot', 'Restream']);
    for (const t of ST.tools) {
        assert.deepEqual(Object.keys(t.cells), ids, `${t.id}: the rows, in order`);
        const home = new URL(t.url).hostname;
        for (const [id, [mark, said, url]] of Object.entries({ ...t.cells, ...(t.price ? { price: ['y', t.price[1], t.price[2]] } : {}) })) {
            assert.ok(['y', 'l', 'p', 'n', '?', 'partial'].includes(mark), `${t.id} ${id}: ${mark}`);
            if (mark === '?' && !said) continue;
            assert.match(said, /^[A-Z].*\.$/, `${t.id} ${id}: a sentence`);
            const { protocol, hostname } = new URL(url);
            assert.ok(protocol === 'https:' && (hostname === home || hostname.endsWith(`.${home}`)), `${t.id} ${id}: ${url} is not a page of ${t.name}`);
        }
    }
    assert.match(ST.read, /^\d{4}-\d\d-\d\d$/);
});

test('nothing judges', () => {
    const words = /\b(best|better|worst|worse|great|poor|weak|strong(er)?|powerful|easy|easier|simple|limited|lacks?|lacking|missing|only bot|unlike|unfortunately|beats?|superior|amazing|fully)\b|!(?!sr|uptime)/i;
    const said = [...ST.tools.flatMap((t) => [t.what, ...(t.price || []), ...Object.values(t.cells).map((c) => c[1])]), ...Object.values(ST.certifried.cells).map((c) => c[1])];
    assert.deepEqual(said.filter((s) => s && words.test(s)), []);
});

test('our own column says what the code does', () => {
    assert.deepEqual(Object.keys(ST.certifried.cells), ids);
    for (const [id, [mark, said]] of Object.entries(ST.certifried.cells)) assert.ok(['y', 'partial'].includes(mark) && /^[A-Z].*\.$/.test(said), id);
    const on = (type) => EVENT_TYPES.find((t) => t.type === type).platforms;
    assert.ok(['twitch', 'kick'].every((p) => on('redemption').includes(p)) && !on('redemption').includes('youtube'), 'rewards on Twitch and Kick');
    assert.ok(['twitch', 'kick', 'youtube'].every((p) => on('chat').includes(p) && on('stream.online').includes(p)), 'chat and going live on all three');
    for (const [name, key] of [['Ko-fi', 'kofi'], ['Buy Me a Coffee', 'bmac'], ['Fourthwall', 'fourthwall'], ['Throne', 'throne'], ['Streamlabs', 'streamlabs'], ['StreamElements', 'streamelements']]) {
        assert.ok(TIP_SOURCES.includes(key) && ours('st-tips').includes(name), name);
    }
    const kinds = OVERLAY_TYPES.map((t) => t.label);
    for (const k of ['Chat', 'Counter', 'Now playing', 'End credits', 'Custom widget', 'Alert box']) assert.ok(kinds.includes(k), k);
    assert.ok(ours('st-multi').includes(`Up to ${/MAX_DESTINATIONS = (\d+)/.exec(read('dashboard/services/stream-store.js'))[1]} places`));
    assert.match(read('core/stream-bot/music/seed.js'), /trigger_config: \{ platforms: \['twitch', 'kick'\]/, 'song requests from Twitch and Kick chat');
});

const engine = createViewEngine({ viewsDir: path.join(ROOT, 'dashboard/views'), publicDir: path.join(ROOT, 'dashboard/public'), cache: false });
const page = () => engine.renderFile(path.join(ROOT, 'dashboard/views/feature-matrix-tailwind.ejs'), { user: null, compare: COMPARE });

test('the page: one column per tool that the bot picker leaves alone, every sentence with its address, and the day', async () => {
    const { parseHTML } = await import('linkedom');
    const { document } = parseHTML(page());
    const section = document.getElementById('stream-tools');
    const tidy = (s) => s.replace(/\s+/g, ' ').trim();
    assert.deepEqual([...section.querySelectorAll('thead th')].map((t) => tidy(t.textContent)), ['Feature', 'CertiFried', ...ST.tools.map((t) => t.name)]);
    assert.equal(section.querySelectorAll('tbody tr').length, ST.rows.length + 1, 'and the price');
    assert.equal(section.querySelectorAll('[data-bot]').length, 0, 'the picker hides columns with data-bot');
    assert.match(tidy(section.querySelector('.cmp-head').textContent), /read on 29 December 2026/);
    for (const t of ST.tools) {
        const card = document.getElementById(`tool-${t.id}`);
        const links = [...card.querySelectorAll('.cmp-said a')].map((a) => a.getAttribute('href'));
        const said = Object.values(t.cells).filter((c) => c[1]);
        assert.deepEqual(links, [...said.map((c) => c[2]), ...(t.price ? [t.price[2]] : [])], t.id);
        const text = tidy(card.textContent);
        for (const c of said) assert.ok(text.includes(c[1]), `${t.id}: ${c[1]}`);
        for (const [id, label] of ST.rows) if (!t.cells[id][1]) assert.match(text, new RegExp(`Not said on the pages we read: .*${label.replace(/[()]/g, '\\$&')}`), `${t.id}: ${label}`);
        assert.ok(section.querySelector(`thead a[href="#tool-${t.id}"]`), t.id);
    }
    assert.ok(document.querySelector('.cmp-toc a[href="#stream-tools"]'));
    assert.ok(read('dashboard/views/studio-overview.ejs').includes('href="/compare#stream-tools"'), 'the Studio page leads here');
    assert.doesNotMatch(section.textContent, /undefined|NaN|\[object/);
});
