/**
 * Migration 095: Self-promo separate announcement channel
 *
 * Adds the columns the dashboard form has been writing for some time but
 * which were never created in the schema:
 *   - announcement_channel_id VARCHAR(20) NULL  -- where go-live notifications post
 *   - same_channel TINYINT(1) NOT NULL DEFAULT 1 -- if 1, announce in signup channel
 *
 * Default same_channel=1 preserves the historical behavior (announcements in
 * the signup channel) for every existing guild.
 *
 * (It also carried over the value one server had tried to save; that is done, and a new copy does not need it.)
 */

async function hasColumn(db, column) {
    const allowed = new Set(['announcement_channel_id', 'same_channel']);
    if (!allowed.has(column)) {
        throw new Error(`Refusing to inspect unknown column: ${column}`);
    }
    const [cols] = await db.execute(
        `SHOW COLUMNS FROM self_promo_config LIKE '${column}'`
    );
    return cols.length > 0;
}

export async function up(db) {
    if (!(await hasColumn(db, 'announcement_channel_id'))) {
        await db.execute(`
            ALTER TABLE self_promo_config
            ADD COLUMN announcement_channel_id VARCHAR(20) NULL
            COMMENT 'Where go-live announcements post. NULL = use signup channel_id'
        `);
    }
    if (!(await hasColumn(db, 'same_channel'))) {
        await db.execute(`
            ALTER TABLE self_promo_config
            ADD COLUMN same_channel TINYINT(1) NOT NULL DEFAULT 1
            COMMENT 'If 1, announce in signup channel; if 0, use announcement_channel_id'
        `);
    }

    console.log('[Migration 095] Self-promo announcement channel columns added.');
}

export async function down(db) {
    if (await hasColumn(db, 'same_channel')) {
        await db.execute(`ALTER TABLE self_promo_config DROP COLUMN same_channel`);
    }
    if (await hasColumn(db, 'announcement_channel_id')) {
        await db.execute(`ALTER TABLE self_promo_config DROP COLUMN announcement_channel_id`);
    }
    console.log('[Migration 095] Rolled back - self-promo announcement channel columns dropped');
}
