import cron from '../core/schedule.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { planGuildSweeps, GUILD_RETENTION_EVENT_TYPE } from '../core/guild-log-retention.js';
import { pruneEvidenceCache } from '../core/evidence-capture.js';
import { pruneServerImageFiles } from '../core/server-image-uploads.js';
import { childrenOf, deleteChildrenWhereSql } from '../core/child-tables.js';

/**
 * Enforce the retention windows in `data_retention_policy`.
 *
 * The database reached 1.41 GB with no retention at all. A third of it was
 * `cfx_worker_logs`: 2.97 million rows and 469 MB of debug output for a minigame
 * with five active players.
 *
 * ## Why deletion is batched
 *
 * `DELETE FROM cfx_worker_logs WHERE performed_at < ?` on a first run would
 * match roughly 2.9 million rows in a single statement. InnoDB holds row locks
 * for the whole transaction and builds an undo log the same size, so that one
 * statement can stall every writer to the table for minutes and balloon the
 * undo tablespace. Since this shares a database with 41 live bots, that is a
 * self-inflicted outage.
 *
 * So it deletes in bounded batches with a pause between them, and stops after a
 * per-table cap. The backlog drains over several nights instead of one long
 * lock. Steady state is far below the cap, so after the first few runs each
 * table finishes in one batch.
 *
 * ## Why it never derives the SQL from user input
 *
 * Table and column names cannot be parameterised, so they are validated against
 * information_schema before being interpolated. The policy table is only
 * writable by a migration today, but "only an admin can write it" is not a
 * reason to build a SQL-injection sink and hope.
 *
 * ## Per-guild windows (log_retention_policy)
 *
 * After the bot-wide pass, servers that chose a SHORTER window for their own message or
 * moderation logs (dashboard "Log retention" card, migration 288) get a second, guild-scoped
 * pass. core/guild-log-retention.js decides what applies: a guild value at or above the
 * bot-wide cap changes nothing, so a server can never keep data longer than the cap. These
 * deletes use the (guild_id, timestamp) indexes from migration 288 and the same batching.
 *
 * Finally the private image cache behind deleted-image evidence is pruned
 * (core/evidence-capture.js).
 *
 * ## Platform-scoped rows (YouTube, migration 481)
 *
 * data_retention_policy has one row per table, but YouTube API data may be kept 30 days at most (YouTube API Services
 * Developer Policies III.E.4) while the same stream bot tables keep Twitch and Kick rows longer. A policy row named
 * `<table>__youtube` sweeps only that table's YouTube rows, with a fixed condition from SCOPED_GUARDS (never from the
 * policy table); the plain `<table>` row keeps sweeping everything else on its own window.
 */

const BATCH_SIZE = 5000;
const MAX_BATCHES_PER_TABLE = 40;   // 200k rows/table/night
const MAX_BATCHES_PER_GUILD_TABLE = 20;   // 100k rows/guild/table/night
const PAUSE_BETWEEN_BATCHES_MS = 250;

const SAFE_IDENTIFIER = /^[A-Za-z0-9_]+$/;

/**
 * Extra conditions for a table's bot-wide sweep, on top of `<column> < cutoff`. Fixed SQL, never from
 * the policy table. H-687: a modmail thread is only deleted once it is closed (its closed_at is NULL
 * while open, so the date test already skips it; this keeps a reopened or half-written row safe too).
 */
