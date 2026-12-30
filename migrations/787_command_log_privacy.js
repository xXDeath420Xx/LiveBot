/**
 * Wave 787: what the Action log should never have kept about used commands.
 *
 *   Confessions   A confession is shown without a name; admins can look its sender up for 30 days, and each look is logged.
 *                 The log kept "/fun confess" with the member's name for a year next to it. Those rows go.
 *   Written text  The log kept what somebody typed into a command (the prompt of /imagine). The option stays, its text goes,
 *                 as core/command-words.js writes it now: { name, hidden: true }.
 *
 * core/command-log.js writes neither any more. Re-runnable: a second run finds nothing. Apply directly: import { up } and call up(pool).
 */
const shown = (value) => typeof value !== 'string' || /^\d{1,22}$/.test(value);

export async function up(pool) {
    await pool.query(
        "DELETE FROM audit_logs WHERE event_type = 'COMMAND_USAGE' AND action = '/fun' AND JSON_VALUE(metadata, '$.options[0].name') = 'confess'");
    const [rows] = await pool.query(
        `SELECT id, metadata FROM audit_logs WHERE event_type = 'COMMAND_USAGE' AND metadata LIKE '%"value":"%'`);
    for (const row of rows) {
        let meta;
        try { meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata; } catch { continue; }
        if (!Array.isArray(meta?.options) || meta.options.every((o) => shown(o?.value))) continue;
        const options = meta.options.map((o) => (shown(o?.value) ? o : { name: o.name, hidden: true }));
        await pool.query('UPDATE audit_logs SET metadata = ? WHERE id = ?', [JSON.stringify({ ...meta, options }), row.id]);
    }
}

/** What was removed was not kept: that is the point of it. */
export async function down() {}

export default { up, down };
