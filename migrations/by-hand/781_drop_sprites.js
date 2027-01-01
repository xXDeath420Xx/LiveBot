/**
 * 781, BY HAND: takes the data of the sprite tracker out of the database (closed on 30 December 2026): 11 tables, among them the stored Epic
 * sign-ins, and the rows other tables hold for it: the settings of the /sprites page and rules for the command. The Fortnite news feed
 * (fortnite_feeds, fortnite_feed_seen) and Fortnite in Game news stay and are not touched.
 *
 * No deploy runs this: migrations/run.js, scripts/deploy.sh and CI only take the files directly in migrations/. The owner says when. Run it
 * after the code of the same commit is live and has been started once: it changes the tracker posts in Discord first (core/sprites-closed.js),
 * and the drop is refused while none of them was looked at. Until the drop nothing reads the sign-ins and nothing calls
 * Epic; only /privacy uses these tables, to hand out or delete what a member asks for.
 *
 *   cd /home/death/CertiFriedUtility
 *   F=backups/leftovers/sprites-$(date +%Y%m%d).sql.gz
 *   node migrations/by-hand/781_drop_sprites.js --write-backup=$F     saves what would be lost, as SQL
 *   node migrations/by-hand/781_drop_sprites.js --backup=$F           only checks
 *   node migrations/by-hand/781_drop_sprites.js --backup=$F --drop    checks, then removes
 *
 * The Epic sign-ins and the tracker passwords are never copied: the backup names them as left out, and they cannot be put back. Right before
 * anything is removed the same text is made again and has to be the same, so nothing that changed in between is lost. Running it twice does
 * no harm: what is gone is skipped.
 *
 * Put it back (without the sign-ins):  zcat <the backup> | mariadb --binary-mode <database>
 * (without --binary-mode the line ends inside texts change; the settings tables have to be there, as in every database of ours)
 *
 * It has been run on production: the tables are gone. core/sprites-closed.js, which closed the tracker posts and served /privacy until
 * then, was removed after it; against a database that still has the tables with open posts this refuses, as nothing closes them any more.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const NAME = '781_drop_sprites.js';
export const TABLES = Object.freeze([
    'epic_sprite_accounts', 'epic_sprite_announced', 'epic_sprite_buyback', 'epic_sprite_code_alerts', 'epic_sprite_codes', 'epic_sprite_discord_embeds', 'epic_sprite_discord_links',
    'epic_sprite_events', 'epic_sprite_meta', 'epic_sprite_observed_variants', 'epic_sprite_release_schedule',
]);
/** Never written anywhere. The first one cannot be NULL, so the backup has '' in its place. */
export const SECRET = Object.freeze({ epic_sprite_accounts: ['refresh_token_enc', 'device_id_enc', 'device_secret_enc', 'password_hash'] });
/** Rows of tables that stay. */
export const ROWS = Object.freeze({
    guild_feature_config: "feature_key = 'sprites'",
    guild_feature_flags: "feature_key = 'sprites'",
    guild_command_restrictions: "command_name = 'sprites'",
});

const refuse = (why) => Object.assign(new Error(`Refused: ${why}`), { code: 'DROP_REFUSED' });
const q = (name) => `\`${name}\``;
const LAST = '-- End of the backup';

/** table -> { columns, key }, for the tables that are there. Columns the database works out itself are left out. */
async function shapes(db) {
    const [rows] = await db.query('SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_KEY AS k, EXTRA AS x FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?) ORDER BY TABLE_NAME, ORDINAL_POSITION',
        [[...TABLES, ...Object.keys(ROWS)]]);
    const out = new Map();
    for (const { t, c, k, x } of rows) {
        const shape = out.get(t) ?? out.set(t, { columns: [], key: [] }).get(t);
        if (!/GENERATED/i.test(x || '')) shape.columns.push(c);
        if (k === 'PRI') shape.key.push(c);
    }
    return out;
}

/** The rows as INSERT lines. The database writes the values as SQL itself (QUOTE); a secret is never asked for. */
async function inserts(db, table, { columns, key }, where = '') {
    const secret = SECRET[table] ?? [];
    const value = (c) => (!secret.includes(c) ? `QUOTE(${q(c)})` : c === secret[0] ? "QUOTE('')" : "'NULL'");
    const [rows] = await db.query(`SELECT CONCAT('INSERT INTO ${q(table)} (${columns.map(q).join(', ')}) VALUES (', ${columns.map(value).join(", ', ', ")}, ');') AS line FROM ${q(table)}${where ? ` WHERE ${where}` : ''} ORDER BY ${(key.length ? key : columns).map(q).join(', ')}`);
    // CONCAT gives NULL for a line longer than max_allowed_packet: that row would be missing from the backup without a word.
    if (rows.some((r) => r.line === null)) throw refuse(`a row of ${table} is too long to be written as one line (max_allowed_packet)`);
    return rows.map((r) => r.line);
}

