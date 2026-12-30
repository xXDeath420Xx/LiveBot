/**
 * 704, BY HAND: takes settings and tables out of the database that nothing uses (COM-45 and LIVE-56, 29 December 2026): 47 columns, 5
 * tables, and the saved rules of 8 commands that are gone. No page shows these settings and no code reads them. The reward roles in
 * level_rewards and role_rewards were never given: the bot reads level_role_rewards.
 * The stream settings among them: a summary of each stream and who may see a YouTube recording (guilds, subscriptions, channel_settings,
 * twitch_teams, user_preferences) were never finished; Discord gives the subscriber role itself (sub_role_id); there is no e-mail summary; the
 * wishlist role and the thank-you for Throne gifts and the anonymous Ko-fi posts never did anything. On 29 December 2026 not one row held
 * anything but the default in these.
 *
 * No deploy runs this: migrations/run.js, scripts/deploy.sh and CI only take the files directly in migrations/. Run it when the code of
 * the same commit is live, because the version before it still wrote some of these columns and read others (notify_gift_thankyou, sub_role_id).
 *
 *   cd /home/death/CertiFriedUtility
 *   F=backups/leftovers/leftover-settings-$(date +%Y%m%d).sql.gz
 *   node migrations/by-hand/704_drop_leftover_settings.js --write-backup=$F     saves what would be lost, as SQL
 *   node migrations/by-hand/704_drop_leftover_settings.js --backup=$F           only checks
 *   node migrations/by-hand/704_drop_leftover_settings.js --backup=$F --drop    checks, then removes
 *
 * The backup has the five tables whole, how each column was made with every row that is not at its default, and the rules. Right before
 * anything is removed the same text is made again and has to be the same, so nothing that changed in between is lost.
 * Running it twice does no harm: what is gone is skipped.
 *
 * Put it back:  zcat <the backup> | mariadb <database>
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const NAME = '704_drop_leftover_settings.js';
export const TABLES = Object.freeze(['automod_user_whitelist', 'economy', 'level_rewards', 'leveling', 'role_rewards']);
export const COLUMNS = Object.freeze({
    achievement_config: ['dm_notifications', 'show_progress'],
    channel_settings: ['privacy_level', 'privacy_setting', 'summary_persistence'],
    guilds: ['ai_ticket_autoresponder', 'auto_delete_stream_summary', 'enable_stream_summaries', 'leveling_enabled', 'leveling_xp_rate', 'leveling_xp_cooldown', 'leveling_ignored_channels', 'leveling_ignored_roles',
        'privacy_level', 'privacy_setting', 'summary_persistence', 'youtube_visibility_level'],
    kofi_config: ['announce_anonymous'],
    qotd_channels: ['embed_enabled'],
    server_stats: ['total_members', 'online_members'],
    streamers: ['kick_username', 'last_vod_id'],
    subscriptions: ['privacy_level', 'privacy_setting', 'summary_persistence', 'youtube_visibility_level', 'youtube_vod_notifications'],
    suggestion_config: ['min_votes_for_approval'],
    ticket_config: ['auto_close_hours', 'use_threads'],
    throne_guild_settings: ['notify_gift_thankyou', 'wishlist_role_enabled', 'wishlist_role_id'],
    twitch_analytics_alerts_config: ['email_digest_enabled', 'email_digest_to'],
    twitch_role_sync_config: ['sub_role_id'],
    twitch_teams: ['privacy_level'],
    user_preferences: ['privacy_level'],
    user_privacy_settings: ['opt_out_activity_tracking', 'opt_out_voice_tracking', 'data_retention_days'],
    weather_config: ['alert_types', 'monitor_regions', 'alert_channel_id', 'check_interval'],
    welcome_settings: ['welcome_banner_enabled'],
});
const RULES = 'guild_command_restrictions';
/** Commands that were renamed or removed; a rule is looked up by the command's name of today. */
export const GONE_COMMANDS = Object.freeze(['bet', 'counting', 'info', 'instagram', 'rumble', 'social', 'tarot', 'trivia']);

const refuse = (why) => Object.assign(new Error(`Refused: ${why}`), { code: 'DROP_REFUSED' });
const q = (name) => `\`${name}\``;
const LAST = '-- End of the backup';

/** table -> { columns: its column names, key: its primary key }, for the tables of this script that are there. */
async function shapes(db) {
    const names = [...TABLES, ...Object.keys(COLUMNS), RULES];
    const [rows] = await db.query('SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_KEY AS k FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?) ORDER BY TABLE_NAME, ORDINAL_POSITION', [names]);
    const out = new Map();
    for (const { t, c, k } of rows) {
        const shape = out.get(t) ?? out.set(t, { columns: [], key: [] }).get(t);
        shape.columns.push(c);
        if (k === 'PRI') shape.key.push(c);
    }
    return out;
}

/** What is still there of the list: { tables, columns: { table: [names] }, rules: is the table of the rules there }. */
async function leftNow(db) {
    const have = await shapes(db);
    const columns = Object.fromEntries(Object.entries(COLUMNS).map(([t, names]) => [t, names.filter((c) => have.get(t)?.columns.includes(c))]).filter(([, names]) => names.length));
    return { have, tables: TABLES.filter((t) => have.has(t)), columns, rules: have.has(RULES) };
}

/** The database writes the values as SQL itself (QUOTE), so nothing is changed on the way through this program. */
const values = (columns, join) => columns.map((c) => `QUOTE(${q(c)})`).join(join);
async function lines(db, sql, params = []) { return (await db.query(sql, params))[0].map((r) => r.line); }
const inserts = (db, table, { columns, key }, where = '', params = []) => lines(db,
    `SELECT CONCAT('INSERT INTO ${q(table)} (${columns.map(q).join(', ')}) VALUES (', ${values(columns, ", ', ', ")}, ');') AS line FROM ${q(table)}${where} ORDER BY ${(key.length ? key : columns).map(q).join(', ')}`, params);

