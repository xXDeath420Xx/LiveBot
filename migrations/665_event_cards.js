/**
 * Migration 665: The game night card works for any event now: your own title and picture, a number of seats with a waiting list, a
 * reminder for the people who are in, and events that repeat. Game nights that are already posted stay as they are.
 *
 * steam_game_nights: a row without a title is a game night, one with a title is an event (core/event-cards.js); prev_id is the event
 * before it when it repeats. steam_game_night_rsvps.waited: this person was put on the waiting list and has not been told about a seat
 * yet; updated_at gets fractions of a second, because it decides who came first. Answers go 400 days after they were given, long after
 * their event. Re-runnable.
 */
const CARD = {
    title: 'VARCHAR(200) NULL DEFAULT NULL',
    image_url: 'VARCHAR(500) NULL DEFAULT NULL',
    seats: 'SMALLINT UNSIGNED NULL DEFAULT NULL',
    remind_minutes: 'SMALLINT UNSIGNED NULL DEFAULT NULL',
    reminded_at: 'DATETIME NULL DEFAULT NULL',
    ping_role_id: 'VARCHAR(20) NULL DEFAULT NULL',
    repeat_rule: 'VARCHAR(255) NULL DEFAULT NULL',
    prev_id: 'INT UNSIGNED NULL DEFAULT NULL',
    closed_at: 'DATETIME NULL DEFAULT NULL',
    cancelled: 'TINYINT(1) NOT NULL DEFAULT 0',
    tried_at: 'DATETIME NULL DEFAULT NULL',
    problem: 'VARCHAR(255) NULL DEFAULT NULL',
};
const RETENTION = [
    ['steam_game_night_rsvps', 'updated_at', 'Who answered an event or game night card'],
    ['steam_game_nights', 'closed_at', 'Event cards that are over'],
];

const columnsOf = async (db, table) => new Map((await db.query(`SHOW COLUMNS FROM ${table}`))[0].map((c) => [c.Field, c]));

export async function up(db) {
    const nights = await columnsOf(db, 'steam_game_nights');
    const change = Object.entries(CARD).filter(([name]) => !nights.has(name)).map(([name, type]) => `ADD COLUMN ${name} ${type}`);
    if (nights.get('app_id').Null === 'NO') change.push('MODIFY app_id INT UNSIGNED NULL DEFAULT NULL');   // an event has no Steam game
    if (/^varchar\(300\)$/i.test(nights.get('note').Type)) change.push('MODIFY note VARCHAR(1500) NULL DEFAULT NULL');
    if (!nights.has('prev_id')) change.push('ADD UNIQUE KEY uq_prev (prev_id)');
    if (!nights.has('closed_at')) change.push('ADD KEY idx_open (closed_at, starts_at)');
    if (change.length) await db.query(`ALTER TABLE steam_game_nights ${change.join(', ')}`);

    const answers = await columnsOf(db, 'steam_game_night_rsvps');
    const more = [];
    if (!answers.has('waited')) more.push('ADD COLUMN waited TINYINT(1) NOT NULL DEFAULT 0', 'ADD KEY idx_user (discord_user_id)');
    if (/^timestamp$/i.test(answers.get('updated_at').Type)) more.push('MODIFY updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)');
    if (more.length) await db.query(`ALTER TABLE steam_game_night_rsvps ${more.join(', ')}`);

    for (const [table, column, notes] of RETENTION) {
        await db.query('INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, 400, 1, ?)', [table, column, notes]).catch(() => {});
    }
}

export async function down(db) {
    const nights = await columnsOf(db, 'steam_game_nights');
    const drop = Object.keys(CARD).filter((name) => nights.has(name)).map((name) => `DROP COLUMN ${name}`);
    if (nights.has('prev_id')) drop.unshift('DROP KEY uq_prev');
    if (nights.has('closed_at')) drop.unshift('DROP KEY idx_open');
    if (drop.length) await db.query(`ALTER TABLE steam_game_nights ${drop.join(', ')}`);
    if ((await columnsOf(db, 'steam_game_night_rsvps')).has('waited')) await db.query('ALTER TABLE steam_game_night_rsvps DROP COLUMN waited, DROP KEY idx_user');
    for (const [table] of RETENTION) await db.query('DELETE FROM data_retention_policy WHERE table_name = ?', [table]).catch(() => {});
}

export default { up, down };
