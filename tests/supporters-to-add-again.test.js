/*
 * Former top supporters whose stream alerts the bot removed at every restart until 29 December 2026 (LIVE-7; tests/supporter-round.test.js has
 * the fix): the Community support page of the servers it happened in says who can be added again. Nothing is sent.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { parseHTML } from 'linkedom';
import pool from '../utils/db.js';
import { miniDb } from './fixtures/mini-sql.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { supportersToAddAgain } from '../core/community-support-manager.js';
import { loadManageSection } from '../dashboard/services/manage-sections.js';

const G = '100000000000000001', OTHER = '100000000000000002', NOW = Date.parse('2027-01-10');
const round = (streamer_id, active_until, guild_id = G) => ({ guild_id, streamer_id, active_until });

function database() {
    const db = miniDb({
        streamers: ['zoe', 'anna', 'ben', 'cara', 'dan'].map((username, i) => ({ streamer_id: i + 1, username })),
        subscriptions: [{ subscription_id: 1, guild_id: G, streamer_id: 3 }, { subscription_id: 2, guild_id: OTHER, streamer_id: 1 }],
        community_support_shoutouts: [round(1, '2026-10-31'), round(1, '2026-11-30'), round(2, '2026-03-31'), round(3, '2026-11-30'), round(4, '2026-12-31'), round(null, '2026-11-30'), round(5, '2026-11-30', OTHER)],
    });
    pool.execute = db.execute; pool.query = db.query;
}

test('it names who lost their alerts here and is not followed again, for a while', async () => {
    database();
    assert.deepEqual(await supportersToAddAgain(G, NOW), ['anna', 'zoe'], 'not Ben, who is followed, nor Cara, whose month went on until the clean-up was right');
    assert.deepEqual(await supportersToAddAgain(OTHER, NOW), ['dan']);
    assert.deepEqual(await supportersToAddAgain('100000000000000003', NOW), []);
    assert.deepEqual(await supportersToAddAgain(G, Date.parse('2027-04-01')), []);
});

test('the page says it in one line, and nothing where it did not happen', async () => {
    database();
    const views = path.join(import.meta.dirname, '../dashboard/views');
    const page = async (id) => {
        const locals = { guild: { id }, channels: [], communitySupportConfig: {}, ...await loadManageSection('community-support', id, null) };
        const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/community-support.ejs'), locals);
        return parseHTML(`<html><body>${html}</body></html>`).document.querySelector('.cf-notice');
    };
    if (Date.now() < Date.parse('2027-04-01')) {
        const line = await page(G);
        assert.match(line.textContent, /now they stay\. Add them on the Streamers page\. Not followed at the moment: anna, zoe\.$/);
        assert.equal(line.querySelector('a').getAttribute('href'), `/manage/${G}?page=streamers`);
    }
    assert.equal(await page('100000000000000003'), null);
    pool.execute = async () => { throw new Error('no database'); };
    assert.equal(await page(G), null, 'the page opens without the line');
});
