/*
 * Per-server case numbers for moderation records (a server's takeover, part 4; migration 518).
 *
 * Every infractions row gets case_number: 1, 2, 3 ... counted separately in each server, the way Dyno shows
 * "Case 98 | Ban | name". The number comes from one counter row per server (moderation_case_counters), bumped with
 * UPDATE ... SET last_case = LAST_INSERT_ID(last_case + 1) inside the same transaction as the INSERT, so two bans at
 * the same moment can never get the same number (the counter row is locked until the record is in) and a record that
 * fails to save takes no number with it. A UNIQUE KEY (guild_id, case_number) backs that up.
 *
 * insertInfraction is the only place new rows are added to infractions (putCaseBack returns a removed one): moderation commands (core/moderation-manager.js
 * logInfraction), escalation rules, automod's spam ladder, and the raid, self-bot and adaptive-spam detectors all go
 * through it (tests/moderation-case-numbers.test.js keeps it that way).
 *
 * The id column stays what it was (the table's own auto-increment); only what people see changes.
 */
import pool from '../utils/db.js';

/*
 * Why the UPDATE comes first: MariaDB 11.8 (production and CI) has innodb_snapshot_isolation on, so a transaction that
 * READS the counter row and then updates it after another action changed it fails with "Record has changed since last
 * read". The UPDATE is a locking read of the newest value; as the transaction's first statement it has no older
 * snapshot to conflict with, and it holds the row until COMMIT, which is what serialises the numbers.
 */

/**
 * Advance a server's counter by `n` and return the first of the `n` numbers, or null when the server has no counter.
 * Runs on one connection: LAST_INSERT_ID() is per connection.
 */
async function bump(conn, gid, n) {
    const [res] = await conn.execute(
        'UPDATE moderation_case_counters SET last_case = LAST_INSERT_ID(last_case + ?) WHERE guild_id = ?', [n, gid]);
    // No row changed would leave LAST_INSERT_ID() at whatever this pooled connection last inserted: never use that.
    if (Number(res?.affectedRows) !== 1) return null;
    const [[row]] = await conn.query('SELECT LAST_INSERT_ID() AS last');
    const last = Number(row?.last);
    if (!Number.isInteger(last) || last < n) throw new Error(`case counter for ${gid} returned ${row?.last}`);
    return last - n + 1;
}

/**
 * Create a server's counter, starting after the highest number already on its records (rows numbered by migration
 * 518, or a counter that was lost), so numbers never repeat. Run it outside a transaction. Two first-ever actions at
 * once both compute the same start; one row wins and the other INSERT is ignored.
 */
export async function seedCaseCounter(conn, guildId) {
    const gid = String(guildId);
    const [[top]] = await conn.execute('SELECT COALESCE(MAX(case_number), 0) AS n FROM infractions WHERE guild_id = ?', [gid]);
    await conn.execute('INSERT IGNORE INTO moderation_case_counters (guild_id, last_case) VALUES (?, ?)', [gid, Number(top?.n) || 0]);
}

/**
 * Reserve `count` consecutive case numbers for a server and return the first.
 * @param {{ execute: Function, query: Function }} conn  a single connection (not a pool)
 * @param {string} guildId
 * @param {number} [count=1]
 * @returns {Promise<number>}
 */
export async function reserveCaseNumbers(conn, guildId, count = 1) {
    const n = Number(count);
    if (!Number.isInteger(n) || n < 1) throw new Error(`reserveCaseNumbers: count must be a whole number above 0, not ${count}`);
    const gid = String(guildId);
    let first = await bump(conn, gid, n);
    if (first === null) {
        await seedCaseCounter(conn, gid);
        first = await bump(conn, gid, n);
    }
    if (first === null) throw new Error(`case counter for ${gid} could not be advanced`);
    return first;
}

/**
 * Reasons the spam protections write, read again where a server counts spam cases towards its escalation rules
 * (core/escalation-manager.js): a Message spam rule with an action of its own, and adaptive spam.
 */
