import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NOT_SAVED, SETTINGS } from '../core/backup-tables.js';

/*
 * COM-7: a server backup left out the roles on role panels, the questions of ticket forms and the newer settings pages,
 * because nobody added those tables to the list. Every table that belongs to a server is now either saved or left out for
 * a written reason, and this test fails for a new one that is neither. It reads the schema from the repository: the SQL
 * of the base tables and every migration.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = ['tests/db/baseline-schema.sql', ...fs.readdirSync(path.join(root, 'migrations')).filter(f => f.endsWith('.js')).sort().map(f => `migrations/${f}`)];
const sql = files.map(f => [f, fs.readFileSync(path.join(root, f), 'utf8')]);

/** Tables that were dropped, or renamed, after the migration that made them. */
const GONE = ['bmc_config', 'currency_config', 'discord_subscriptions', 'dnd_combat_sessions', 'dnd_leaderboards', 'epic_sprite_discord_embeds', 'facebook_feeds', 'form_questions', 'forms',
    'guild_sub_live_routing', 'instagram_feeds', 'spammer_flag_allowlist'];
/** The last migration that builds its tables' names, so that they cannot be read here. Up to it they are listed by hand
 *  (critters) or belong to a streamer's channel (the stream bot). */
const NAMES_ARE_BUILT_UP_TO = 530;

/** table -> the text of its CREATE TABLE */
function tablesIn(sources) {
    const out = new Map();
    for (const [, text] of sources) {
        for (const m of text.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?\\?`?(\w+)\\?`?\s*\(/g)) {
            let depth = 1; let i = m.index + m[0].length; const from = i;
            while (i < text.length && depth) { if (text[i] === '(') depth++; else if (text[i] === ')') depth--; i++; }
            if (!out.has(m[1])) out.set(m[1], text.slice(from, i - 1));
        }
        for (const m of text.matchAll(/ALTER TABLE \\?`?(\w+)\\?`? ADD (?:COLUMN )?(?:IF NOT EXISTS )?\\?`?guild_id/g)) out.set(m[1], `${out.get(m[1]) || ''}\n guild_id `);
    }
    return out;
}
const column = (body, name) => new RegExp(`^\\s*\\\\?\`?${name}\\\\?\`?\\s`, 'm').test(body);

/** Rows that belong to a server: a guild_id, or the id of a panel, form, deck, list or feed (not of a streamer's channel). */
const HANGS_ON = ['panel_id', 'form_id', 'deck_id', 'list_id', 'feed_id', 'config_id', 'watcher_id', 'subscription_id', 'poll_id', 'connection_id', 'tag_id'];
const belongsToServer = (body) => column(body, 'guild_id') || (HANGS_ON.some(c => column(body, c)) && !column(body, 'profile_id') && !column(body, 'broadcaster_id'));

const saved = new Set(Object.keys(SETTINGS));
const left = Object.values(NOT_SAVED).flat();
const unsorted = (tables) => [...tables].filter(([t, body]) => belongsToServer(body) && !saved.has(t) && !left.includes(t) && !GONE.includes(t)).map(([t]) => t);

test('every table that belongs to a server is saved, or left out for a reason', () => {
    const tables = tablesIn(sql);
    assert.ok([...tables.values()].filter(belongsToServer).length > 450, 'the schema was read');
    assert.deepEqual(unsorted(tables), [], 'say in core/backup-tables.js whether a server backup saves these: SETTINGS if they hold choices somebody made for a server, else NOT_SAVED');
});

test('a new table fails the test until somebody has decided', () => {
    const migration = (text) => tablesIn([['migrations/999_x.js', text]]);
    assert.deepEqual(unsorted(migration('await pool.query(`CREATE TABLE IF NOT EXISTS new_config (\n guild_id VARCHAR(20) NOT NULL,\n enabled TINYINT(1),\n PRIMARY KEY (guild_id)\n)`)')), ['new_config']);
    assert.deepEqual(unsorted(migration('`CREATE TABLE IF NOT EXISTS \\`new_panel_buttons\\` (\n \\`id\\` INT,\n \\`panel_id\\` INT\n)`')), ['new_panel_buttons'], 'rows of a panel, without a guild_id');
    assert.deepEqual(unsorted(migration('CREATE TABLE prices (\n id INT,\n amount INT\n)')), [], 'not a server\'s');
});

test('new migrations write their tables\' names out, or this test would not see them', () => {
    const built = sql.filter(([, text]) => /CREATE TABLE (?:IF NOT EXISTS )?\\?`?\$\{/.test(text)).map(([f]) => f);
    assert.deepEqual(built.filter(f => Number(f.match(/(\d+)_/)[1]) > NAMES_ARE_BUILT_UP_TO), []);
});

test('no table is in both lists or twice in one', () => {
    assert.deepEqual(left.filter((t, i) => left.indexOf(t) !== i), []);
    assert.deepEqual(left.filter(t => saved.has(t)), []);
});

test('the columns with a special rule exist, and a table comes after the one its rows point at', () => {
    const everything = sql.map(([, text]) => text).join('\n');
    const order = Object.keys(SETTINGS);
    for (const [table, s] of Object.entries(SETTINGS)) {
        for (const c of [s.live, s.never, s.now, s.off, s.notPast, s.by, s.entries, s.about, s.lists, s.holds].filter(Boolean).join(' ').trim().split(/\s+/).filter(Boolean)) {
            assert.match(everything, new RegExp(`\\b${c.split('.')[0]}\\b`), `${table}.${c}`);   // column.key: a value in JSON
        }
        if (s.of) assert.ok(order.indexOf(s.of.split('.')[0]) >= 0 && order.indexOf(s.of.split('.')[0]) < order.indexOf(table), `${table} comes after ${s.of}`);
    }
    assert.ok(order.indexOf('ticket_forms') < order.indexOf('form_panels'));
});