const SWEEP_GUARDS = Object.freeze({
    modmail_threads: "`status` = 'closed'",
    // H-762 (migration 462): historical follows (2026-10-28, no longer collected) are kept while their broadcaster still
    // has a CertiFried Twitch connection, and swept once none is left.
    twitch_user_follows: followsGuard('twitch_user_follows'),
    // Own voice (migration 476): a recording row is only deleted once the voice janitor has removed its encrypted file
    // (core/voice-clone/service.js runJanitor, 7 days after training, 30 days at most), and a voice row only once
    // deleteVoice() has removed its files, key and voiceprint (the janitor deletes voices idle for 365 days).
    voice_clone_samples: "`status` = 'purged' AND `file_name` IS NULL",
    voice_clone_voices: "`status` = 'deleted' AND `files_removed_at` IS NOT NULL",
    // Alt detection (migration 522): a ban's profile stays while the ban stands (the unban deletes it) and the shared
    // ban list's profiles follow that list (core/alt-detection.js refreshGlobal), so only kick and protection-removal
    // rows age out. A "not an alt" decision is kept while the account it was matched with is still watched, so the
    // pair is never flagged again; once that account is gone it ages out like any other flag.
    alt_watchlist: "`source` IN ('kick', 'protection')",
    // Copies of erased messages (migration 687). The same table keeps posts removed when CertiFried replaced another bot: those stay.
    takeover_archived_messages: '`purge_job_id` IS NOT NULL',
    // Answers to an event card (migration 665) stay while the event is still to come, however early they were given.
    steam_game_night_rsvps: "NOT EXISTS (SELECT 1 FROM steam_game_nights n WHERE n.id = `steam_game_night_rsvps`.`night_id` AND n.closed_at IS NULL AND n.starts_at > NOW())",
    event_date_votes: "NOT EXISTS (SELECT 1 FROM event_date_polls p WHERE p.id = `event_date_votes`.`poll_id` AND p.closed_at IS NULL)",   // migration 792: while the poll is open
    alt_flags: "(`status` <> 'dismissed' OR NOT EXISTS (SELECT 1 FROM alt_watchlist w WHERE w.user_id = `alt_flags`.`matched_user_id`"
        + " AND w.guild_id IN (`alt_flags`.`guild_id`, 'global')))",
});

/**
 * Lifetime totals (privacy 2026-11-22, migration 497): message_stats (180 days) and voice_activity (365 days) are rolled
 * up per member and server into member_activity_totals before their rows are deleted, so all-time figures (stat roles,
 * /stats, voice totals) survive the retention window. Each batch is one transaction: pick the oldest expired ids, add
 * their sums, delete exactly those ids. Fixed SQL; `t` is the validated table name.
 */
export const ROLLUPS = Object.freeze({
    message_stats: {
        idColumn: 'id',
        add: (t) => `INSERT INTO member_activity_totals (guild_id, user_id, messages, characters, words, rolled_messages_through)
            SELECT guild_id, user_id, SUM(message_count), SUM(character_count), SUM(word_count), MAX(stat_date)
              FROM \`${t}\` WHERE id IN (?) AND guild_id IS NOT NULL AND user_id IS NOT NULL GROUP BY guild_id, user_id
            ON DUPLICATE KEY UPDATE messages = messages + VALUES(messages), characters = characters + VALUES(characters),
              words = words + VALUES(words), rolled_messages_through = GREATEST(COALESCE(rolled_messages_through, VALUES(rolled_messages_through)), VALUES(rolled_messages_through))`,
    },
    voice_activity: {
        idColumn: 'id',
        add: (t) => `INSERT INTO member_activity_totals (guild_id, user_id, voice_seconds, voice_sessions, rolled_voice_through)
            SELECT guild_id, user_id, SUM(COALESCE(duration, 0)), COUNT(*), MAX(joined_at)
              FROM \`${t}\` WHERE id IN (?) AND guild_id IS NOT NULL AND user_id IS NOT NULL GROUP BY guild_id, user_id
            ON DUPLICATE KEY UPDATE voice_seconds = voice_seconds + VALUES(voice_seconds), voice_sessions = voice_sessions + VALUES(voice_sessions),
              rolled_voice_through = GREATEST(COALESCE(rolled_voice_through, VALUES(rolled_voice_through)), VALUES(rolled_voice_through))`,
    },
});

