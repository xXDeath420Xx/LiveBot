/**
 * Migration 661: Channel post rules can open a thread under each post, so the answers stay with it. You choose the channel
 * and what the threads are called. Off until you switch it on.
 *
 * channel_post_rules.thread_enabled, thread_name (NULL = the first line of the post) and thread_problem: why the last thread
 * could not be opened, for the page (core/post-threads.js). Re-runnable: adds only what is missing.
 */
const COLUMNS = {
    thread_enabled: 'TINYINT(1) NOT NULL DEFAULT 0',
    thread_name: 'VARCHAR(100) NULL DEFAULT NULL',
    thread_problem: 'VARCHAR(255) NULL DEFAULT NULL',
};

async function existing(db) {
    const [rows] = await db.query('SHOW COLUMNS FROM channel_post_rules');
    return new Set(rows.map((r) => r.Field));
}

export async function up(db) {
    const have = await existing(db);
    const add = Object.entries(COLUMNS).filter(([name]) => !have.has(name)).map(([name, type]) => `ADD COLUMN ${name} ${type}`);
    if (add.length) await db.query(`ALTER TABLE channel_post_rules ${add.join(', ')}`);
}

export async function down(db) {
    const have = await existing(db);
    const drop = Object.keys(COLUMNS).filter((name) => have.has(name)).map((name) => `DROP COLUMN ${name}`);
    if (drop.length) await db.query(`ALTER TABLE channel_post_rules ${drop.join(', ')}`);
}

export default { up, down };
