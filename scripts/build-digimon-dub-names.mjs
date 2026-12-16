/*
 * Writes core/digimon-dub-names.js: every Digimon in digimon_data whose English (dub) name differs from the
 * Japanese name the data uses (digi-api), so players can tame or look one up by either ("Crabmon" or "Ganimon").
 *
 *   cd ~/CertiFriedUtility && set -a && source .env && set +a && node scripts/build-digimon-dub-names.mjs
 *
 * Source: digimon.net's English encyclopedia. Each entry's address is the Japanese name ("ganimon",
 * "tyranomon_x") and the page shows the English one ("Crabmon", "Tyrannomon (X Antibody)"). The list comes from
 * the page's own search endpoint, 96 entries a request, one request a second. Re-run after importing new Digimon.
 *
 *   --ref <file>    use a saved copy of that list ([{ slug, name }]) instead of fetching it
 *   --names <file>  read our names from a file (one per line) instead of the database
 *
 * Three kinds of pair, checked in this order for each of our names, full and without its bracketed variant:
 *   official  the entry's address is our name, and its English name differs
 *   derived   a longer name containing an official base name, swapped in ("Death Tyranomon" -> deathtyrannomon)
 * HAND_CHECKED_DUB_NAMES in core/digimon-logic.js wins over both, and its pairs are swapped in like official ones.
 * A pair whose English name is another Digimon's own name is dropped and reported, so a name never means two.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { normaliseName, HAND_CHECKED_DUB_NAMES } from '../core/digimon-logic.js';

const arg = flag => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : null; };
const OUT = new URL('../core/digimon-dub-names.js', import.meta.url);
const LIST = 'https://digimon.net/reference_en/request.php';
const UA = 'CertiFriedMultitool/1.0 (Discord bot; https://certifriedmultitool.com)';

async function fetchReference() {
    const rows = [];
    for (let next = 0; ;) {
        const url = `${LIST}?digimon_name=&name=&digimon_level=&attribute=&type=&next=${next}&view_more=`;
        const res = await fetch(url, { headers: { 'User-Agent': UA, 'X-Requested-With': 'XMLHttpRequest' }, signal: AbortSignal.timeout(30000) });
        if (!res.ok) throw new Error(`digimon.net answered HTTP ${res.status}`);
        const page = await res.json();
        if (!page?.rows?.length) break;
        rows.push(...page.rows.map(r => ({ slug: r.directory_name, name: r.name })));
        if (!page.next || page.next === next) break;
        next = page.next;
        await new Promise(r => setTimeout(r, 1000));
    }
    return rows;
}

async function ourNames() {
    const file = arg('--names');
    if (file) return readFileSync(file, 'utf8').split('\n').map(s => s.trim()).filter(Boolean);
    const { default: pool } = await import('../utils/db.js');
    const [rows] = await pool.query('SELECT name FROM digimon_data');
    await pool.end?.();
    return rows.map(r => r.name);
}

const base = name => normaliseName(String(name).replace(/\(.*?\)/g, ''));
// "tyranomon_x" / "chaosdramon-x" are the X-Antibody forms; our data spells those "(X-Antibody)".
const slugKeys = slug => {
    const keys = [normaliseName(slug)];
    const x = String(slug).match(/^(.*)[_-]x$/i);
    if (x) keys.push(normaliseName(x[1]) + 'xantibody');
    return keys;
};

const ref = arg('--ref') ? JSON.parse(readFileSync(arg('--ref'), 'utf8')) : await fetchReference();
const names = await ourNames();
console.log(`${ref.length} encyclopedia entries, ${names.length} of our Digimon`);

const bySlug = new Map();
for (const r of ref) for (const k of slugKeys(r.slug)) if (!bySlug.has(k)) bySlug.set(k, r);
const english = new Set(ref.flatMap(r => [normaliseName(r.name), base(r.name)]));

// Our own names, full and base: an English name equal to one of these would make that name mean two Digimon.
const ours = new Map();
for (const n of names) for (const k of [normaliseName(n), base(n)]) if (!ours.has(k)) ours.set(k, n);

const official = {};
for (const n of names) {
    for (const k of new Set([normaliseName(n), base(n)])) {
        const r = bySlug.get(k);
        if (!r || official[k]) continue;
        // A base key pairs with the English base ("ganimon" -> "Crabmon", not "Crabmon (X Antibody)").
        const en = k === normaliseName(n) && k !== base(n) ? r.name : r.name.replace(/\s*\(.*?\)/g, '').trim();
        // "Justimon" is listed as "Justimon: Accel Arm": the same name with a form added isn't a different name.
        if (!normaliseName(en).startsWith(k)) official[k] = en;
    }
}

// Base names to swap into longer ones: official pairs on plain entries, plus the hand-checked ones. Only whole
// words of our name are swapped, longest run of words first and each word once: "Death Tyranomon" -> Death
// Tyrannomon, while "Grademon" keeps its "demon" (Creepymon) and "Rapidmon" its "pidmon".
const roots = new Map(Object.entries({
    ...Object.fromEntries(Object.entries(official).filter(([jp]) => !/xantibody$/.test(jp)).map(([jp, en]) => [jp, normaliseName(en)])),
    ...HAND_CHECKED_DUB_NAMES,
}).filter(([jp, en]) => jp !== en));

function swapRoots(name) {
    const words = String(name).split(/[^\p{L}\p{N}]+/u).map(normaliseName).filter(Boolean);
    const out = [];
    for (let i = 0; i < words.length;) {
        let j = words.length;
        while (j > i && !roots.has(words.slice(i, j).join(''))) j--;
        if (j > i) { out.push(roots.get(words.slice(i, j).join(''))); i = j; } else out.push(words[i++]);
    }
    return out.join('');
}

const derived = {};
for (const n of names) {
    for (const k of new Set([normaliseName(n), base(n)])) {
        if (official[k] || HAND_CHECKED_DUB_NAMES[k] || derived[k] || english.has(k)) continue;
        const en = swapRoots(k === base(n) ? n.replace(/\(.*?\)/g, '') : n);
        if (en !== k) derived[k] = en;
    }
}

// A name that is already one of our Digimon's own names can't also be another's English name.
const dropped = [];
for (const table of [official, derived]) {
    for (const [jp, en] of Object.entries(table)) {
        const clash = ours.get(normaliseName(en));
        if (!clash || base(clash) === base(jp) || normaliseName(clash) === jp) continue;
        delete table[jp];
        // Hand-checked pairs settle some on purpose (Galgomon is English Gargomon, and we have a Gargomon too).
        if (!HAND_CHECKED_DUB_NAMES[jp]) dropped.push(`${jp} -> ${en} (is ${clash})`);
    }
}

// Hand-checked pairs that disagree with digimon.net, for a person to look at (the hand-checked one wins).
const disagree = Object.entries(HAND_CHECKED_DUB_NAMES).filter(([jp, en]) => official[jp] && normaliseName(official[jp]) !== en);
if (disagree.length) console.log(`hand-checked pairs digimon.net spells differently:\n  ${disagree.map(([jp, en]) => `${jp}: ${en} (digimon.net: ${official[jp]})`).join('\n  ')}`);

const sorted = obj => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));
const lines = obj => Object.entries(sorted(obj)).map(([k, v]) => `    ${k}: ${JSON.stringify(v)},`).join('\n');
writeFileSync(OUT, `// Generated by scripts/build-digimon-dub-names.mjs from digimon.net's English encyclopedia. Don't edit by hand:
// re-run the script (after importing new Digimon, say). Hand-checked pairs live in core/digimon-logic.js.

/** Our (Japanese) name, normalised -> the official English name as printed: ganimon -> "Crabmon". */
export const OFFICIAL_DUB_NAMES = Object.freeze({
${lines(official)}
});

/** Longer names with an official base name swapped in, normalised: deathtyranomon -> "deathtyrannomon". */
export const DERIVED_DUB_NAMES = Object.freeze({
${lines(derived)}
});
`);
console.log(`wrote ${Object.keys(official).length} official and ${Object.keys(derived).length} derived pairs`);
if (dropped.length) console.log(`dropped ${dropped.length} that would name another Digimon:\n  ${dropped.join('\n  ')}`);
process.exit(0);
