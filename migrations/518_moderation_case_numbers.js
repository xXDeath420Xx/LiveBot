/**
 * Migration 518 — per-server moderation case numbers and the public action line (a server's takeover, part 4).
 * Live side: core/infraction-cases.js (numbers), core/moderation-manager.js (mod-log card, public line).
 *
 *   moderation_case_counters (guild_id PK, last_case)  the last case number handed out in each server. New records
 *                       take the next one with UPDATE ... LAST_INSERT_ID(last_case + 1) in the same transaction as the
 *                       INSERT, so concurrent actions never share a number.
 *   infractions.case_number INT UNSIGNED NULL  + UNIQUE KEY uniq_infractions_guild_case (guild_id, case_number)
 *                       (NULLs do not collide, so unnumbered rows are allowed while the backfill runs).
 *   moderation_config.public_action_reply TINYINT(1) NOT NULL DEFAULT 0  when 1, /ban and /admin mod ban, kick, unban,
 *                       mute (timeout) and warn also post a short line in the channel ("**name** was banned. Reason").
 *                       0 for every server, so nothing changes until a server switches it on (Moderation page).
 *
 * BACKFILL (core/infraction-cases.js backfillCaseNumbers): every row with case_number NULL is numbered per server in
 * the order it was created (created_at, then id), in batches of BATCH rows. Each batch is one transaction that locks
 * the server's counter, takes its block of numbers and numbers the rows, so a failed batch rolls back whole and the
 * backfill can run while the bot is recording new actions without ever reusing a number. It only touches rows still
 * NULL, so it is safe to repeat: the bot runs it again at every start (events/ready.js), which numbers the rows the
 * previous process wrote between this migration and the restart.
 *
 * Additive and idempotent (CREATE TABLE IF NOT EXISTS, ADD COLUMN IF NOT EXISTS, index checked first). Tables that do
 * not exist are skipped.
 */
import { backfillCaseNumbers, BACKFILL_BATCH } from '../core/infraction-cases.js';

export const BATCH = BACKFILL_BATCH;
export { backfillCaseNumbers };

async function hasTable(db, table) {
    const [t] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return t.length > 0;
}

async function hasIndex(db, table, index) {
    const [t] = await db.query(
        'SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1',
        [table, index]);
    return t.length > 0;
}

export async function up(db) {
    await db.query(`CREATE TABLE IF NOT EXISTS moderation_case_counters (
        guild_id VARCHAR(32) NOT NULL,
        last_case INT UNSIGNED NOT NULL DEFAULT 0,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (guild_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    if (await hasTable(db, 'infractions')) {
        await db.query('ALTER TABLE infractions ADD COLUMN IF NOT EXISTS case_number INT UNSIGNED NULL DEFAULT NULL');
        if (!(await hasIndex(db, 'infractions', 'uniq_infractions_guild_case'))) {
            await db.query('ALTER TABLE infractions ADD UNIQUE KEY uniq_infractions_guild_case (guild_id, case_number)');
        }
        const n = await backfillCaseNumbers(db);
        if (n) console.log(`migration 518: numbered ${n} existing moderation record(s)`);
    }

    if (await hasTable(db, 'moderation_config')) {
        await db.query('ALTER TABLE moderation_config ADD COLUMN IF NOT EXISTS public_action_reply TINYINT(1) NOT NULL DEFAULT 0');
    }
}

export async function down(db) {
    if (await hasTable(db, 'moderation_config')) {
        await db.query('ALTER TABLE moderation_config DROP COLUMN IF EXISTS public_action_reply');
    }
    if (await hasTable(db, 'infractions')) {
        if (await hasIndex(db, 'infractions', 'uniq_infractions_guild_case')) {
            await db.query('ALTER TABLE infractions DROP INDEX uniq_infractions_guild_case');
        }
        await db.query('ALTER TABLE infractions DROP COLUMN IF EXISTS case_number');
    }
    await db.query('DROP TABLE IF EXISTS moderation_case_counters');
}

export default { up, down, backfillCaseNumbers, BATCH };
