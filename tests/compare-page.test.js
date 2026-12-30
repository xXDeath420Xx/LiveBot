import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { COMPARE } from '../dashboard/content/compare/bots.js';

/*
 * /compare (dashboard/views/feature-matrix-tailwind.ejs) and its data
 * (dashboard/content/compare/bots.js): every bot is graded on every row with a known
 * mark, CertiFried has a mark for every row, links are https, and the page renders
 * one column per bot in every feature table plus one profile per bot.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const view = path.join(root, 'dashboard/views/feature-matrix-tailwind.ejs');
const rowIds = COMPARE.categories.flatMap((c) => c.rows.map((r) => r[0]));

test('row ids are unique and every category has rows', () => {
    assert.equal(new Set(rowIds).size, rowIds.length);
    for (const c of COMPARE.categories) assert.ok(c.rows.length > 0, c.id);
});

test('CertiFried has a y or partial mark, with a note for partial, on every row', () => {
    for (const id of rowIds) {
        const cell = COMPARE.certifried.cells[id];
        assert.ok(cell, `certifried missing ${id}`);
        assert.ok(['y', 'partial'].includes(cell.v), `certifried ${id}: ${cell.v}`);
        if (cell.v === 'partial') assert.ok(cell.note, `certifried ${id}: partial needs a note`);
    }
});

test('"More in CertiFried" items have text, a Font Awesome icon and a section hue', () => {
    assert.ok(COMPARE.certifried.extras.length > 0);
    for (const x of COMPARE.certifried.extras) {
        assert.ok(x.text, 'text');
        assert.match(x.icon, /^fa-(solid|brands) fa-[a-z0-9-]+$/, x.text);
        assert.match(x.hue, /^[a-z]+$/, x.text);
    }
});

test('every bot is graded on every row with a known mark', () => {
    const ids = new Set();
    for (const b of COMPARE.bots) {
        assert.match(b.id, /^[a-z0-9-]+$/);
        assert.ok(!ids.has(b.id), `duplicate bot ${b.id}`);
        ids.add(b.id);
        assert.match(b.url, /^https:\/\//, b.id);
        for (const s of b.sources) assert.match(s, /^https:\/\//, `${b.id} source ${s}`);
        for (const id of rowIds) assert.ok(['y', 'l', 'p', 'n', '?'].includes(b.cells[id]), `${b.id} ${id}: ${b.cells[id]}`);
        assert.deepEqual(Object.keys(b.cells).sort(), [...rowIds].sort(), `${b.id} has extra cells`);
        assert.ok(b.summary && b.kind && b.name, b.id);
    }
    for (const id of COMPARE.defaultCompare) assert.ok(ids.has(id), `default ${id} is not a bot`);
});

const page = () => ejs.render(fs.readFileSync(view, 'utf8'), { user: null, compare: COMPARE }, { filename: view });
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

test('hovering a mark in the CertiFried column shows our own note, for a tick too', () => {
    const html = page();
    const missing = rowIds.filter((id) => {
        const c = COMPARE.certifried.cells[id];
        return !html.includes(`aria-label="${c.v === 'y' ? 'Free' : 'Partly'}: ${esc(c.note)}"`);
    });
    assert.deepEqual(missing, []);
});

test('our own notes name nothing that is switched off and no tool behind it', () => {
    const wrong = rowIds.filter((id) => /trovo|rumble|subreddit feeds with|yt-dlp|fxtwitter|eventsub/i.test(COMPARE.certifried.cells[id].note));
    assert.deepEqual(wrong, []);
});

test('"Where it beats CertiFried" credits nobody with something CertiFried has', () => {
    // Each of these is a page or a file of ours: Social feeds, reaction XP, Server insights, Emoji stats, Stat roles,
    // TikTok, Stream teams, When a stream ends, AutoMod heat, Avatar protection, Name filters, the stream bot.
    const ours = /bluesky|podcast|reaction xp|heat ?map|emoji stats|activity-based roles|tiktok|twitch teams|vod link|heat-score|avatar matching|fuzzy names|points and predictions|audio filters/i;
    const wrong = COMPARE.bots.flatMap((b) => b.vsCertifried.filter((s) => ours.test(s)).map((s) => `${b.id}: ${s}`));
    assert.deepEqual(wrong, []);
});

test('a bot whose pages were read again carries that day on its card, the others the first day', () => {
    const html = page();
    const day = (iso) => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    for (const b of COMPARE.bots) {
        if (b.checked) assert.ok(/^\d{4}-\d\d-\d\d$/.test(b.checked) && b.checked >= COMPARE.checked, `${b.id}: ${b.checked}`);
        const at = html.indexOf(`id="bot-${b.id}"`);
        const card = html.slice(at, html.indexOf('</details>', at));
        assert.ok(card.includes(`checked ${b.checked ? day(b.checked) : COMPARE.checkedText}`), b.id);
    }
});

test('the page renders a column per bot in each table and a profile per bot', () => {
    const html = page();
    for (const b of COMPARE.bots) {
        assert.ok(html.includes(`id="bot-${b.id}"`), `profile ${b.id}`);
        const cols = html.match(new RegExp(`<th scope="col" data-bot="${b.id}"`, 'g')) || [];
        assert.equal(cols.length, COMPARE.categories.length, `${b.id} columns`);
    }
    for (const c of COMPARE.categories) assert.ok(html.includes(`id="${c.id}"`), `section ${c.id}`);
    assert.ok(!/href="http:\/\//.test(html), 'plain-http link');
    assert.ok(!/undefined|NaN/.test(html.replace(/<script[\s\S]*?<\/script>/g, '')), 'undefined or NaN in the page');
});