/** Everything that would be lost and may be kept, as SQL that puts it back. '' when nothing is left. */
export async function backupText(db) {
    const have = await shapes(db);
    const out = [];
    for (const t of TABLES.filter((name) => have.has(name))) {
        if (SECRET[t]) out.push(`-- ${t}: left out on purpose: ${SECRET[t].join(', ')}`);
        out.push(`${(await db.query(`SHOW CREATE TABLE ${q(t)}`))[0][0]['Create Table']};`, ...await inserts(db, t, have.get(t)));
    }
    for (const [t, where] of Object.entries(ROWS)) if (have.has(t)) out.push(...await inserts(db, t, have.get(t), where));
    return out.length ? `${out.join('\n')}\n${LAST}\n` : '';
}

/** Refuses while the tracker posts in Discord still show what is going to be deleted. */
async function postsClosed(db, have) {
    if (have.has('epic_sprite_discord_embeds')) {
        const [[{ n, seen }]] = await db.query('SELECT COUNT(*) AS n, COALESCE(SUM(broken = 2), 0) AS seen FROM `epic_sprite_discord_embeds`');
        if (Number(n) && !Number(seen)) throw refuse(`none of the ${n} tracker posts in Discord was closed yet. The code that does it has not run: is the release live, and started for some minutes?`);
    }
}

/** Writes the backup into a new file; returns the number of rows in it. */
export async function writeBackup(db, file) {
    if (fs.existsSync(file)) throw refuse(`${file} is there already; name a new file`);
    await postsClosed(db, await shapes(db));
    const text = await backupText(db);
    if (!text) throw refuse('nothing of the list is left');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.partial`, zlib.gzipSync(text), { mode: 0o640 });
    fs.renameSync(`${file}.partial`, file);
    return text.split('\n').filter((l) => l.startsWith('INSERT INTO ')).length;
}

/** Every check; changes nothing. Returns the tables that would go. */
export async function checkBeforeDrop(db, { backup } = {}) {
    const have = await shapes(db);
    const tables = TABLES.filter((t) => have.has(t));
    const now = await backupText(db);
    if (!now) return tables;
    await postsClosed(db, have);
    const [into] = await db.query(
        `SELECT DISTINCT TABLE_NAME AS name FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IN (?) AND TABLE_NAME NOT IN (?)`, [TABLES, TABLES]);
    if (into.length) throw refuse(`other tables have foreign keys into these: ${into.map((r) => r.name).join(', ')}`);
    if (!backup) throw refuse('name the backup with --backup=<file>');
    let saved;
    try { saved = zlib.gunzipSync(fs.readFileSync(backup)).toString('utf8'); } catch (err) { throw refuse(`${backup} cannot be read: ${err.message}`); }
    if (saved !== now) throw refuse(saved.endsWith(`${LAST}\n`) ? `${backup} does not hold what the database holds now. Something still writes to one of these, or part of it is gone already. Make a new backup and look at what differs.` : `${backup} is not whole`);
    return tables;
}

/** The checks, then the drop. Returns what went, one line each. */
export async function dropSprites(db, options) {
    const tables = await checkBeforeDrop(db, options);
    const have = await shapes(db);
    const done = [];
    for (const t of tables) { await db.query(`DROP TABLE ${q(t)}`); done.push(`table ${t}`); }
    for (const [t, where] of Object.entries(ROWS)) {
        const gone = have.has(t) ? Number((await db.query(`DELETE FROM ${q(t)} WHERE ${where}`))[0].affectedRows) : 0;
        if (gone) done.push(`${gone} row(s) of ${t}`);
    }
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
    if (target !== undefined) say(`Backup: ${target}, ${await writeBackup(db, target)} rows. The Epic sign-ins and tracker passwords are not in it.`);
    const options = { backup: target ?? value('backup') };
    if (drop) {
        const done = await dropSprites(db, options);
        say(done.length ? `Removed:\n  ${done.join('\n  ')}` : 'Nothing of the list is left.');
        return;
    }
    const tables = await checkBeforeDrop(db, options);
    say(`All checks passed. --drop would remove ${tables.length} tables and the rows for the tracker in ${Object.keys(ROWS).length} others. Nothing was changed.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2))
        .then(() => process.exit(0))
        .catch((err) => { console.error(err.message); process.exit(1); });
}
