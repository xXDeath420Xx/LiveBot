import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RETENTION_ROWS } from '../migrations/527_redemption_retention_365.js';
import { CATEGORIES } from '../dashboard/content/legal/data-inventory.js';

/*
 * Migration 527 (owner, 2026-12-08): Twitch channel point redemptions are kept 365 days, and every place that states
 * the limit says so: migration 497 (re-runnable, so it must not write 90 again), /privacy and /legal/data.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

test('527: one re-runnable row, 365 days on redeemed_at', () => {
    assert.deepEqual(RETENTION_ROWS.map(([t, c, d]) => [t, c, d]), [['twitch_redemption_events', 'redeemed_at', 365]]);
    assert.ok(read('migrations/527_redemption_retention_365.js').includes('ON DUPLICATE KEY UPDATE'), 'safe to run twice');
});

test('497 writes the same 365 days, so re-running it does not shorten redemptions again', () => {
    const src = read('migrations/497_privacy_retention.js');
    assert.ok(src.includes("['twitch_redemption_events', 'redeemed_at', 365,"));
    assert.ok(!src.includes("['twitch_redemption_events', 'redeemed_at', 90,"));
});

test('/legal/data lists redemptions on their own row at 365 days, not in the 90-day viewer events row', () => {
    const rows = CATEGORIES.flatMap((c) => c.rows);
    const own = rows.filter((r) => r.retention?.table === 'twitch_redemption_events');
    assert.equal(own.length, 1);
    assert.equal(own[0].retention.days, 365);
    const events = rows.find((r) => r.retention?.table === 'twitch_chat_notifications');
    assert.ok(events && !/redemption/i.test(events.data), 'the 90-day row no longer mentions redemptions');
});

test('/privacy says 365 days for channel point redemptions', () => {
    const privacy = read('dashboard/views/privacy-tailwind.ejs');
    const i = privacy.indexOf('Twitch channel point redemptions for connected channels');
    assert.ok(i > 0, '/privacy has its own redemptions row');
    assert.ok(privacy.slice(i, i + 300).includes('<td>365 days</td>'));
    const j = privacy.indexOf('viewer-level Twitch events (chat notifications');
    assert.ok(j > 0 && !privacy.slice(j, j + 300).includes('channel point redemptions'), 'the 90-day row no longer lists them');
});
