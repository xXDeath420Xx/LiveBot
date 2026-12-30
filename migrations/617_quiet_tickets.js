/**
 * Migration 617: A ticket panel can remind staff when a member waits too long for an answer, and close tickets nobody
 * writes in any more. Both are off until you set a number of days on the panel.
 *
 * ticket_panels.remind_staff_days and close_quiet_days (NULL = off), and on tickets when staff were reminded, when the
 * member was told it closes, and when it was reopened (core/ticket-quiet.js). Re-runnable: adds only what is missing.
 */
const COLUMNS = {
    ticket_panels: { remind_staff_days: 'SMALLINT UNSIGNED NULL DEFAULT NULL', close_quiet_days: 'SMALLINT UNSIGNED NULL DEFAULT NULL' },
    tickets: { staff_reminded_at: 'TIMESTAMP NULL DEFAULT NULL', close_warned_at: 'TIMESTAMP NULL DEFAULT NULL', reopened_at: 'TIMESTAMP NULL DEFAULT NULL' },
};

async function existing(db, table) {
    const [rows] = await db.query(`SHOW COLUMNS FROM ${table}`);
    return new Set(rows.map((r) => r.Field));
}

export async function up(db) {
    for (const [table, columns] of Object.entries(COLUMNS)) {
        const have = await existing(db, table);
        const add = Object.entries(columns).filter(([name]) => !have.has(name)).map(([name, type]) => `ADD COLUMN ${name} ${type}`);
        if (add.length) await db.query(`ALTER TABLE ${table} ${add.join(', ')}`);
    }
}

export async function down(db) {
    for (const [table, columns] of Object.entries(COLUMNS)) {
        const have = await existing(db, table);
        const drop = Object.keys(columns).filter((name) => have.has(name)).map((name) => `DROP COLUMN ${name}`);
        if (drop.length) await db.query(`ALTER TABLE ${table} ${drop.join(', ')}`);
    }
}

export default { up, down };
