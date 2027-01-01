/**
 * "What was asked for" on Replace other bots looks before it asks (core/takeover-catalogue.js): every feature of the
 * menu has a rule, every rule that needs a decision first reads whether the decision was made, and what the rules
 * read is really in the schema. The same for the plan's "set up here already" (core/takeover-manager.js).
 * No database: the schema is read from tests/db/baseline-schema.sql and the migrations.
 *
 * How exact the schema check is: a table must be made by a CREATE TABLE. A column counts when it is in that
 * CREATE TABLE, which is exact, or when a migration names it within a few lines of the table's name, which is
 * how a column added later is found. That second way is nearness, not a parsed ALTER TABLE: it can pass a
 * column that another table nearby has, so it catches a misspelt or invented name, not every wrong one.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from '../utils/db.js';
import { CATALOGUE } from '../core/takeover-questions.js';
import { CATALOGUE_SETUP, NO_RULE_NOTE } from '../core/takeover-catalogue.js';
import { setUpWays, SET_UP_FEATURES, STANDING_SWITCHES } from '../core/takeover-manager.js';
import { HAVE_TABLES } from '../core/takeover-questionnaire.js';
import { isAutoVerifiable } from '../core/bot-retirement.js';
import { FEATURES } from '../core/takeover-bots.js';
import { FEATURE_SPECS, defaultsFor } from '../core/feature-config-spec.js';
import { SWITCHES } from '../core/feature-flags.js';
import { PAGES } from '../core/manage-nav.js';

after(() => pool.end().catch(() => {}));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const migrations = fs.readdirSync(path.join(root, 'migrations')).filter((f) => /\.(js|sql)$/.test(f)).map((f) => read(`migrations/${f}`));
const sources = [read('tests/db/baseline-schema.sql'), ...migrations];

/** Is the table made somewhere, and is the column named where the table is made or changed? */
const tableMade = (table) => sources.some((s) => new RegExp(`CREATE TABLE (IF NOT EXISTS )?\`?${table}\`?\\s*\\(`, 'i').test(s));
function columnOf(table, column) {
    const col = new RegExp(`(^|[^\\w])${column}([^\\w]|$)`);
    for (const s of sources) {
        const made = new RegExp(`CREATE TABLE (IF NOT EXISTS )?\`?${table}\`?\\s*\\(([\\s\\S]*?)\\n\\s*\\)[^,]`, 'i').exec(s);
        if (made && col.test(made[2])) return true;
        // A later migration that adds it: the column is named within a few lines of the table's name.
        const lines = s.split('\n');
        for (let i = 0; i < lines.length; i++) {
            if (new RegExp(`(^|[^\\w])${table}([^\\w]|$)`).test(lines[i]) && col.test(lines.slice(Math.max(0, i - 3), i + 25).join('\n'))) return true;
        }
    }
    return false;
}
/** The columns a condition names: the words that are not SQL, not a text and not inside a sub-query. */
const SQL_WORDS = new Set('and or is not null in coalesce json_unquote json_extract'.split(' '));
const columnsIn = (where) => [...new Set(where.replace(/IN \(SELECT[^)]*\)/gi, '').replace(/'[^']*'/g, '')
    .match(/[a-z_]+/gi)?.filter((w) => !SQL_WORDS.has(w.toLowerCase())) ?? [])];

const menu = CATALOGUE.map((c) => c.key);
const titleOf = (page) => PAGES.find((p) => p.page === page)?.title ?? FEATURE_SPECS[page]?.label ?? null;

test('every feature of the menu has a rule, and there is no rule for a feature that is not on it', () => {
    assert.deepEqual(menu.filter((k) => !CATALOGUE_SETUP[k]), [], 'on the menu, without a rule');
    assert.deepEqual(Object.keys(CATALOGUE_SETUP).filter((k) => !menu.includes(k)), [], 'a rule for nothing');
    assert.equal(menu.length, 45);
});

