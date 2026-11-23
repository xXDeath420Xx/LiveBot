/**
 * Migration 499 (2026-11-22, DB hygiene from the privacy audit): every table to utf8mb4 / utf8mb4_unicode_ci.
 *
 * 24 tables were utf8mb3_general_ci (an emoji in a schedule title, a vault file name or a Digimon nickname failed to
 * save) and 48 utf8mb4_general_ci, so guild_id came in three collations and joins across them failed with
 * ER_CANT_AGGREGATE_2COLLATIONS. Each is converted with ALTER TABLE ... CONVERT TO CHARACTER SET utf8mb4 COLLATE
 * utf8mb4_unicode_ci (a table copy; the largest is bot_messages, ~10 MB, a second or two with reads allowed).
 *
 * Kept as they are: tables already utf8mb4_unicode_ci or utf8mb4_bin (health_log_signatures, on purpose), and inside a
 * converted table every column that was explicitly *_bin (the JSON columns and any emoji key): CONVERT would change them
 * too, so each is put back with its exact definition from SHOW CREATE TABLE straight afterwards.
 * Foreign keys: vault_share_links -> vault_files and throne_webhook_events -> throne_webhook_subscriptions join columns
 * that change together. MariaDB refuses to change a referenced column even with foreign_key_checks off (ER 1833), so
 * every foreign key on, or pointing at, a table being converted is dropped first and added back afterwards with its
 * exact definition (foreign_key_checks off for this session only); then every foreign key is checked.
 * A table that cannot be converted (for example a unique index that would collide under the new collation) is left
 * as it is and named in the output; each ALTER is atomic. Safe to re-run.
 * Before running it on production, save the definitions: scripts/privacy/save-table-definitions.mjs.
 * Run: npm run migrate -- 499_utf8mb4_unicode.js
 */
export const TARGET = 'utf8mb4_unicode_ci';
const KEEP_COLLATIONS = new Set(['utf8mb4_unicode_ci', 'utf8mb4_bin']);
const SAFE = /^[A-Za-z0-9_]+$/;

/** Column definitions (from SHOW CREATE TABLE) of the columns with an explicit *_bin collation. */
export function binColumnDefs(createSql) {
    const out = [];
    for (const line of String(createSql).split('\n')) {
        const m = line.match(/^\s*`([^`]+)`\s+(.*?),?\s*$/);
        if (!m) continue;
        if (/COLLATE\s+\w+_bin\b/i.test(m[2]) || /CHARACTER SET\s+(ascii|latin1|binary)\b/i.test(m[2])) out.push({ column: m[1], def: `\`${m[1]}\` ${m[2]}` });
    }
    return out;
}

/** Foreign key clauses (from SHOW CREATE TABLE): [{ name, def }]. */
export function foreignKeyDefs(createSql) {
    const out = [];
    for (const line of String(createSql).split('\n')) {
        const m = line.match(/^\s*(CONSTRAINT\s+`([^`]+)`\s+FOREIGN KEY\s.*?),?\s*$/);
        if (m) out.push({ name: m[2], def: m[1] });
    }
    return out;
}

export async function up(pool) {
    const [tables] = await pool.query(
        `SELECT TABLE_NAME AS t, TABLE_COLLATION AS c FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND TABLE_COLLATION IS NOT NULL ORDER BY TABLE_NAME`);
    const todo = tables.filter((r) => !KEEP_COLLATIONS.has(r.c) && SAFE.test(r.t)).map((r) => r.t);
    if (!todo.length) { console.log('499: nothing to convert'); return; }
    const conn = await pool.getConnection();
    const failed = [];
    const droppedFks = [];
    let converted = 0;
    let restoredFks = 0;
    try {
        await conn.query('SET SESSION foreign_key_checks = 0');
        const [fkTables] = await conn.query(
            `SELECT DISTINCT TABLE_NAME AS t FROM information_schema.KEY_COLUMN_USAGE
              WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL
                AND (TABLE_NAME IN (?) OR REFERENCED_TABLE_NAME IN (?))`, [todo, todo]);
        for (const { t } of fkTables) {
            if (!SAFE.test(t)) continue;
            const [[row]] = await conn.query(`SHOW CREATE TABLE \`${t}\``);
            for (const fk of foreignKeyDefs(row['Create Table'])) {
                await conn.query(`ALTER TABLE \`${t}\` DROP FOREIGN KEY \`${fk.name}\``);
                droppedFks.push({ table: t, ...fk });
            }
        }
        for (const t of todo) {
            try {
                const [[row]] = await conn.query(`SHOW CREATE TABLE \`${t}\``);
                const keep = binColumnDefs(row['Create Table']);
                await conn.query(`ALTER TABLE \`${t}\` CONVERT TO CHARACTER SET utf8mb4 COLLATE ${TARGET}, ALGORITHM=COPY, LOCK=SHARED`);
                if (keep.length) await conn.query(`ALTER TABLE \`${t}\` ${keep.map((k) => `MODIFY ${k.def}`).join(', ')}, ALGORITHM=COPY, LOCK=SHARED`);
                converted++;
            } catch (err) {
                failed.push(`${t}: ${err.code || err.message}`);
            }
        }
        for (const fk of droppedFks) {
            await conn.query(`ALTER TABLE \`${fk.table}\` ADD ${fk.def}`);
            restoredFks++;
        }
    } finally {
        await conn.query('SET SESSION foreign_key_checks = 1').catch(() => {});
        conn.release();
    }
    // Every foreign key joins columns of the same collation.
    const [bad] = await pool.query(
        `SELECT k.TABLE_NAME t, k.COLUMN_NAME c, k.REFERENCED_TABLE_NAME rt, k.REFERENCED_COLUMN_NAME rc
           FROM information_schema.KEY_COLUMN_USAGE k
           JOIN information_schema.COLUMNS a ON a.TABLE_SCHEMA = k.TABLE_SCHEMA AND a.TABLE_NAME = k.TABLE_NAME AND a.COLUMN_NAME = k.COLUMN_NAME
           JOIN information_schema.COLUMNS b ON b.TABLE_SCHEMA = k.TABLE_SCHEMA AND b.TABLE_NAME = k.REFERENCED_TABLE_NAME AND b.COLUMN_NAME = k.REFERENCED_COLUMN_NAME
          WHERE k.TABLE_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL
            AND NOT (a.COLLATION_NAME <=> b.COLLATION_NAME)`);
    console.log(`499: converted ${converted}/${todo.length} table(s); foreign keys re-added ${restoredFks}/${droppedFks.length}${failed.length ? `; not converted: ${failed.join('; ')}` : ''}; foreign keys with mismatched collations: ${bad.length}`);
    for (const b of bad) console.log(`499: WARNING foreign key ${b.t}.${b.c} -> ${b.rt}.${b.rc} joins columns of different collations`);
    if (restoredFks !== droppedFks.length) throw new Error('499: not every foreign key was re-added');
}

export async function down() {
    // Not reversible by design (utf8mb3 cannot hold what utf8mb4 now may); the definitions were saved before the run.
}
