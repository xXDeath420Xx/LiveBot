/**
 * Migration 705: A Question of the Day channel that you add, move to another time or switch on again waits for its next time. Before, it
 * asked its first question within minutes when the time of that day was over already.
 *
 * Questions can be asked from Monday to Friday, or on any other five or more days: such a choice could not be saved.
 *
 * A deck of your own is asked through once before a question comes again.
 *
 * qotd_channels.schedule_set_at: from when a channel's times count (core/qotd-schedule.js). NULL for the channels that are there: for
 * them the last post counts, as before. deck_round_from: the post (qotd_history) after which the deck of the channel started over.
 * schedule_days held 50 characters, a list of five days needs more.
 * qotd_history loses its foreign key to qotd_channels, which deleted what was asked in a channel together with the channel, so the same
 * questions could come again. Re-runnable.
 */
const COLUMNS = { schedule_set_at: 'TIMESTAMP NULL DEFAULT NULL', deck_round_from: 'INT NULL DEFAULT NULL' };
const DAYS = 'VARCHAR(100)';
const existing = async (db) => new Map((await db.query('SHOW COLUMNS FROM qotd_channels'))[0].map((r) => [r.Field, String(r.Type).toUpperCase()]));

export async function up(db) {
    const have = await existing(db);
    const changes = Object.entries(COLUMNS).filter(([name]) => !have.has(name)).map(([name, type]) => `ADD COLUMN ${name} ${type}`);
    if (have.get('schedule_days') !== DAYS) changes.push(`MODIFY COLUMN schedule_days ${DAYS} DEFAULT NULL`);
    if (changes.length) await db.query(`ALTER TABLE qotd_channels ${changes.join(', ')}`);
    const [keys] = await db.query(`
        SELECT CONSTRAINT_NAME AS name FROM information_schema.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'qotd_history' AND COLUMN_NAME = 'channel_id' AND REFERENCED_TABLE_NAME = 'qotd_channels'`);
    for (const { name } of keys) await db.query(`ALTER TABLE qotd_history DROP FOREIGN KEY \`${name}\``);
}

export async function down(db) {
    const have = await existing(db);
    const drop = Object.keys(COLUMNS).filter((name) => have.has(name)).map((name) => `DROP COLUMN ${name}`);
    if (drop.length) await db.query(`ALTER TABLE qotd_channels ${drop.join(', ')}`);
}

export default { up, down };