/** Roll up and delete one batch of expired rows; returns how many were deleted. */
async function rollupBatch(db, tableName, column, retainDays, extra, rollup) {
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const [ids] = await conn.query(
            `SELECT \`${rollup.idColumn}\` AS id FROM \`${tableName}\`
              WHERE \`${column}\` < DATE_SUB(NOW(), INTERVAL ? DAY)${extra ? ` AND ${extra}` : ''}
              ORDER BY \`${column}\` LIMIT ? FOR UPDATE`, [retainDays, BATCH_SIZE]);
        if (!ids.length) { await conn.commit(); return 0; }
        const list = ids.map((r) => r.id);
        await conn.query(rollup.add(tableName), [list]);
        const [del] = await conn.query(`DELETE FROM \`${tableName}\` WHERE \`${rollup.idColumn}\` IN (?)`, [list]);
        await conn.commit();
        return del.affectedRows;
    } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
    } finally {
        conn.release();
    }
}

/** The twitch_user_follows guard for a table name (tests sweep a throwaway copy with it). */
export function followsGuard(table) {
    if (!SAFE_IDENTIFIER.test(table)) throw new Error('bad table name');
    const f = `\`${table}\`.\`follower_id\``;
    return `NOT EXISTS (SELECT 1 FROM twitch_role_sync_config c WHERE c.broadcaster_twitch_id = ${f})`
        + ` AND NOT EXISTS (SELECT 1 FROM twitch_oauth_accounts o WHERE o.twitch_user_id = ${f})`
        + ` AND NOT EXISTS (SELECT 1 FROM stream_platform_accounts a WHERE a.platform = 'twitch' AND a.platform_user_id = ${f})`;
}

/** The extra WHERE condition for a table's sweep, or null. */
export function sweepGuard(tableName) {
    return SWEEP_GUARDS[tableName] ?? null;
}

/**
 * `<table>__<scope>` policy rows: the table they sweep and the fixed condition that picks the rows. Only the pairs listed
 * here exist; any other name with `__` is treated as a stale row and skipped.
 */
export const SCOPE_SEPARATOR = '__';
export const SCOPED_GUARDS = Object.freeze({
    youtube: Object.freeze({
        stream_bot_events: "`platform` = 'youtube'",
        stream_bot_viewers: "`platform` = 'youtube'",
        stream_bot_viewer_history: "`viewer_id` IN (SELECT `id` FROM `stream_bot_viewers` WHERE `platform` = 'youtube')",
        stream_bot_store_redemptions: "`platform` = 'youtube'",
        stream_bot_media_requests: "`platform` = 'youtube'",
        stream_bot_music_requests: "`platform` = 'youtube'",
        stream_bot_music_likes: "`platform` = 'youtube'",
        stream_bot_quotes: "`added_by_platform` = 'youtube'",
    }),
});

/**
 * What a policy row sweeps: { table, guard, scoped } for a plain or a known scoped name, or null for an unknown scoped name.
 * The scoped guard is combined with the table's own SWEEP_GUARDS condition, if it has one.
 */
export function resolvePolicy(name) {
    const n = String(name || '');
    const i = n.lastIndexOf(SCOPE_SEPARATOR);
    if (i <= 0) return { table: n, guard: sweepGuard(n), scoped: null };
    const table = n.slice(0, i);
    const scope = n.slice(i + SCOPE_SEPARATOR.length);
    const g = Object.prototype.hasOwnProperty.call(SCOPED_GUARDS, scope) && Object.prototype.hasOwnProperty.call(SCOPED_GUARDS[scope], table) ? SCOPED_GUARDS[scope][table] : null;
    if (!g) return null;
    const base = sweepGuard(table);
    return { table, guard: base ? `(${base}) AND (${g})` : g, scoped: scope };
}

// HTML ticket transcripts written by core/ticket-manager.js (transcript-<ticket id>-<guild id>.html).
const TRANSCRIPT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'transcripts');
const TRANSCRIPT_FILE = /^transcript-\d+-\d+\.html$/;

