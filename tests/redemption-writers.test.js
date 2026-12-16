import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// utils/encryption.js (loaded through the capture modules) refuses to load without a key, and the DB-free CI job
// sets none: a throwaway key, set before those modules are imported.
process.env.BOT_ENCRYPTION_KEY ||= '11'.repeat(32);
const { redemptionParams } = await import('../core/twitch-analytics-ingest.js');
const { automaticRedemptionParams } = await import('../core/twitch-extra-capture.js');

const ROOT = new URL('..', import.meta.url);
const src = (f) => fs.readFileSync(new URL(f, ROOT), 'utf8');

test('custom redemption stores the redeemer id and display name', () => {
    const p = redemptionParams('12826', { user_id: '141981764', user_login: 'twitchdev', user_name: 'TwitchDev', id: 'r-1', reward: { id: 'rw', title: 'Hydrate', cost: 100 }, status: 'unfulfilled', redeemed_at: '2026-12-08T01:00:00Z' });
    assert.equal(p.length, 11);
    assert.deepEqual(p.slice(0, 7), ['12826', 'rw', 'Hydrate', 100, 'twitchdev', '141981764', 'TwitchDev']);
    assert.equal(p[8], 'unfulfilled');
    assert.equal(p[10], 'r-1');
});

test('custom redemption without an id or name stores null, and long values are clipped', () => {
    const p = redemptionParams('1', { user_login: 'x', user_id: 'i'.repeat(80), user_name: 'n'.repeat(150), reward: {} });
    assert.equal(p[5].length, 64);
    assert.equal(p[6].length, 100);
    const q = redemptionParams('1', { user_login: 'x', reward: {} });
    assert.deepEqual(q.slice(5, 7), [null, null]);
});

test('automatic redemption stores them too', () => {
    const p = automaticRedemptionParams({ id: 'a-1', broadcaster_user_id: '12826', user_id: '141981764', user_login: 'twitchdev', user_name: 'TwitchDev', reward: { type: 'send_highlighted_message', channel_points: 100 }, message: { text: 'hi' }, redeemed_at: '2026-12-08T01:00:00Z' });
    assert.equal(p.length, 10);
    assert.deepEqual([p[0], p[1], p[4], p[5], p[6], p[7], p[9]], ['12826', 'auto:send_highlighted_message', 'twitchdev', '141981764', 'TwitchDev', 'hi', 'a-1']);
    const q = automaticRedemptionParams({ broadcaster_user_id: '1', reward: {} });
    assert.deepEqual(q.slice(5, 7), [null, null]);
});

test('both INSERTs name redeemer_user_id and redeemer_user_name', () => {
    for (const f of ['core/twitch-analytics-ingest.js', 'core/twitch-extra-capture.js']) {
        const m = src(f).match(/INSERT INTO twitch_redemption_events[\s\S]*?VALUES/);
        assert.ok(m, f);
        assert.match(m[0], /redeemer_user_id/, f);
        assert.match(m[0], /redeemer_user_name/, f);
    }
});
