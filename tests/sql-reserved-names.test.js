// A column named with a word the database reserves stops the whole query, and tests with canned answers do not notice (the weekly recap, 2026-12-29:
// "AS before"). Reads every query in the code and refuses such names unless they are in backticks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
// MariaDB's reserved words that somebody might pick as a name (https://mariadb.com/docs/server/reference/sql-structure/sql-language-structure/reserved-words).
const RESERVED = new Set(`before between both by call cascade case change check column condition continue convert cross default delete desc describe distinct
    drop each else exists exit explain fetch for force foreign from general grant group having ignore in index inner insert interval into is join key keys
    kill leading leave left like limit lines load lock long loop match mod natural not null numeric offset on optimize option or order out outer over partition precision
    primary procedure purge range read references release rename repeat replace require restrict return returning revoke right rows schema select set show signal slow
    sql starting table then to trailing trigger true undo union unique unlock update usage use using values when where while window with write`.split(/\s+/).filter(Boolean));

function* files(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === 'public' || e.name.startsWith('.')) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) yield* files(p); else if (/\.(c|m)?js$/.test(e.name)) yield p;
    }
}
export function reservedNames(src) {
    const hits = [];
    for (const m of src.matchAll(/`(?:[^`\\]|\\.)*`|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g)) {
        if (!/\bSELECT\b[\s\S]*\bFROM\b/.test(m[0])) continue;
        for (const a of m[0].matchAll(/\bAS\s+([A-Za-z_]+)\b(?!\s*\()/g)) if (RESERVED.has(a[1].toLowerCase())) hits.push(a[0]);
    }
    return hits;
}

test('the check sees the mistake and leaves normal names alone', () => {
    assert.deepEqual(reservedNames("pool.execute(`SELECT SUM(n) AS before FROM t`)"), ['AS before']);
    assert.deepEqual(reservedNames("pool.execute(`SELECT SUM(n) AS week_before, CAST(x AS UNSIGNED) AS rows_kept FROM t`)"), []);
});

test('no query in the code names a column with a reserved word', () => {
    const bad = [];
    for (const top of ['core', 'commands', 'dashboard', 'events', 'handlers', 'interactions', 'jobs', 'services', 'utils', 'stream-relay']) {
        const dir = path.join(ROOT, top); if (!fs.existsSync(dir)) continue;
        for (const f of files(dir)) for (const h of reservedNames(fs.readFileSync(f, 'utf8'))) bad.push(`${path.relative(ROOT, f)}: ${h}`);
    }
    assert.deepEqual(bad, []);
});