// Greeting-card media in dashboard/public/uploads: voice notes (/card/upload-audio), AI covers
// (utils/image-generation.js persistImage, prefix ai_cover_*) and the pages of an imported PDF (dashboard/services/card-pdf-import.js;
// until 2026-12 they were called card_<id>_page_<n>.png, and the PDF itself was kept as birthday_card_<guild>_<ms>.pdf).
const CARD_UPLOAD_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dashboard', 'public', 'uploads');
const CARD_MEDIA_FILE = /^(audio_\d+_[a-z0-9]+\.webm|card_pdf_\d+_\d+_[a-f0-9]+_\d+\.jpg|birthday_card_\d+_\d+\.pdf|ai_cover_[a-z0-9_]+_\d+_[a-z0-9]+\.(?:png|jpe?g|webp|gif))$/;
const CARD_PAGE_FILE = /^card_(\d+)_page_\d+\.png$/;
const CARD_MEDIA_GRACE_MS = 24 * 60 * 60 * 1000;   // a recording or cover made for a card not saved yet

let task = null;

async function loadPolicies() {
    const [rows] = await pool.execute(
        `SELECT table_name, timestamp_column, retain_days
           FROM data_retention_policy
          WHERE enabled = 1 AND retain_days > 0`
    );
    return rows;
}

/**
 * Confirm the table and column exist before interpolating either into SQL.
 * A policy row that has gone stale (table dropped, column renamed) is skipped
 * with a warning rather than throwing and aborting the rest of the sweep.
 */
