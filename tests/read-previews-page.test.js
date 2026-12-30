/*
 * Reading of the preview row (js/post-preview.js), 29 December 2026: a dialog that is used for one entry after the other (open polls, the
 * Twitch schedules). Fails on 48312fcf3.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from './fixtures/page-script.js';

const G = '100000000000000001';
const API = `/api/guilds/${G}/preview/thing`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a late answer for the entry before does not replace the line of the one that is open', async () => {
    delete globalThis.CFPostPreview; delete globalThis.CFMsgPreview;
    const line = { 1: 'The result: today 21:00.', 2: 'The result: Friday 09:00.' };
    const p = await openPage({
        view: 'partials/kit/_post-preview', locals: { guild: { id: G }, pp: { feature: 'thing', later: true } }, scripts: ['cf-msgpreview.js', 'post-preview.js'],
        routes: { [`GET ${API}`]: async (url) => { const id = new URL(url, 'http://127.0.0.1').searchParams.get('id'); if (id === '1') await wait(60); return { line: { text: line[id], tone: '' } }; } },
    });
    const row = p.$('[data-post-preview]');
    for (const id of ['1', '2']) { row.setAttribute('data-pp-id', id); globalThis.CFPostPreview.reset(row); }
    await wait(20);
    assert.equal(p.text('[data-pp="line"]'), line[2]);
    await wait(80);
    assert.equal(p.text('[data-pp="line"]'), line[2], 'poll 2 is open, and this is the line of poll 1');
});