/** Everything that would be lost, as SQL that puts it back. */
export async function backupText(db) {
    const { have, tables, columns, rules } = await leftNow(db);
    const madeAs = async (t) => (await db.query(`SHOW CREATE TABLE ${q(t)}`))[0][0]['Create Table'];
    const out = [];
    for (const t of tables) out.push(`${await madeAs(t)};`, ...await inserts(db, t, have.get(t)));
    for (const [t, names] of Object.entries(columns)) {
        const { key } = have.get(t);
        const made = (await madeAs(t)).split('\n').map((l) => l.trim().replace(/,$/, ''));
        for (const c of names) out.push(`ALTER TABLE ${q(t)} ADD COLUMN IF NOT EXISTS ${made.find((l) => l.startsWith(`${q(c)} `))};`);
        const set = names.map((c, i) => `'${i ? ', ' : ''}${q(c)} = ', QUOTE(${q(c)})`).join(', ');
        const at = key.map((c, i) => `'${i ? ' AND ' : ''}${q(c)} = ', QUOTE(${q(c)})`).join(', ');
        out.push(...await lines(db, `SELECT CONCAT('UPDATE ${q(t)} SET ', ${set}, ' WHERE ', ${at}, ';') AS line FROM ${q(t)}
            WHERE NOT (${names.map((c) => `${q(c)} <=> DEFAULT(${q(c)})`).join(' AND ')}) ORDER BY ${key.map(q).join(', ')}`));
    }
    if (rules) out.push(...await inserts(db, RULES, have.get(RULES), ' WHERE command_name IN (?)', [GONE_COMMANDS]));
    return out.length ? `${out.join('\n')}\n${LAST}\n` : '';
}

/** Writes the backup into a new file; returns the number of rows in it. */
export async function writeBackup(db, file) {
    if (fs.existsSync(file)) throw refuse(`${file} is there already; name a new file`);
    const text = await backupText(db);
    if (!text) throw refuse('nothing of the list is left');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.partial`, zlib.gzipSync(text), { mode: 0o640 });
    fs.renameSync(`${file}.partial`, file);
    return text.split('\n').filter((l) => /^(INSERT INTO|UPDATE) /.test(l)).length;
}

/** Every check; changes nothing. Returns what would go: { tables, columns, rules }. */
export async function checkBeforeDrop(db, { backup } = {}) {
    const left = await leftNow(db);
    const now = await backupText(db);
    if (!now) return left;
    const [into] = await db.query(
        `SELECT DISTINCT TABLE_NAME AS name FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IN (?) AND TABLE_NAME NOT IN (?)`, [TABLES, TABLES]);
    if (into.length) throw refuse(`other tables have foreign keys into these: ${into.map((r) => r.name).join(', ')}`);
    if (!backup) throw refuse('name the backup with --backup=<file>');
    let saved;
    try { saved = zlib.gunzipSync(fs.readFileSync(backup)).toString('utf8'); } catch (err) { throw refuse(`${backup} cannot be read: ${err.message}`); }
    if (saved !== now) throw refuse(saved.endsWith(`${LAST}\n`) ? `${backup} does not hold what the database holds now. Something still writes to one of these, or part of it is gone already. Make a new backup and look at what differs.` : `${backup} is not whole`);
    return left;
}

/** The checks, then the drop. Returns what went, one line each. */
export async function dropLeftovers(db, options) {
    const { tables, columns, rules } = await checkBeforeDrop(db, options);
    const done = [];
    for (const t of tables) { await db.query(`DROP TABLE ${q(t)}`); done.push(`table ${t}`); }
    for (const [t, names] of Object.entries(columns)) {
        await db.query(`ALTER TABLE ${q(t)} ${names.map((c) => `DROP COLUMN ${q(c)}`).join(', ')}`);
        done.push(...names.map((c) => `column ${t}.${c}`));
    }
    const gone = rules ? Number((await db.query(`DELETE FROM ${RULES} WHERE command_name IN (?)`, [GONE_COMMANDS]))[0].affectedRows) : 0;
    if (gone) done.push(`${gone} saved rules for ${GONE_COMMANDS.join(', ')}`);
    await db.query('DELETE FROM data_retention_policy WHERE table_name IN (?)', [TABLES]);
    await db.query('INSERT IGNORE INTO migrations (name) VALUES (?)', [NAME]);
    return done;
}

async function main(args) {
    const value = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
    const say = (line) => process.stdout.write(`${line}\n`);
    const target = value('write-backup');
    const drop = args.includes('--drop');
    if (target !== undefined && drop) throw refuse('make the backup first; then run this again with --backup=<file> --drop');
    const db = (await import('../../utils/db.js')).default;
    say(`Database: ${(await db.query('SELECT DATABASE() AS name'))[0][0].name}`);
    if (target !== undefined) say(`Backup: ${target}, ${await writeBackup(db, target)} rows.`);
    const options = { backup: target ?? value('backup') };
    if (drop) {
        const done = await dropLeftovers(db, options);
        say(done.length ? `Removed:\n  ${done.join('\n  ')}` : 'Nothing of the list is left.');
        return;
    }
    const { tables, columns } = await checkBeforeDrop(db, options);
    say(`All checks passed. --drop would remove ${tables.length} tables, ${Object.values(columns).flat().length} columns and the rules of ${GONE_COMMANDS.length} commands. Nothing was changed.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2))
        .then(() => process.exit(0))
        .catch((err) => { console.error(err.message); process.exit(1); });
}
