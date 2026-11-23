/**
 * Migration 498 (2026-11-22, privacy audit fixes): room for secrets sealed at rest (utils/secret-field.js).
 *
 * Columns that are looked up BY the secret get a SHA-256 lookup column (a sealed value has a random IV, so equality on
 * it can never match); the secret columns are widened for the 'enc1:' form:
 *   stream_keys.stream_key                 VARCHAR(255) + stream_key_hash CHAR(64) UNIQUE (CertiFried ingest keys)
 *   stream_destinations.dest_stream_key    VARCHAR(1200) (third-party ingest keys, opened only by the dashboard resolver)
 *   kofi_config.webhook_token              VARCHAR(255) + webhook_token_hash CHAR(64) UNIQUE
 *   takeover_questionnaire_links.token     VARCHAR(255) + token_hash CHAR(64) UNIQUE
 * webhook_config.webhook_url (TEXT) and channel_settings.webhook_url (VARCHAR 2048) are wide enough already.
 *
 * DDL only: the values are sealed by scripts/privacy/seal-secrets.mjs, which backs the plaintext rows up first (mode
 * 600) and checks every value opens again. The code reads both forms, so the order does not matter. Safe to re-run.
 * Run: npm run migrate -- 498_sealed_secrets.js
 */
async function column(pool, table, name) {
    const [rows] = await pool.query(
        'SELECT COLUMN_TYPE AS type, CHARACTER_MAXIMUM_LENGTH AS len FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        [table, name]);
    return rows[0] || null;
}
async function index(pool, table, name) {
    const [rows] = await pool.query('SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?', [table, name]);
    return rows.length > 0;
}

/** [table, secret column, new definition, minimum length, hash column or null] */
export const PLAN = [
    ['stream_keys', 'stream_key', 'VARCHAR(255) NOT NULL', 255, 'stream_key_hash'],
    ['stream_destinations', 'dest_stream_key', "VARCHAR(1200) NOT NULL DEFAULT ''", 1200, null],
    ['kofi_config', 'webhook_token', 'VARCHAR(255) NOT NULL', 255, 'webhook_token_hash'],
    ['takeover_questionnaire_links', 'token', 'VARCHAR(255) NOT NULL', 255, 'token_hash'],
];

export async function up(pool) {
    for (const [table, col, def, min, hash] of PLAN) {
        const c = await column(pool, table, col);
        if (!c) { console.log(`498: ${table}.${col} not in this database`); continue; }
        if (Number(c.len) < min) await pool.query(`ALTER TABLE \`${table}\` MODIFY \`${col}\` ${def}`);
        if (hash && !(await column(pool, table, hash))) {
            await pool.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${hash}\` CHAR(64) NULL DEFAULT NULL AFTER \`${col}\``);
        }
        if (hash && !(await index(pool, table, `uq_${hash}`))) {
            await pool.query(`ALTER TABLE \`${table}\` ADD UNIQUE KEY \`uq_${hash}\` (\`${hash}\`)`);
        }
        // Existing plain rows get their hash now (SHA2 in SQL matches utils/secret-field.js lookupHash for these ASCII
        // values); scripts/privacy/seal-secrets.mjs then seals the column itself.
        if (hash) await pool.query(`UPDATE \`${table}\` SET \`${hash}\` = SHA2(\`${col}\`, 256) WHERE \`${hash}\` IS NULL AND \`${col}\` NOT LIKE 'enc1:%' AND \`${col}\` <> ''`);
    }
}

export async function down() {
    // Widened columns and hash columns are harmless to keep; sealed values need the key either way.
}
