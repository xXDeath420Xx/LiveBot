/**
 * Migration 502: the month-to-date spend of the paid Google AI key (utils/gemini-client.js, 2026-11-22).
 *
 *   gemini_paid_spend.month           'YYYY-MM', calendar month in UTC
 *   gemini_paid_spend.spend_usd       estimated USD spent on the paid keys this month (usageMetadata x GEMINI_PRICES)
 *   gemini_paid_spend.calls           paid responses counted
 *   gemini_paid_spend.input_tokens / output_tokens   their token totals (output includes thinking tokens)
 *   gemini_paid_spend.cap_reached_at  when the month first reached GEMINI_PAID_MONTHLY_CAP_USD (UTC; the one log/post)
 *
 * One row per month; rows are kept as the spend history. Idempotent.
 */
export async function up(db) {
    await db.execute(`CREATE TABLE IF NOT EXISTS gemini_paid_spend (
        month CHAR(7) NOT NULL,
        spend_usd DECIMAL(12,6) NOT NULL DEFAULT 0,
        calls INT UNSIGNED NOT NULL DEFAULT 0,
        input_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0,
        output_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0,
        cap_reached_at DATETIME NULL DEFAULT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (month)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(db) {
    await db.execute('DROP TABLE IF EXISTS gemini_paid_spend');
}