test('every rule is whole for its kind', () => {
    for (const [key, spec] of Object.entries(CATALOGUE_SETUP)) {
        assert.ok(['config', 'creates', 'standing', 'needs-input'].includes(spec.kind), `${key}: kind`);
        assert.ok(spec.label, `${key}: label`);
        if (spec.kind === 'needs-input') {
            assert.equal(typeof spec.done, 'function', `${key} asks for a decision without looking whether it was made`);
            assert.ok(spec.note, `${key}: says nowhere where the decision is made`);
            assert.equal(spec.apply, undefined, `${key}: a decision of the server is never made from here`);
        } else if (spec.kind === 'standing') {
            assert.ok(spec.note, `${key}: names no command`);
            assert.match(spec.note, /^\//, `${key}: the note of a standing feature starts with its command`);
            assert.equal(spec.apply, undefined, `${key}: nothing to apply`);
            assert.equal(Boolean(spec.done), Boolean(spec.off), `${key}: a switch that is read needs the words for "off", and the other way round`);
        } else {
            assert.equal(typeof spec.done, 'function', `${key}: done`);
            assert.equal(typeof spec.apply, 'function', `${key}: apply`);
        }
    }
});

test('what the server alone decides is never switched on from here', () => {
    // Opt-in for adults, announces in a channel, or sends members a direct message.
    for (const key of ['feat_grow', 'feat_achievements', 'feat_selfcare', 'feat_confessions', 'feat_pokemon', 'feat_music']) {
        assert.equal(CATALOGUE_SETUP[key].apply, undefined, key);
    }
    assert.deepEqual(CATALOGUE_SETUP.feat_grow.done.managed, ['grow', 'enabled']);
    assert.equal(Boolean(defaultsFor('grow').enabled), false, 'the grow toolkit is off until a server switches it on');
    assert.equal(CATALOGUE_SETUP.feat_grow.kind, 'needs-input');
    assert.equal(CATALOGUE_SETUP.feat_achievements.kind, 'needs-input');
});

test('every check says what it reads, and that is in the schema', () => {
    const bad = [];
    for (const [key, spec] of Object.entries(CATALOGUE_SETUP)) {
        if (!spec.done) continue;
        const reads = spec.done.reads;
        if (!Array.isArray(reads) || !reads.length) { bad.push(`${key}: does not say what it reads`); continue; }
        for (const { table, columns } of reads) {
            if (!tableMade(table)) { bad.push(`${key}: no table ${table}`); continue; }
            for (const c of columns) if (!columnOf(table, c)) bad.push(`${key}: no column ${table}.${c}`);
        }
        if (spec.done.managed) {
            const [feature, field] = spec.done.managed;
            if (!FEATURE_SPECS[feature]?.fields.some((f) => f.key === field)) bad.push(`${key}: no setting ${feature}.${field}`);
            else if (FEATURE_SPECS[feature].storage.kind !== 'managed') bad.push(`${key}: ${feature} is not kept in guild_feature_config`);
        }
        if (spec.done.flag && !SWITCHES[spec.done.flag]?.flag) bad.push(`${key}: ${spec.done.flag} is not switched by a flag`);
    }
    assert.deepEqual(bad, []);
});

test('a page that a note sends somebody to exists, by its own name', () => {
    for (const [key, spec] of Object.entries(CATALOGUE_SETUP)) {
        if (!spec.page) {
            assert.doesNotMatch(`${spec.note ?? ''} ${spec.off ?? ''}`, / page\b/, `${key}: names a page without saying which`);
            continue;
        }
        const title = titleOf(spec.page);
        assert.ok(title, `${key}: no page "${spec.page}"`);
        const text = [spec.off, spec.kind === 'standing' ? null : spec.note].filter(Boolean).join(' ');
        if (/ page\b|catalog/i.test(text)) assert.ok(text.toLowerCase().includes(title.toLowerCase()), `${key}: "${text}" does not name the page "${title}"`);
    }
});

test('nothing in the list promises that somebody will build it on request', () => {
    const texts = [NO_RULE_NOTE, ...Object.values(CATALOGUE_SETUP).flatMap((s) => [s.note, s.off])].filter(Boolean);
    for (const t of texts) assert.doesNotMatch(t, /ask and we|wire it up|!/, t);
    assert.doesNotMatch(read('core/takeover-catalogue.js'), /ask and we will wire it up/);
});

test('"set up here already" in the plan reads tables and columns that exist', () => {
    const bad = [];
    for (const feature of SET_UP_FEATURES) {
        if (!FEATURES[feature]) { bad.push(`${feature}: not a feature`); continue; }
        if (FEATURES[feature].kind === 'standing') bad.push(`${feature}: a standing feature has no setup step`);
        const ways = setUpWays(feature);
        if (!ways.length) bad.push(`${feature}: no way`);
        for (const [table, where, channel] of ways) {
            if (!tableMade(table)) { bad.push(`${feature}: no table ${table}`); continue; }
            for (const c of ['guild_id', ...columnsIn(where), ...(channel ? [channel] : [])]) {
                if (c !== '1' && !columnOf(table, c)) bad.push(`${feature}: no column ${table}.${c}`);
            }
        }
    }
    for (const [feature, table] of Object.entries(STANDING_SWITCHES)) {
        if (FEATURES[feature]?.kind !== 'standing') bad.push(`${feature}: not a standing feature`);
        if (!tableMade(table) || !columnOf(table, 'enabled')) bad.push(`${feature}: no ${table}.enabled`);
    }
    for (const [key, spec] of Object.entries(HAVE_TABLES)) {
        const [table, where] = Array.isArray(spec) ? spec : [spec, ''];
        if (!menu.includes(key)) bad.push(`${key}: not on the menu`);
        if (!tableMade(table)) { bad.push(`${key}: no table ${table}`); continue; }
        for (const c of columnsIn(where)) if (!columnOf(table, c)) bad.push(`${key}: no column ${table}.${c}`);
    }
    assert.deepEqual(bad, []);
    assert.deepEqual(columnsIn("paused = 0 AND streamer_id IN (SELECT streamer_id FROM streamers WHERE platform = 'tiktok')"), ['paused', 'streamer_id']);
    assert.equal(tableMade('no_such_table_here'), false);
    assert.equal(columnOf('qotd_channels', 'no_such_column_here'), false);
});

test('the removal gate takes a step as proof only where the plan can read it', () => {
    const source = read('core/bot-retirement.js');
    const proofs = [...source.matchAll(/\['setup_(\w+)'\]/g)].map((m) => m[1]);
    assert.deepEqual(proofs.sort(), ['qotd', 'starboard', 'suggestions'], 'removing a bot without a person is not widened by the way');
    for (const f of proofs) {
        assert.ok(SET_UP_FEATURES.includes(f), `setup_${f} is taken as proof, and nothing reads it`);
        assert.equal(isAutoVerifiable(f), true, f);
    }
    // Read by the plan and named in the gate's text as set up here, and still confirmed by a person.
    for (const f of ['welcome', 'autorole', 'tickets', 'social_feeds', 'sticky', 'forms', 'tts', 'auto_publish', 'temp_voice', 'alt_detection']) {
        assert.ok(SET_UP_FEATURES.includes(f), f);
        assert.equal(isAutoVerifiable(f), false, f);
    }
});