async function validate(schema, tableName, column) {
    if (!SAFE_IDENTIFIER.test(tableName) || !SAFE_IDENTIFIER.test(column)) return false;

    const [rows] = await pool.execute(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = ? AND table_name = ? AND column_name = ? LIMIT 1`,
        [schema, tableName, column]
    );
    return rows.length > 0;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sweep one policy row (exported for tests: tests/cfx/v2/retention.test.js runs it on throwaway tables).
 * `guard` overrides the table's SWEEP_GUARDS condition (tests/modmail-retention-h687.test.js).
 */
export async function sweepTable(schema, { table_name: policyName, timestamp_column: column, retain_days: retainDays, guard, rollupTable }) {
    const target = resolvePolicy(policyName);
    if (!target) {
        logger.warn(`[Retention] Skipping ${policyName}: not a known scoped policy (stale policy row?)`);
        return { table: policyName, deleted: 0, skipped: true };
    }
    const tableName = target.table;
    const extra = guard === undefined ? target.guard : guard;
    if (!(await validate(schema, tableName, column))) {
        logger.warn(`[Retention] Skipping ${policyName} (${tableName}.${column}): no such table/column (stale policy row?)`);
        return { table: policyName, deleted: 0, skipped: true };
    }

    let deleted = 0;
    let batches = 0;
    const expired = `\`${column}\` < DATE_SUB(NOW(), INTERVAL ? DAY)${extra ? ` AND ${extra}` : ''}`;

    // What only belongs to these rows goes first (a ticket's rating): core/child-tables.js.
    for (const child of childrenOf(tableName)) {
        const [r] = await pool.query(deleteChildrenWhereSql(child, expired), [retainDays]);
        if (r.affectedRows) logger.info(`[Retention] ${child}: removed ${r.affectedRows} row(s) of expired ${tableName}`);
    }

    // Tests pass rollupTable to roll a throwaway table up like the real one.
    const rollup = target.scoped ? null : ROLLUPS[rollupTable || tableName] || null;
    while (batches < MAX_BATCHES_PER_TABLE) {
        if (rollup) {
            const n = await rollupBatch(pool, tableName, column, retainDays, extra, rollup);
            deleted += n;
            batches++;
            if (n < BATCH_SIZE) break;
            await sleep(PAUSE_BETWEEN_BATCHES_MS);
            continue;
        }
        const [result] = await pool.query(
            `DELETE FROM \`${tableName}\` WHERE ${expired} LIMIT ?`,
            [retainDays, BATCH_SIZE]
        );

        deleted += result.affectedRows;
        batches++;

        if (result.affectedRows < BATCH_SIZE) break;   // caught up
        await sleep(PAUSE_BETWEEN_BATCHES_MS);
    }

    const cappedOut = batches >= MAX_BATCHES_PER_TABLE;

    await pool.execute(
        `UPDATE data_retention_policy
            SET last_swept_at = NOW(), last_deleted = ?
          WHERE table_name = ?`,
        [deleted, policyName]
    );

    return { table: policyName, deleted, cappedOut };
}

export async function runRetentionSweep() {
    await sweepBotWide();

    // Independent of the bot-wide pass: one failing (or having nothing to do) must not skip the others.
    await sweepGuildOverrides();

    try {
        await pruneEvidenceCache();
    } catch (error) {
        logger.error(`[Retention] Evidence cache prune failed: ${error.message}`);
    }

    try {
        const files = await pruneTranscriptFiles();
        if (files.deleted) logger.info(`[Retention] transcripts/: removed ${files.deleted} HTML transcript(s) older than ${files.days}d`);
    } catch (error) {
        logger.error(`[Retention] Transcript file prune failed: ${error.message}`);
    }

    try {
        const media = await pruneCardMediaFiles();
        if (media.deleted) logger.info(`[Retention] uploads/: removed ${media.deleted} greeting-card file(s) no card or signature uses`);
    } catch (error) {
        logger.error(`[Retention] Card media prune failed: ${error.message}`);
    }

    // YouTube viewers' places in stream bot line-ups: JSON in the profile settings, not a table row, so no policy row covers
    // them. 30 days after they joined (YouTube API Services, as the __youtube rows above); lineup.js already hides them.
    try {
        const [{ createStore }, { sweepOldYoutube }] = await Promise.all([
            import('../core/stream-bot/store.js'), import('../core/stream-bot/community/lineup-privacy.js'),
        ]);
        const lineups = await sweepOldYoutube({ db: pool, store: createStore({ db: pool }), logger });
        if (lineups.removed) logger.info(`[Retention] stream bot line-ups: removed ${lineups.removed} YouTube place(s) older than 30d from ${lineups.profiles} line-up(s)`);
    } catch (error) {
        logger.error(`[Retention] YouTube line-up sweep failed: ${error.message}`);
    }

    // H-706: replaced bot avatars, welcome banners and schedule images that nothing links to any more.
    try {
        const images = await pruneServerImageFiles();
        if (images.deleted) logger.info(`[Retention] uploads/: removed ${images.deleted} replaced server image(s) nothing links to`);
    } catch (error) {
        logger.error(`[Retention] Server image prune failed: ${error.message}`);
    }
}

/** The /uploads/ file names a set of URL values point at. */
export function uploadNamesIn(values) {
    const names = new Set();
    for (const v of values) {
        const m = String(v ?? '').match(/\/uploads\/([^?#\s"'<>]+)/);
        if (m) names.add(m[1]);
    }
    return names;
}

/**
 * The privacy policy says voice notes, AI covers and imported pages go with their signature or card. Deleting
 * the row left the file behind (publicly reachable), and recordings or covers never saved to a card stayed for
 * good. A voice note, AI cover or imported page that no card or signature points at, older than a day, is deleted; an
 * imported page of the old kind goes once its card no longer exists. `dir`, `refs` and `cardIds` are for tests.
 * @returns {Promise<{deleted: number}>}
 */
export async function pruneCardMediaFiles({ dir = CARD_UPLOAD_DIR, refs, cardIds, now = Date.now() } = {}) {
    let names;
    try { names = await fs.promises.readdir(dir); } catch { return { deleted: 0 }; }
    const candidates = names.filter(n => CARD_MEDIA_FILE.test(n) || CARD_PAGE_FILE.test(n));
    if (!candidates.length) return { deleted: 0 };

    if (!refs || !cardIds) {
        const [cards] = await pool.query(
            'SELECT id, card_background_url, ai_cover_url, board_bg_image_url, cover_image_url, custom_logo_url FROM birthday_cards');
        const [sigs] = await pool.query('SELECT audio_url, gif_url, video_url FROM birthday_card_signatures');
        refs = uploadNamesIn([
            ...cards.flatMap(c => [c.card_background_url, c.ai_cover_url, c.board_bg_image_url, c.cover_image_url, c.custom_logo_url]),
            ...sigs.flatMap(s => [s.audio_url, s.gif_url, s.video_url]),
        ]);
        cardIds = new Set(cards.map(c => String(c.id)));
    }

    let deleted = 0;
    for (const name of candidates) {
        const page = name.match(CARD_PAGE_FILE);
        if (page ? cardIds.has(page[1]) : refs.has(name)) continue;
        const file = path.join(dir, name);
        try {
            const st = await fs.promises.stat(file);
            if (st.isFile() && now - st.mtimeMs > CARD_MEDIA_GRACE_MS) { await fs.promises.unlink(file); deleted++; }
        } catch { /* gone already, or unreadable: leave it */ }
    }
    return { deleted };
}

/**
 * H-673: the HTML ticket transcripts follow the `tickets` policy row. A file older than that row's retain_days
 * (by modification time, which is when the ticket closed) is deleted. Nothing is deleted while the row is
 * missing or disabled. `dir` and `retainDays` are for tests.
 * @returns {Promise<{deleted: number, days: number|null}>}
 */
export async function pruneTranscriptFiles({ dir = TRANSCRIPT_DIR, retainDays } = {}) {
    let days = retainDays;
    if (days === undefined) {
        const [rows] = await pool.execute(
            "SELECT retain_days FROM data_retention_policy WHERE table_name = 'tickets' AND enabled = 1 AND retain_days > 0");
        days = rows.length ? Number(rows[0].retain_days) : null;
    }
    if (!(days > 0)) return { deleted: 0, days: null };

    let names;
    try { names = await fs.promises.readdir(dir); } catch { return { deleted: 0, days }; }
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    let deleted = 0;
    for (const name of names) {
        if (!TRANSCRIPT_FILE.test(name)) continue;
        const file = path.join(dir, name);
        try {
            const st = await fs.promises.stat(file);
            if (st.isFile() && st.mtimeMs < cutoff) { await fs.promises.unlink(file); deleted++; }
        } catch { /* gone already, or unreadable: leave it */ }
    }
    return { deleted, days };
}

async function sweepBotWide() {
    const started = Date.now();

    try {
        const [[{ schema }]] = await pool.execute('SELECT DATABASE() AS `schema`');
        const policies = await loadPolicies();

        if (!policies.length) {
            logger.debug('[Retention] No enabled policies — nothing to sweep');
            return;
        }

        let total = 0;
        const backlog = [];

        // Sequential, not parallel: the point is to be gentle on a database
        // shared with 41 live bots. Running 13 batched deletes at once would
        // undo the reason for batching in the first place.
        for (const policy of policies) {
            try {
                const result = await sweepTable(schema, policy);
                total += result.deleted;
                if (result.deleted) {
                    logger.info(`[Retention] ${result.table}: removed ${result.deleted} row(s) older than ${policy.retain_days}d`);
                }
                if (result.cappedOut) backlog.push(result.table);
            } catch (error) {
                logger.error(`[Retention] Sweep failed for ${policy.table_name}: ${error.message}`);
            }
        }

        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        if (total) logger.info(`[Retention] Swept ${total} row(s) across ${policies.length} table(s) in ${seconds}s`);

        // Say so rather than let a permanently-capped table look like a clean run.
        if (backlog.length) {
            logger.info(`[Retention] Hit the per-run cap on: ${backlog.join(', ')} — backlog continues next run`);
        }
    } catch (error) {
        logger.error(`[Retention] Sweep aborted: ${error.message}`, { stack: error.stack });
    }
}

/**
 * Guild-scoped deletes for servers that set a shorter window than the bot-wide cap.
 * The cap is read from ALL enabled bot-wide policies (not only those with retain_days > 0), so
 * a disabled bot-wide policy means "no cap" and the guild's own window (≤ 365 days) applies.
 */
export async function sweepGuildOverrides() {
    try {
        const [[{ schema }]] = await pool.execute('SELECT DATABASE() AS `schema`');
        const [overrides] = await pool.execute(
            `SELECT guild_id, message_logs_days, audit_logs_days
               FROM log_retention_policy
              WHERE event_type = ? AND (message_logs_days IS NOT NULL OR audit_logs_days IS NOT NULL)`,
            [GUILD_RETENTION_EVENT_TYPE]
        );
        if (!overrides.length) return;

        const [caps] = await pool.execute(
            'SELECT table_name, retain_days FROM data_retention_policy WHERE enabled = 1 AND retain_days > 0'
        );
        const plan = planGuildSweeps(overrides, caps);
        if (!plan.length) return;

        const validated = new Map();
        const perGuild = new Map();
        let total = 0;

        for (const step of plan) {
            const key = `${step.table}.${step.column}`;
            if (!validated.has(key)) validated.set(key, await validate(schema, step.table, step.column));
            if (!validated.get(key)) {
                logger.warn(`[Retention] Guild override skipped: ${key} does not exist`);
                continue;
            }
            try {
                let deleted = 0;
                for (let batch = 0; batch < MAX_BATCHES_PER_GUILD_TABLE; batch++) {
                    const [result] = await pool.query(
                        `DELETE FROM \`${step.table}\`
                          WHERE guild_id = ? AND \`${step.column}\` < DATE_SUB(NOW(), INTERVAL ? DAY)
                          LIMIT ?`,
                        [step.guildId, step.days, BATCH_SIZE]
                    );
                    deleted += result.affectedRows;
                    if (result.affectedRows < BATCH_SIZE) break;
                    await sleep(PAUSE_BETWEEN_BATCHES_MS);
                }
                total += deleted;
                perGuild.set(step.guildId, (perGuild.get(step.guildId) || 0) + deleted);
                if (deleted) {
                    logger.info(`[Retention] Guild ${step.guildId}: removed ${deleted} ${step.table} row(s) older than ${step.days}d (server setting)`);
                }
            } catch (error) {
                logger.error(`[Retention] Guild sweep failed for ${step.guildId} ${step.table}: ${error.message}`);
            }
        }

        for (const [guildId, deleted] of perGuild) {
            await pool.execute(
                `UPDATE log_retention_policy SET last_swept_at = NOW(), last_deleted = ?
                  WHERE guild_id = ? AND event_type = ?`,
                [deleted, guildId, GUILD_RETENTION_EVENT_TYPE]
            ).catch(error => logger.warn(`[Retention] Could not stamp guild sweep for ${guildId}: ${error.message}`));
        }

        if (total) logger.info(`[Retention] Guild overrides removed ${total} row(s) across ${perGuild.size} server(s)`);
    } catch (error) {
        logger.error(`[Retention] Guild override sweep aborted: ${error.message}`, { stack: error.stack });
    }
}

/**
 * 04:20 daily — after the 03:00 backup window, so a sweep never races the
 * dump and the backup always captures the pre-deletion state.
 */
export function startRetentionSweeper() {
    if (task) return task;
    task = cron.schedule('20 4 * * *', runRetentionSweep, { name: 'retention-sweep' });
    logger.info('[Retention] Sweeper scheduled (daily 04:20)');
    return task;
}

export function stopRetentionSweeper() {
    if (task) { task.stop(); task = null; }
}

export default { startRetentionSweeper, stopRetentionSweeper, runRetentionSweep, sweepGuildOverrides };
