/*
 * Migration 529: redemption events keep the redeemer's Twitch user id (and display name), old rows are filled from
 * twitch_chatter_sightings, and the !redeems built-in row is added. DB test (tests/ci-db-list.txt): throwaway tables
 * r529_<hex> made LIKE the real ones and dropped afterwards.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { DEFAULT_COMMANDS } from '../core/stream-bot/channel-basics/defaults.js';

const pool = (await import('../utils/db.js')).default;
// imported inside each test so a missing/broken migration fails the test instead of the whole file
const mig = () => import('../migrations/529_redemption_redeemer_id.js');
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test.after(async () => { await pool.end().catch(() => {}); });

test('529: idempotent DDL, one frozen chat row', async () => {
    const { CHAT_COMMAND_ROW } = await mig();
    const src = read('migrations/529_redemption_redeemer_id.js');
    assert.match(src, /ADD COLUMN IF NOT EXISTS redeemer_user_id VARCHAR\(64\)/);
    assert.match(src, /ADD COLUMN IF NOT EXISTS redeemer_user_name VARCHAR\(100\)/);
    assert.match(src, /ADD INDEX IF NOT EXISTS idx_redeemer_user \(redeemer_user_id\)/);
    assert.match(src, /INSERT IGNORE INTO tokes_global_command_config/);
    assert.ok(Object.isFrozen(CHAT_COMMAND_ROW));
    assert.deepEqual([...CHAT_COMMAND_ROW], ['redeems', '[]', 'utility', 'How many times you redeemed a channel point reward (Twitch)', 10]);
});

test('529: the chat row matches DEFAULT_COMMANDS', async () => {
    const { CHAT_COMMAND_ROW } = await mig();
    const d = DEFAULT_COMMANDS.find((c) => c.key === 'redeems');
    assert.deepEqual([CHAT_COMMAND_ROW[0], CHAT_COMMAND_ROW[3], CHAT_COMMAND_ROW[4]], ['redeems', d.description, d.cooldown]);
});

test('529 fills ids from sightings on the same channel, never for a login with two ids', async () => {
    const { addRedeemerColumns, backfillRedeemerIds } = await mig();
    const hex = crypto.randomBytes(4).toString('hex');
    const t = `r529_${hex}`;
    const s = `r529s_${hex}`;
    try {
        await pool.query(`CREATE TABLE ${t} LIKE twitch_redemption_events`);
        await pool.query(`CREATE TABLE ${s} LIKE twitch_chatter_sightings`);
        await addRedeemerColumns(pool, t);
        await addRedeemerColumns(pool, t); // twice: no error
        const [cols] = await pool.query(`SHOW COLUMNS FROM ${t}`);
        const names = cols.map((c) => c.Field);
        assert.ok(names.indexOf('redeemer_user_id') === names.indexOf('redeemer_user_login') + 1);
        assert.ok(names.indexOf('redeemer_user_name') === names.indexOf('redeemer_user_id') + 1);
        const [idx] = await pool.query(`SHOW INDEX FROM ${t} WHERE Column_name = 'redeemer_user_id'`);
        assert.equal(idx.length, 1);

        const ins = (b, l) => pool.query(`INSERT INTO ${t} (broadcaster_id, reward_id, redeemer_user_login, status, redeemed_at) VALUES (?, 'r1', ?, 'fulfilled', NOW())`, [b, l]);
        await ins('B', 'oldname'); await ins('B', 'dup'); await ins('OTHER', 'oldname');
        const sight = (b, id, l, dn) => pool.query(`INSERT INTO ${s} (broadcaster_id, chatter_user_id, chatter_user_login, chatter_display_name, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, NOW(), NOW())`, [b, id, l, dn]);
        await sight('B', '111', 'oldname', 'OldName'); await sight('B', '7', 'dup', 'Dup'); await sight('B', '8', 'dup', 'Dup');

        assert.equal(await backfillRedeemerIds(pool, { table: t, sightings: s }), 1);
        const [rows] = await pool.query(`SELECT broadcaster_id b, redeemer_user_login l, redeemer_user_id id, redeemer_user_name n FROM ${t}`);
        const get = (b, l) => rows.find((r) => r.b === b && r.l === l);
        assert.deepEqual([get('B', 'oldname').id, get('B', 'oldname').n], ['111', 'OldName']);
        assert.equal(get('B', 'dup').id, null);
        assert.equal(get('OTHER', 'oldname').id, null);
        // re-running changes nothing (only NULL ids are filled)
        assert.equal(await backfillRedeemerIds(pool, { table: t, sightings: s }), 0);
    } finally {
        await pool.query(`DROP TABLE IF EXISTS ${t}`).catch(() => {});
        await pool.query(`DROP TABLE IF EXISTS ${s}`).catch(() => {});
    }
});
