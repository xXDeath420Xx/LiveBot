#!/usr/bin/env node
// scripts/ci/migrate-from-scratch.mjs: apply EVERY migration in migrations/ in order to an EMPTY database (CI only).
// Refuses to run unless DB_NAME starts with "cf_ci" and CF_CI_SCRATCH_DB=1, so it can never touch staging or production.
//   CF_CI_SCRATCH_DB=1 DB_HOST=... DB_USER=... DB_PASSWORD=... DB_NAME=cf_ci node scripts/ci/migrate-from-scratch.mjs
// Prints one line per migration (ok / FAIL / skip) and exits 1 when a migration fails that is not listed in
// scripts/ci/migrations-known-broken.txt, or when a listed one now passes (so the list can only shrink).
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = path.join(root, 'migrations');
if (process.env.CF_CI_SCRATCH_DB !== '1' || !/^cf_ci/.test(process.env.DB_NAME || '')) {
    console.error('refusing: set CF_CI_SCRATCH_DB=1 and a DB_NAME starting with cf_ci (throwaway CI database only)');
    process.exit(2);
}
const knownFile = path.join(root, 'scripts', 'ci', 'migrations-known-broken.txt');
const known = new Map();
if (fs.existsSync(knownFile)) {
    for (const line of fs.readFileSync(knownFile, 'utf8').split('\n')) {
        const m = line.match(/^(\S+\.js)\s*(.*)$/);
        if (m && !line.startsWith('#')) known.set(m[1], m[2]);
    }
}
const { default: pool } = await import(pathToFileURL(path.join(root, 'utils', 'db.js')).href);
const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()');
if (n > 0 && process.env.CF_CI_ALLOW_NONEMPTY !== '1') {
    console.error(`refusing: ${process.env.DB_NAME} already has ${n} tables (from-scratch means empty)`);
    process.exit(2);
}
// Tables no migration creates (runtime-created, or older than migrations/037): see tests/db/baseline-schema.sql
const baseline = path.join(root, 'tests', 'db', 'baseline-schema.sql');
if (fs.existsSync(baseline) && process.env.CF_CI_NO_BASELINE !== '1') {
    const mysql = (await import('mysql2/promise')).default;
    const c = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, multipleStatements: true });
    await c.query(fs.readFileSync(baseline, 'utf8'));
    await c.end();
    const [[{ b }]] = await pool.query('SELECT COUNT(*) AS b FROM information_schema.tables WHERE table_schema = DATABASE()');
    console.log(`baseline: ${b} tables from tests/db/baseline-schema.sql`);
}
await pool.query(`CREATE TABLE IF NOT EXISTS migrations (
    id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(255) NOT NULL UNIQUE,
    executed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

const files = fs.readdirSync(dir).filter((f) => /^\d+.*\.js$/.test(f) && f !== 'run.js').sort();
const quiet = { log: console.log, info: console.info, warn: console.warn };
const failed = [], fixed = [], unexpected = [];
const t0 = Date.now();
for (const f of files) {
    let err = null;
    const out = [];
    console.log = console.info = console.warn = (...a) => out.push(a.join(' '));
    try {
        const mod = await import(pathToFileURL(path.join(dir, f)).href);
        const up = mod.up || mod.default?.up || (typeof mod.default === 'function' ? mod.default : null);
        if (typeof up !== 'function') throw new Error('exports no up()');
        await up(pool);
        await pool.query('INSERT IGNORE INTO migrations (name) VALUES (?)', [f]);
    } catch (e) { err = e; }
    Object.assign(console, quiet);
    if (err) {
        failed.push(f);
        const why = `${err.code || ''} ${String(err.message || err).split('\n')[0]}`.trim().slice(0, 220);
        if (known.has(f)) console.log(`known-broken ${f}: ${why}`);
        else { unexpected.push(f); console.log(`FAIL ${f}: ${why}`); }
    } else {
        if (known.has(f)) fixed.push(f);
        if (process.env.CF_CI_VERBOSE === '1') console.log(`ok   ${f}`);
    }
}
// Reference rows (achievement definitions) and invented fixtures the DB tests need: tests/db/ci-seed.sql
const seed = path.join(root, 'tests', 'db', 'ci-seed.sql');
if (fs.existsSync(seed) && process.env.CF_CI_NO_SEED !== '1') {
    const mysql = (await import('mysql2/promise')).default;
    const c = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, multipleStatements: true, charset: 'utf8mb4' });
    await c.query(fs.readFileSync(seed, 'utf8'));
    await c.end();
    console.log('seed: tests/db/ci-seed.sql loaded');
}
const [[{ t }]] = await pool.query('SELECT COUNT(*) AS t FROM information_schema.tables WHERE table_schema = DATABASE()');
console.log(`\n${files.length} migrations in ${((Date.now() - t0) / 1000).toFixed(1)} s: ${files.length - failed.length} ok, ` +
    `${failed.length - unexpected.length} known-broken, ${unexpected.length} unexpected failures; ${t} tables.`);
if (fixed.length) console.log(`These now pass; remove them from scripts/ci/migrations-known-broken.txt: ${fixed.join(' ')}`);
await pool.end().catch(() => {});
process.exit(unexpected.length || fixed.length ? 1 : 0);
