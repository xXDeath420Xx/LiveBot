import './fixtures/test-log-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { miniDb } from './fixtures/mini-sql.js';
import { repointRaids } from '../core/community-support-manager.js';

/* Correcting a streamer on the supporters page counted their raids with 5 and 10 points, whatever the server had set. */
test('a corrected affiliate status gives the server\'s own points, to that streamer\'s raids only', async () => {
    const G = '100000000000000001';
    const entry = (more) => ({ guild_id: G, target_username: 'Some_Name', entry_type: 'raid', target_is_affiliate: 0, points_awarded: 7, ...more });
    const db = miniDb({
        community_support_config: [{ guild_id: G, raid_affiliate_points: 4, raid_non_affiliate_points: 7 }],
        community_support_entries: [entry(), entry({ entry_type: 'support', points_awarded: 3 }), entry({ target_username: 'other' }), entry({ target_is_affiliate: 1, points_awarded: 4 })],
    });
    const points = () => db.tables.community_support_entries.map((e) => e.points_awarded);
    assert.equal(await repointRaids(G, 'some_name', true, { db }), 1);
    assert.deepEqual(points(), [4, 3, 7, 4]);
    assert.equal(await repointRaids(G, 'some_name', false, { db }), 1);
    assert.deepEqual(points(), [4, 3, 7, 7]);
    assert.equal(await repointRaids('2', 'some_name', false, { db }), 0, 'no settings, nothing guessed');
    assert.doesNotMatch(fs.readFileSync(new URL('../dashboard/routes/community-support.js', import.meta.url), 'utf8'), /points_awarded = (5|10)/);
});

test('the notes behind the compare page name no feed we do not have', () => {
    const notes = fs.readFileSync(new URL('../dashboard/content/compare/bots.js', import.meta.url), 'utf8');
    assert.doesNotMatch(notes, /Trovo|Subreddit feeds with filters|TikTok, Rumble/);
});