export const MESSAGE_SPAM_REASON = 'Automod: Message spam rule.';
export const adaptiveSpamReason = (action) => `Automatic spam detection: ${action}`;

/** Lock wait / deadlock / snapshot conflicts: the whole transaction can simply run again. */
const RETRYABLE = new Set([1020, 1205, 1213]);   // ER_CHECKREAD, ER_LOCK_WAIT_TIMEOUT, ER_LOCK_DEADLOCK
const ATTEMPTS = 4;

/**
 * Add one moderation record with the server's next case number, in one transaction with the counter (a record that
 * fails to save gives its number back).
 * @param {{ guildId: string, userId: string, moderatorId: string, type: string, reason?: string|null,
 *           durationMinutes?: number|null, expiresAt?: Date|null }} record
 * @param {{ getConnection: Function }} [db]  the pool (tests pass their own)
 * @returns {Promise<{ id: number, caseNumber: number }>}  throws when nothing was saved
 */
export async function insertInfraction(record, db = pool) {
    const { guildId, userId, moderatorId, type } = record;
    const gid = String(guildId);
    const conn = await db.getConnection();
    try {
        for (let attempt = 1; ; attempt++) {
            await conn.beginTransaction();
            try {
                const caseNumber = await bump(conn, gid, 1);
                if (caseNumber === null) {
                    // The server's first record since migration 518: make its counter outside this transaction.
                    await conn.rollback();
                    if (attempt >= ATTEMPTS) throw new Error(`case counter for ${gid} could not be created`);
                    await seedCaseCounter(conn, gid);
                    continue;
                }
                const [res] = await conn.execute(
                    `INSERT INTO infractions (guild_id, user_id, moderator_id, type, reason, duration_minutes, expires_at, case_number)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [gid, String(userId), String(moderatorId), type, record.reason ?? null,
                        record.durationMinutes ?? null, record.expiresAt ?? null, caseNumber]);
                await conn.commit();
                return { id: res.insertId, caseNumber };
            } catch (error) {
                await conn.rollback().catch(() => {});
                if (attempt < ATTEMPTS && isCaseNumberClash(error)) {
                    // The counter is behind a number already on a record (restored backup, a hand-made row):
                    // move it past the highest one, outside the transaction, and take the next number.
                    await resyncCaseCounter(conn, gid);
                    continue;
                }
                if (RETRYABLE.has(Number(error?.errno)) && attempt < ATTEMPTS) continue;
                throw error;
            }
        }
    } finally {
        conn.release();
    }
}

// ── one case, after it was recorded (the member page of the dashboard) ─────────────────────────────

const CASE_COLUMNS = 'id, guild_id, user_id, moderator_id, type, reason, duration_minutes, created_at, expires_at, is_active, case_number';

/** A member's cases, newest first, and how many there are. */
export async function casesOf(guildId, userId, { limit = 100, db = pool } = {}) {
    const at = [String(guildId), String(userId)];
    const [rows] = await db.query(`SELECT ${CASE_COLUMNS} FROM infractions WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`, [...at, limit]);
    if (rows.length < limit) return { rows, total: rows.length };
    const [[count]] = await db.query('SELECT COUNT(*) AS n FROM infractions WHERE guild_id = ? AND user_id = ?', at);
    return { rows, total: Number(count.n) };
}

/** One case of this server, or null. */
export async function caseById(guildId, id, db = pool) {
    const [rows] = await db.query(`SELECT ${CASE_COLUMNS} FROM infractions WHERE guild_id = ? AND id = ?`, [String(guildId), Number(id)]);
    return rows[0] ?? null;
}

/** Each says whether there was such a case. */
export async function setCaseReason(guildId, id, reason, db = pool) {
    const [res] = await db.query('UPDATE infractions SET reason = ? WHERE guild_id = ? AND id = ?', [reason, String(guildId), Number(id)]);
    return res.affectedRows > 0;
}
export async function deleteCase(guildId, id, db = pool) {
    const [res] = await db.query('DELETE FROM infractions WHERE guild_id = ? AND id = ?', [String(guildId), Number(id)]);
    return res.affectedRows > 0;
}

/** Put a removed case back as it was, its number included. False when it is there (again). */
export async function putCaseBack(row, db = pool) {
    const cols = CASE_COLUMNS.split(', ');
    const dates = new Set(['created_at', 'expires_at']);   // text again after they were kept as JSON
    const [res] = await db.query(`INSERT IGNORE INTO infractions (${CASE_COLUMNS}) VALUES (${cols.map(() => '?').join(', ')})`,
        cols.map((c) => (dates.has(c) && row[c] ? new Date(row[c]) : row[c] ?? null)));
    return res.affectedRows > 0;
}

/** ER_DUP_ENTRY on the (guild_id, case_number) key: the number handed out is already on a record. */
export function isCaseNumberClash(error) {
    return Number(error?.errno) === 1062 && /uniq_infractions_guild_case/.test(String(error?.message || error?.sqlMessage || ''));
}

/**
 * Move a server's counter to at least its highest recorded number. Two statements, not one UPDATE with a subquery:
 * a statement that reads infractions before it locks the counter could trip snapshot isolation.
 */
export async function resyncCaseCounter(conn, guildId) {
    const gid = String(guildId);
    const [[top]] = await conn.execute('SELECT COALESCE(MAX(case_number), 0) AS n FROM infractions WHERE guild_id = ?', [gid]);
    await conn.execute('UPDATE moderation_case_counters SET last_case = GREATEST(last_case, ?) WHERE guild_id = ?', [Number(top?.n) || 0, gid]);
}

// ── numbering rows that have none (migration 518 and every bot start) ───────────────────────────

export const BACKFILL_BATCH = 500;

/**
 * Number every infractions row whose case_number is NULL, per server, oldest first (created_at, then id). Each batch
 * is one transaction that locks the server's counter first, the same order a live insertInfraction locks things in,
 * so it can run while the bot records new actions; two backfills at once queue on the counter instead of both
 * numbering the same rows. A batch that fails rolls back whole (no numbers lost). Only NULL rows are touched, so it
 * is safe to run again and again. Returns how many rows it numbered.
 * @param {{ query: Function, getConnection: Function }} [db]
 */
export async function backfillCaseNumbers(db = pool, { batch = BACKFILL_BATCH } = {}) {
    const [guilds] = await db.query('SELECT DISTINCT guild_id FROM infractions WHERE case_number IS NULL');
    if (!guilds.length) return 0;
    let numbered = 0;
    const conn = await db.getConnection();
    try {
        for (const { guild_id: guildId } of guilds) {
            const gid = String(guildId);
            const [have] = await conn.query('SELECT 1 FROM moderation_case_counters WHERE guild_id = ?', [gid]);
            if (!have.length) await seedCaseCounter(conn, gid);
            for (let attempt = 1; ;) {
                let done = false;
                await conn.beginTransaction();
                try {
                    // Locking reads only: they see the newest rows and open no snapshot to conflict with.
                    const [lock] = await conn.query('SELECT last_case FROM moderation_case_counters WHERE guild_id = ? FOR UPDATE', [gid]);
                    if (!lock.length) throw new Error(`case counter for ${gid} is missing`);
                    const [rows] = await conn.query(
                        'SELECT id FROM infractions WHERE guild_id = ? AND case_number IS NULL ORDER BY created_at, id LIMIT ? FOR UPDATE',
                        [gid, batch]);
                    if (rows.length) {
                        const first = await bump(conn, gid, rows.length);
                        if (first === null) throw new Error(`case counter for ${gid} could not be advanced`);
                        const ids = rows.map((r) => r.id);
                        const [res] = await conn.query(
                            `UPDATE infractions SET case_number = CASE id ${ids.map(() => 'WHEN ? THEN ?').join(' ')} END
                             WHERE id IN (?) AND case_number IS NULL`,
                            [...ids.flatMap((id, i) => [id, first + i]), ids]);
                        numbered += Number(res?.affectedRows) || 0;
                    }
                    await conn.commit();
                    done = rows.length < batch;
                } catch (error) {
                    await conn.rollback().catch(() => {});
                    if (RETRYABLE.has(Number(error?.errno)) && attempt++ < ATTEMPTS) continue;
                    throw error;
                }
                if (done) break;
                attempt = 1;
            }
        }
    } finally {
        conn.release();
    }
    return numbered;
}

/** True when migration 518 has run here (the column and the counter table exist). */
export async function caseNumbersReady(db = pool) {
    const [rows] = await db.query(
        `SELECT
            (SELECT COUNT(*) FROM information_schema.COLUMNS
              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'infractions' AND COLUMN_NAME = 'case_number') AS col,
            (SELECT COUNT(*) FROM information_schema.TABLES
              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'moderation_case_counters') AS tbl`);
    return Number(rows?.[0]?.col) > 0 && Number(rows?.[0]?.tbl) > 0;
}

/**
 * Number the rows the previous bot process wrote between migration 518 and its restart (and any other NULL row).
 * Called from events/ready.js by the default bot; runs once per process, never throws, logs what it did.
 * Skipped quietly before migration 518 has run.
 * @returns {Promise<number|null>} rows numbered, or null when skipped or failed
 */
let backfillStarted = false;
export async function runCaseNumberBackfill({ db = pool, logger = null, force = false } = {}) {
    if (backfillStarted && !force) return null;
    backfillStarted = true;
    try {
        if (!(await caseNumbersReady(db))) {
            logger?.debug?.('[CaseNumbers] migration 518 has not run here; nothing to number');
            return null;
        }
        const n = await backfillCaseNumbers(db);
        if (n) logger?.info?.(`[CaseNumbers] numbered ${n} moderation record(s) that had no case number`);
        return n;
    } catch (error) {
        logger?.warn?.(`[CaseNumbers] backfill failed (records keep working; they are numbered on the next start): ${error.message}`);
        return null;
    }
}

// ── what people see ───────────────────────────────────────────────────────────────────────────────

/** infractions.type → the word on the mod-log card ("Mute" is a Discord timeout, as everywhere in the bot). */
export const CASE_TYPE_LABEL = Object.freeze({
    Ban: 'Ban', Unban: 'Unban', Kick: 'Kick', Mute: 'Mute', Unmute: 'Unmute', Warn: 'Warn',
    ClearInfractions: 'Clear infractions', RaidDetection: 'Raid detection', SelfbotDetection: 'Self-bot detection',
    AdaptiveSpam: 'Spam', AntiSpam: 'Spam filter', Note: 'Note',
});

/**
 * The mod-log card's title: "Case 12 | Ban | name" (Dyno's layout). Without a number (a row from before migration 518
 * that was never numbered) it is the old "Ban Issued". Discord caps embed titles at 256 characters.
 */
export function caseTitle(caseNumber, type, userName) {
    const label = CASE_TYPE_LABEL[type] || String(type || 'Action');
    const n = Number(caseNumber);
    if (!Number.isInteger(n) || n < 1) return `${label} Issued`.slice(0, 256);
    const name = String(userName || '').trim() || 'unknown member';
    return `Case ${n} | ${label} | ${name}`.slice(0, 256);
}

/** How a record is named in lists and server logs: "Case 12", or "#id" for an unnumbered old row. */
export function caseRef(row) {
    const n = Number(row?.case_number ?? row?.caseNumber);
    if (Number.isInteger(n) && n > 0) return `Case ${n}`;
    return row?.id != null ? `#${row.id}` : null;
}
