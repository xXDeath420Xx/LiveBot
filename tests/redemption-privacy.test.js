import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Redemptions are keyed by the viewer's Twitch account id (migration 529), so a linked Twitch account's /privacy export
 * and delete reach them, and /privacy + /legal/data say what is kept.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

function fakeDb() {
    const calls = [];
    return { calls, query: async (sql, params) => { calls.push({ sql, params }); return [Object.assign([], { affectedRows: 2 })]; } };
}

test('platform delete removes redemption rows by redeemer_user_id', async () => {
    const { platformDelete } = await import('../core/platform-account-privacy.js');
    const db = fakeDb();
    const { deleted } = await platformDelete(db, [{ platform: 'twitch', id: '111' }]);
    const c = db.calls.find((x) => /DELETE FROM `twitch_redemption_events` WHERE `redeemer_user_id` IN \(\?\)/.test(x.sql));
    assert.ok(c, 'a delete by redeemer_user_id ran');
    assert.deepEqual(c.params.flat(), ['111']);
    assert.equal(deleted.twitch_redemption_events, 2);
});

test('a Kick account never deletes redemption rows', async () => {
    const { platformDelete } = await import('../core/platform-account-privacy.js');
    const db = fakeDb();
    await platformDelete(db, [{ platform: 'kick', id: '111' }]);
    assert.ok(!db.calls.some((x) => /twitch_redemption_events/.test(x.sql)));
});

test('the export reads redemption rows by redeemer_user_id', async () => {
    const { PLATFORM_TABLES } = await import('../core/platform-account-privacy.js');
    const spec = PLATFORM_TABLES.find((t) => t.table === 'twitch_redemption_events');
    assert.ok(spec);
    assert.equal(spec.column, 'redeemer_user_id');
    assert.equal(spec.platform, 'twitch');
    assert.equal(spec.kind, 'delete');
});

test('classified for the platform module', async () => {
    const { TABLE_MAP } = await import('../core/privacy-map.js');
    assert.equal(TABLE_MAP.twitch_redemption_events.module, 'platform');
    assert.deepEqual(TABLE_MAP.twitch_redemption_events.columns, ['redeemer_user_id']);
});

test('the schema snapshot knows the new column', () => {
    const snap = JSON.parse(read('tests/fixtures/privacy-schema-columns.json')).tables;
    assert.deepEqual(snap.twitch_redemption_events, ['redeemer_user_id']);
});

test('/privacy and /legal/data name the Twitch account ID; 365 days unchanged', async () => {
    const { CATEGORIES } = await import('../dashboard/content/legal/data-inventory.js');
    const row = CATEGORIES.flatMap((c) => c.rows).find((r) => r.retention?.table === 'twitch_redemption_events');
    assert.ok(row);
    assert.ok(row.data.includes('Twitch account ID, login and display name'));
    assert.equal(row.retention.days, 365);
    assert.ok(row.purpose.includes('the !redeems chat command and /redeems in Discord'));
    const privacy = read('dashboard/views/privacy-tailwind.ejs');
    const i = privacy.indexOf('Twitch channel point redemptions for connected channels');
    assert.ok(i > 0);
    const rowText = privacy.slice(i, i + 300);
    assert.ok(rowText.includes('Twitch account ID, login and display name'));
    assert.ok(rowText.includes('<td>365 days</td>'));
    assert.ok(privacy.includes('Last updated December 20, 2026'));   // December 20: viewer opt-out (was December 10: the chat bot list)
    assert.ok(privacy.includes('December 8, 2026 (channel point counts):'));
});
