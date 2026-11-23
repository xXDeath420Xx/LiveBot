/**
 * Migration runner (H-637). `npm run migrate` pointed at this file, which did not exist.
 *
 * By default it runs ONE named migration at a time. The `migrations` table stopped recording at
 * 321 (2026-10-09); later migrations were applied by hand, so "run everything not recorded" would
 * replay migrations that already ran.
 *
 *   npm run migrate                         list migration files with no row in `migrations` (runs nothing)
 *   npm run migrate -- 437_some_change.js   run that migration's up(pool) and record it
 *   npm run migrate -- 437_some_change.js --force    run it even though it is recorded
 *   npm run migrate -- 437_some_change.js --record-only   record it without running (it was applied by hand)
 *
 * Batch mode (2026-11-22, used by scripts/deploy.sh for STAGING only):
 *   npm run migrate -- --pending-after=477 --require-db=cert_staging [--dry-run]
 *     runs, in file-name order, every .js migration numbered ABOVE 477 that has no row in `migrations`.
 *     The floor exists because of the gap above: from 478 on, migrations are written to be re-runnable
 *     (CREATE TABLE IF NOT EXISTS, column checks), and are recorded when they run; below it they are not.
 *     --require-db is mandatory in batch mode: the runner asks the server for SELECT DATABASE() and stops
 *     before running anything unless it is exactly that name. --dry-run lists what would run and runs nothing.
 *     .sql files above the floor are listed as "apply by hand" and are not run.
 *
 * --require-db also works with a single named migration.
 * Only .js migrations exporting up(pool) are run; .sql files are listed but must be applied by hand.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name) => {
    const a = args.find((x) => x.startsWith(`--${name}=`));
    return a === undefined ? undefined : a.slice(name.length + 3);
};
const force = flag('force');
const recordOnly = flag('record-only');
const dryRun = flag('dry-run');
const pendingAfter = value('pending-after');
const requireDb = value('require-db');
const target = args.find((a) => !a.startsWith('--'));

export const migrationNumber = (f) => {
    const m = String(f).match(/^(\d+)/);
    return m ? Number(m[1]) : NaN;
};

/** The batch-mode selection, kept pure for tests: unrecorded files numbered above `after`, in name order. */
export function selectPending(files, recordedNames, after) {
    const above = files.filter((f) => /^\d+.*\.(js|sql)$/.test(f) && f !== 'run.js' && migrationNumber(f) > after).sort();
    const pending = above.filter((f) => !recordedNames.has(f));
    return { run: pending.filter((f) => f.endsWith('.js')), byHand: pending.filter((f) => f.endsWith('.sql')) };
}

let pool;

async function recorded() {
    const [rows] = await pool.query('SELECT name FROM migrations');
    return new Set(rows.map((r) => r.name));
}

async function checkDatabase() {
    if (requireDb === undefined) return;
    if (!requireDb) throw new Error('--require-db needs a database name');
    const [[row]] = await pool.query('SELECT DATABASE() AS db');
    if (row?.db !== requireDb) throw new Error(`connected to database ${row?.db ?? '(none)'}, not ${requireDb}; nothing was run`);
    console.log(`Database check: connected to ${row.db}.`);
}

async function runOne(name, done) {
    const file = path.join(dir, name);
    const mod = await import(pathToFileURL(file).href);
    const up = mod.up || mod.default?.up || (typeof mod.default === 'function' ? mod.default : null);
    if (typeof up !== 'function') throw new Error(`${name} exports no up() function`);
    console.log(`Running ${name}...`);
    await up(pool);
    if (!done.has(name)) await pool.query('INSERT INTO migrations (name) VALUES (?)', [name]);
    console.log(`Done: ${name}`);
}

async function batch(done) {
    const after = Number(pendingAfter);
    const { run, byHand } = selectPending(fs.readdirSync(dir), done, after);
    for (const f of byHand) console.log(`  apply by hand (.sql, not run): ${f}`);
    if (!run.length) { console.log(`No pending .js migrations above ${after}.`); return; }
    console.log(`${run.length} pending .js migration(s) above ${after}${dryRun ? ' (dry run: nothing is run)' : ''}:`);
    for (const f of run) console.log(`  ${f}`);
    if (dryRun) return;
    for (const f of run) await runOne(f, done);
    console.log(`Applied ${run.length} migration(s).`);
}

function checkArgs() {
    if (pendingAfter === undefined) return;
    const after = Number(pendingAfter);
    if (pendingAfter === '' || !Number.isInteger(after) || after < 0) throw new Error(`--pending-after needs a migration number, got "${pendingAfter}"`);
    if (requireDb === undefined) throw new Error('--pending-after needs --require-db=<database> (batch mode never guesses the database)');
    if (target) throw new Error('give either one migration name or --pending-after, not both');
}

async function main() {
    checkArgs();   // before connecting: a bad batch call never opens the pool
    pool = (await import('../utils/db.js')).default;
    await checkDatabase();
    const done = await recorded();
    if (pendingAfter !== undefined) return batch(done);
    if (!target) {
        const files = fs.readdirSync(dir).filter((f) => /^\d+.*\.(js|sql)$/.test(f) && f !== 'run.js').sort();
        const missing = files.filter((f) => !done.has(f));
        console.log(`${files.length} migration files, ${done.size} recorded, ${missing.length} not recorded.`);
        console.log('Recording stopped at 321 (2026-10-09); most of these were applied by hand. Check before running any.');
        for (const f of missing) console.log(`  ${f}`);
        return;
    }
    const name = path.basename(target);
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) throw new Error(`No such migration: ${name}`);
    if (done.has(name) && !force) throw new Error(`${name} is already recorded; add --force to run it again`);
    if (dryRun) { console.log(`Dry run: would ${recordOnly ? 'record' : 'run'} ${name}.`); return; }
    if (recordOnly) {
        if (!done.has(name)) await pool.query('INSERT INTO migrations (name) VALUES (?)', [name]);
        console.log(`Recorded ${name} without running it.`);
        return;
    }
    if (!name.endsWith('.js')) throw new Error(`${name} is not a .js migration; apply it by hand, then use --record-only`);
    await runOne(name, done);
}

// Imported by tests for selectPending: run only as a script.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main()
        .then(() => process.exit(0))
        .catch((err) => { console.error(`Migration failed: ${err.message}`); process.exit(1); });
}
