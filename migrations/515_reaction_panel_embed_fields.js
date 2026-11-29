/**
 * Migration 515 (2026-11-28): the rest of a custom embed on a reaction-role panel, so a server moving
 * from Dyno can rebuild its role messages as they were (core/reaction-role-embed.js renders them).
 *
 *   reaction_role_panels
 *     + author_name       VARCHAR(256)  the small line above the title (Discord's author limit)
 *     + author_icon_url   TEXT          its icon; shown only with a name
 *     + title_url         TEXT          makes the title a link
 *     + footer_text       VARCHAR(2048) the footer (Discord's footer limit)
 *     + footer_icon_url   TEXT          its icon; shown only with text
 *     + show_role_list    TINYINT(1)    0 = leave out the "Available Roles" field
 *
 * Every column defaults to "not set" (show_role_list to 1), so existing panels render exactly as
 * before. Links are checked as http(s) before they are saved. No personal data.
 * Additive and idempotent; skipped where the table does not exist (it is created elsewhere).
 * Run: npm run migrate -- 515_reaction_panel_embed_fields.js
 */
export const COLUMNS = Object.freeze([
    ['author_name', 'VARCHAR(256) NULL DEFAULT NULL'],
    ['author_icon_url', 'TEXT NULL'],
    ['title_url', 'TEXT NULL'],
    ['footer_text', 'VARCHAR(2048) NULL DEFAULT NULL'],
    ['footer_icon_url', 'TEXT NULL'],
    ['show_role_list', 'TINYINT(1) NOT NULL DEFAULT 1'],
]);

export async function up(db) {
    const [t] = await db.query(
        "SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reaction_role_panels'");
    if (!t.length) return;
    for (const [name, type] of COLUMNS) {
        await db.query(`ALTER TABLE reaction_role_panels ADD COLUMN IF NOT EXISTS \`${name}\` ${type}`);
    }
}

/**
 * Nothing. Dropping the columns would silently strip the author, link and footer from every panel
 * that uses them (and put the role list back on panels that turned it off) the next time the panel
 * is refreshed. The columns are harmless to leave: older code never reads them.
 */
export async function down() {}

export default { up, down };
