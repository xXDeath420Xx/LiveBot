/**
 * Migration 663: A ticket panel can have opening hours, with your own text for when it is closed, and staff can ask a member
 * whether a ticket can be closed. If you like, it closes on its own when nobody answers. All of it is off until you set it.
 *
 * ticket_panels: ask_close_button, ask_close_hours (NULL = wait for an answer), open_hours (JSON, NULL = always open), closed_text,
 * closed_action (NULL or 'refuse', or 'open'). tickets: the open question (core/ticket-ask-close.js). Re-runnable.
 */
const COLUMNS = {
    ticket_panels: {
        ask_close_button: 'TINYINT(1) NULL DEFAULT NULL',
        ask_close_hours: 'SMALLINT UNSIGNED NULL DEFAULT NULL',
        open_hours: 'VARCHAR(500) NULL DEFAULT NULL',
        closed_text: 'VARCHAR(1000) NULL DEFAULT NULL',
        closed_action: 'VARCHAR(10) NULL DEFAULT NULL',
    },
    tickets: {
        close_asked_at: 'DATETIME NULL DEFAULT NULL',
        close_ask_message_id: 'VARCHAR(20) NULL DEFAULT NULL',
        close_due_at: 'DATETIME NULL DEFAULT NULL',
    },
};

async function existing(db, table) {
    const [rows] = await db.query(`SHOW COLUMNS FROM ${table}`);
    return new Set(rows.map((r) => r.Field));
}

export async function up(db) {
    for (const [table, columns] of Object.entries(COLUMNS)) {
        const have = await existing(db, table);
        const add = Object.entries(columns).filter(([name]) => !have.has(name)).map(([name, type]) => `ADD COLUMN ${name} ${type}`);
        if (table === 'tickets' && !have.has('close_due_at')) add.push('ADD KEY idx_close_due (close_due_at)');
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
