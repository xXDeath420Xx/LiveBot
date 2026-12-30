/*
 * "Your voice" is by invitation only: the menu, its search, "More" on the start page and the list on the Editors page name it only
 * for somebody who has an invitation or a voice (core/voice-clone/people.js, core/site-places.js).
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'test';
const { hasOwnVoice } = await import('../core/voice-clone/people.js');
const { CHANNEL_MENU, channelPage, layoutLocals, ownChannelMenu } = await import('../core/site-places.js');
const { startParts } = await import('../core/stream-bot/start-parts.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

const PAGE = '/stream/bot/voice', INVITED = '100000000000000001', OTHER = '100000000000000002';
const views = path.join(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/views');
const engine = createViewEngine({ viewsDir: views, cache: false });
const hrefs = (menu) => menu.flatMap((s) => s.pages.map((p) => p.href));

test('the people it is for are read once a minute; a failed read keeps the last list', async () => {
    let reads = 0, rows = [{ id: INVITED }], fails = true;
    const db = { query: async (sql) => { reads++; if (fails) throw new Error('no such table'); assert.match(sql, /revoked_at IS NULL[\s\S]*live_owner IS NOT NULL/); return [rows]; } };
    const ask = (id, now) => hasOwnVoice(id, { db, now });
    assert.equal(await ask(INVITED, 0), false, 'nobody while it cannot be read');
    fails = false;
    assert.deepEqual(await Promise.all([ask(INVITED, 60_000), ask(OTHER, 60_000)]), [true, false]);
    assert.equal(reads, 2, 'two pages at once read it once');
    rows = [];
    assert.equal(await ask(INVITED, 119_000), true);
    assert.equal(reads, 2);
    fails = true;
    assert.equal(await ask(INVITED, 120_000), true, 'the last list');
    fails = false;
    assert.equal(await ask(INVITED, 180_000), false, 'withdrawn');
});

test('the menu with its search, and "More" on the start page', () => {
    for (const ownVoice of [true, false]) {
        const locals = { user: { id: INVITED, username: 'someone' }, current: 'live', sitePath: '/studio/web/live', ...layoutLocals('/studio/web/live', { everybody: true, ownVoice }) };
        assert.equal(engine.renderFile(path.join(views, 'partials/studio-web-shell-open.ejs'), locals).includes(`href="${PAGE}"`), ownVoice);
        assert.equal(hrefs(startParts(ownChannelMenu({ ownVoice })).more).includes(PAGE), ownVoice);
    }
    assert.deepEqual(hrefs(CHANNEL_MENU).filter((h) => !hrefs(ownChannelMenu()).includes(h)), [PAGE], 'nothing else is missing');
    assert.equal(channelPage(PAGE), PAGE, 'its own page still has its place');
});
