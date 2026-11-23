/**
 * Migration 490 (2026-11-22): automatic escalation settings (core/auto-escalation.js), next to the other
 * message-threat settings in phishing_config (one row per server).
 *
 *   esc_multichannel_enabled  act when a flagged message is part of a multi-channel wave (off by default)
 *   esc_signature_enabled     act at first sight on a known scam: signature, cached verdict, blocklisted image,
 *                             phishing domain, near-copy of a confirmed scam (off by default)
 *   esc_auto_action           ban | kick | timeout (ban by default; falls back to timeout, then delete only)
 *   esc_auto_window_seconds   how far back posts in other channels count (30-900, default 120)
 *   esc_auto_min_channels     channels needed for the multi-channel trigger (2-10, default 2)
 *   esc_auto_timeout_minutes  timeout length for the timeout action and the fallback (default 1440)
 *   esc_auto_daily_cap        automatic actions per server per UTC day (1-500, default 50)
 *
 * The esc_auto_ prefix keeps these apart from the AutoMod-escalation columns (esc_enabled, esc_action, migration 327).
 * No new table and no personal data: detections stay ordinary phishing_detections rows (evidence.auto_escalation).
 * Safe to re-run. Run: npm run migrate -- 490_auto_escalation.js
 */
export const COLUMNS = [
    ['esc_multichannel_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['esc_signature_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['esc_auto_action', "ENUM('ban','kick','timeout') NOT NULL DEFAULT 'ban'"],
    ['esc_auto_window_seconds', 'INT NOT NULL DEFAULT 120'],
    ['esc_auto_min_channels', 'TINYINT NOT NULL DEFAULT 2'],
    ['esc_auto_timeout_minutes', 'INT NOT NULL DEFAULT 1440'],
    ['esc_auto_daily_cap', 'INT NOT NULL DEFAULT 50'],
];

async function hasColumn(pool, table, column) {
    const [rows] = await pool.query(
        'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?', [table, column]);
    return rows.length > 0;
}

export async function up(pool) {
    for (const [c, def] of COLUMNS) {
        if (!(await hasColumn(pool, 'phishing_config', c))) await pool.query(`ALTER TABLE phishing_config ADD COLUMN ${c} ${def}`);
    }
}

export async function down(pool) {
    for (const [c] of COLUMNS) {
        if (await hasColumn(pool, 'phishing_config', c)) await pool.query(`ALTER TABLE phishing_config DROP COLUMN ${c}`);
    }
}

export default { up, down, COLUMNS };
