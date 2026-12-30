/**
 * Migration 652: act on the marks Discord itself puts on pictures (idea MKT-23), on the existing phishing_config row like the
 * other NSFW picture settings.
 *
 *   discord_marks_explicit    off | alert | delete | timeout   sexual content
 *   discord_marks_gore        off | alert | delete | timeout   blood or violence
 *   discord_marks_self_harm   off | alert | delete             self-harm: nobody is punished for it
 *
 * All off until a server chooses otherwise (Protection -> NSFW protection; core/nsfw-protection.js markStage). No personal
 * data. Re-runnable.
 */
const COLUMNS = [
    ['discord_marks_explicit', "ENUM('off','alert','delete','timeout') NOT NULL DEFAULT 'off'"],
    ['discord_marks_gore', "ENUM('off','alert','delete','timeout') NOT NULL DEFAULT 'off'"],
    ['discord_marks_self_harm', "ENUM('off','alert','delete') NOT NULL DEFAULT 'off'"],
];

async function hasColumn(db, column) {
    const [rows] = await db.query(
        "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'phishing_config' AND COLUMN_NAME = ?", [column]);
    return rows.length > 0;
}

export async function up(db) {
    for (const [column, type] of COLUMNS) {
        if (!await hasColumn(db, column)) await db.query(`ALTER TABLE phishing_config ADD COLUMN ${column} ${type}`);
    }
}

export async function down(db) {
    for (const [column] of COLUMNS) {
        if (await hasColumn(db, column)) await db.query(`ALTER TABLE phishing_config DROP COLUMN ${column}`);
    }
}

export default { up, down };
