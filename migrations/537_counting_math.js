// Counting: optional arithmetic ("1+1", "2*2", "(1+2)*3") instead of only plain numbers.
//
//   counting_channels.allow_math  TINYINT(1) NOT NULL DEFAULT 0
//
// Off for every existing channel. With it on, a message that is a whole expression is worked out
// (core/counting-math.js) and counted as the number it equals. That can change what an old channel
// does with a message like "12-25" or "2+2" that used to be ignored as chat, so a server turns it on
// itself (Counting page, or /arcade counting mode math-expressions:True); nothing changes until then.
//
// Idempotent: the column is only added when information_schema says it is missing. down() drops it.
async function hasColumn(db, table, column) {
  const [rows] = await db.execute(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, column]);
  return Number(rows[0].n) > 0;
}

export async function up(db) {
  if (!await hasColumn(db, 'counting_channels', 'allow_math')) {
    await db.execute('ALTER TABLE counting_channels ADD COLUMN allow_math TINYINT(1) NOT NULL DEFAULT 0');
  }
}

export async function down(db) {
  if (await hasColumn(db, 'counting_channels', 'allow_math')) {
    await db.execute('ALTER TABLE counting_channels DROP COLUMN allow_math');
  }
}

export default { up, down };
