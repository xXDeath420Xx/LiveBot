/*
 * Tables without a server id that belong to a row which has one (core/child-tables.js) are deleted with it: 30 days after the bot
 * left a server, by /privacy delete, and with a row that is past its retention window. They used to stay for ever, although the privacy page says that everything kept for a
 * server goes. No database: the schema is read from the baseline and the migrations, and fake pools stand in.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CHILD_TABLES, NOT_CHILDREN, childrenOf, unlistedChildren } from '../core/child-tables.js';
import { dataCountsFor, purgeDepartedGuildData, purgedOnDeparture, _setDbForTests } from '../core/departed-guild-data-purge.js';
import { DELETE_PLAN, SAFETY_TABLES, classifyTable } from '../core/privacy-tables.js';

const root = path.join(import.meta.dirname, '..');

/** Every CREATE TABLE of the baseline and the migrations (not of their down()): { columns: { table: [names] }, cascades: Set }. */
function schemaFromFiles() {
    const columns = {}, cascades = new Set();
    const files = ['tests/db/baseline-schema.sql', ...fs.readdirSync(path.join(root, 'migrations')).filter((f) => /^\d+.*\.(js|sql)$/.test(f)).map((f) => `migrations/${f}`)];
    for (const file of files) {
        const text = fs.readFileSync(path.join(root, file), 'utf8').split(/\bfunction down\b/)[0];
        for (const m of text.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+`?(\w+)`?\s*\(/g)) {
            let depth = 1, end = m.index + m[0].length;
            const start = end;
            const parts = [];
            for (let from = start; depth && end < text.length; end++) {
                if (text[end] === '(') depth++;
                else if (text[end] === ')') depth--;
                if ((text[end] === ',' && depth === 1) || !depth) { parts.push(text.slice(from, end).replace(/^(\s|--.*\n|\/\*[\s\S]*?\*\/)+/, '')); from = end + 1; }
            }
            if (parts.some((p) => /ON DELETE CASCADE/i.test(p))) cascades.add(m[1]);
            const names = parts.map((p) => p.match(/^`?(\w+)`?\s/)?.[1]).filter((n) => n && !/^(PRIMARY|UNIQUE|KEY|INDEX|CONSTRAINT|FOREIGN|FULLTEXT|CHECK)$/i.test(n));
            columns[m[1]] ||= names;
        }
    }
    return { columns, cascades };
}
const schema = schemaFromFiles();

test('every table that belongs to a row of a server is in the list, or goes with it by a foreign key', () => {
    assert.ok(Object.keys(schema.columns).length > 700, `${Object.keys(schema.columns).length} tables read`);
    assert.deepEqual(unlistedChildren(schema), [], 'add these to CHILD_TABLES in core/child-tables.js, give them a foreign key ON DELETE CASCADE, or say in NOT_CHILDREN why they are none');
    for (const t of ['suggestion_votes', 'competition_entries']) assert.ok(schema.cascades.has(t), `${t} goes with its parent by its foreign key`);
    for (const why of Object.values(NOT_CHILDREN)) assert.ok(why.length > 20);
});

test('a new table of that kind is found; one with its own server id or a cascading key is fine', () => {
    const columns = { raffles: ['id', 'guild_id', 'prize'], raffle_entries: ['raffle_id', 'user_id'], quiz_rounds: ['round_id', 'guild_id'], quiz_answers: ['id', 'round_id', 'user_id'], raffle_notes: ['id', 'user_id'], twitch_things: ['broadcaster_id', 'n'] };
    assert.deepEqual(unlistedChildren({ columns, cascades: new Set() }), ['quiz_answers', 'raffle_entries']);
    assert.deepEqual(unlistedChildren({ columns: { ...columns, raffle_entries: ['raffle_id', 'user_id', 'guild_id'] }, cascades: new Set(['quiz_answers']) }), []);
});

test('the list names real columns, and only tables whose parent goes when the bot has left', () => {
    let seen = 0;
    for (const [child, [key, parent, parentKey]] of Object.entries(CHILD_TABLES)) {
        assert.ok(purgedOnDeparture(parent), `${parent} goes, so ${child} must`);
        if (!schema.columns[child] || !schema.columns[parent]) continue;   // made by code that runs, not by a migration
        seen++;
        assert.ok(schema.columns[child].includes(key), `${child}.${key}`);
        assert.ok(!schema.columns[child].includes('guild_id'), `${child} has no server id`);
        assert.ok(schema.columns[parent].includes(parentKey) && schema.columns[parent].includes('guild_id'), `${parent}.${parentKey}`);
    }
    assert.ok(seen >= 10, `${seen} checked`);
    assert.deepEqual(childrenOf('activity_audits'), ['activity_audit_members']);
    assert.deepEqual(childrenOf('user_levels'), []);
});

/** Tables as arrays of rows; understands the statements of the departure pass. */
function serverDb(tables) {
    const order = [];
    const parentRows = (sql, params) => {
        const [, child, parent, parentKey, key, column] = sql.match(/FROM `(\w+)` c JOIN `(\w+)` p ON p\.`(\w+)` = c\.`(\w+)` WHERE p\.`(\w+)` = \?/);
        if (!tables[child]) throw Object.assign(new Error('no such table'), { code: 'ER_NO_SUCH_TABLE' });
        const keys = new Set(tables[parent].filter((r) => r[column] === params[0]).map((r) => r[parentKey]));
        return { child, hit: (r) => keys.has(r[key]) };
    };
    const query = async (sql, params = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (/^SELECT guild_id, guild_name/.test(s)) return [[{ guild_id: '900', guild_name: 'Gone', left_at: new Date(0), last_seen: new Date(0), data_purged_at: null }]];
        if (/information_schema/.test(s)) return [Object.keys(tables).filter((t) => tables[t].some((r) => 'guild_id' in r)).map((t) => ({ t }))];
        if (/ c JOIN /.test(s)) {
            const { child, hit } = parentRows(s, params);
            const n = tables[child].filter(hit).length;
            if (/^SELECT COUNT/.test(s)) return [[{ n }]];
            order.push(child);
            tables[child] = tables[child].filter((r) => !hit(r));
            return [{ affectedRows: n }];
        }
        const t = s.match(/FROM `(\w+)` WHERE guild_id = \?/)?.[1];
        if (t) {
            const n = tables[t].filter((r) => r.guild_id === params[0]).length;
            if (/^SELECT COUNT/.test(s)) return [[{ n }]];
            order.push(t);
            tables[t] = tables[t].filter((r) => r.guild_id !== params[0]);
            return [{ affectedRows: n }];
        }
        return /^UPDATE/.test(s) ? [{ affectedRows: 1 }] : [[]];
    };
    return { tables, order, query };
}

test('a server the bot left: the rows below its rows go too, before them, and other servers keep theirs', async () => {
    const db = serverDb({
        activity_audits: [{ audit_id: 1, guild_id: '900' }, { audit_id: 2, guild_id: '901' }],
        activity_audit_members: [{ audit_id: 1, user_id: 'a' }, { audit_id: 1, user_id: 'b' }, { audit_id: 2, user_id: 'a' }],
        polls: [{ id: 5, guild_id: '900' }],   // its votes table does not exist in this database
        steam_game_nights: [{ id: 7, guild_id: '900' }, { id: 8, guild_id: '901' }],
        steam_game_night_rsvps: [{ night_id: 7, discord_user_id: 'a' }, { night_id: 8, discord_user_id: 'a' }],
    });
    _setDbForTests(db);
    try {
        assert.deepEqual(await dataCountsFor('900'), { activity_audit_members: 2, steam_game_night_rsvps: 1, activity_audits: 1, polls: 1, steam_game_nights: 1 });
        const presence = { readyBotIds: new Set(['default']), presentGuildIds: new Set(), mainBotId: 'default' };
        const r = await purgeDepartedGuildData({ presence, presentNow: () => new Set(), now: Date.UTC(2026, 11, 30) });
        assert.deepEqual([r.purged, r.rows], [1, 6]);
    } finally { _setDbForTests(); }
    assert.deepEqual(db.tables.activity_audit_members, [{ audit_id: 2, user_id: 'a' }]);
    assert.deepEqual(db.tables.steam_game_night_rsvps, [{ night_id: 8, discord_user_id: 'a' }]);
    assert.ok(db.order.indexOf('activity_audit_members') < db.order.indexOf('activity_audits'));
});

test('the nightly retention: a ticket\'s rating goes with the ticket, just before it', async () => {
    const { default: pool } = await import('../utils/db.js');
    const { sweepTable } = await import('../jobs/retention-sweeper.js');
    const sent = [], real = { execute: pool.execute, query: pool.query };
    pool.execute = pool.query = async (sql, params = []) => { const s = sql.replace(/\s+/g, ' ').trim(); if (/^DELETE/.test(s)) sent.push([s, params]); return /^SELECT/.test(s) ? [[{ 1: 1 }]] : [{ affectedRows: 2 }]; };
    try {
        assert.deepEqual(await sweepTable('db', { table_name: 'tickets', timestamp_column: 'closed_at', retain_days: 365 }), { table: 'tickets', deleted: 2, cappedOut: false });
        await sweepTable('db', { table_name: 'activity_logs', timestamp_column: 'date', retain_days: 90 });
    } finally { Object.assign(pool, real); }
    assert.deepEqual(sent, [
        ['DELETE FROM `ticket_feedback` WHERE `ticket_id` IN (SELECT `id` FROM `tickets` WHERE `closed_at` < DATE_SUB(NOW(), INTERVAL ? DAY))', [365]],
        ['DELETE FROM `tickets` WHERE `closed_at` < DATE_SUB(NOW(), INTERVAL ? DAY) LIMIT ?', [365, 5000]],
        ['DELETE FROM `activity_logs` WHERE `date` < DATE_SUB(NOW(), INTERVAL ? DAY) LIMIT ?', [90, 5000]],
    ]);
});

test('/privacy delete: the five tables of people without a server id, and what belongs to a character', async () => {
    const plan = new Set(DELETE_PLAN.map((s) => `${s.table}.${s.column}`));
    for (const c of ['activity_audit_members.user_id', 'activity_audit_action_targets.user_id', 'suggestion_votes.user_id', 'competition_entries.user_id', 'steam_game_night_rsvps.discord_user_id']) assert.ok(plan.has(c), c);
    for (const t of ['activity_audit_members', 'activity_audit_action_targets']) { assert.ok(!SAFETY_TABLES.has(t), t); assert.equal(classifyTable(t), 'export', 'it is in the export as well'); }

    process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
    const { default: pool } = await import('../utils/db.js');
    const { deleteUserData } = await import('../core/privacy-manager.js');
    const USER = '100000000000000011', sent = [];
    const have = { dnd_characters: ['character_id', 'user_id'], dnd_inventory: ['inventory_id', 'character_id'], activity_audit_members: ['audit_id', 'user_id'] };
    const real = { execute: pool.execute, query: pool.query };
    pool.execute = pool.query = async (sql, params = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (/information_schema\.COLUMNS/.test(s)) return [Object.entries(have).flatMap(([t, cols]) => (params.includes(t) ? cols.map((c) => ({ t, c })) : []))];
        if (/^DELETE/.test(s) && Object.keys(have).some((t) => s.includes(`\`${t}\``))) { sent.push([s, params]); return [{ affectedRows: 1 }]; }
        return /^(DELETE|UPDATE|INSERT)/i.test(s) ? [{ affectedRows: 0 }] : [[]];
    };
    try {
        const r = await deleteUserData(USER);
        assert.deepEqual([r.deleted.dnd_inventory, r.deleted.dnd_characters, r.deleted.activity_audit_members], [1, 1, 1]);
    } finally { Object.assign(pool, real); await pool.end().catch(() => {}); }
    const at = (re) => sent.findIndex(([s]) => re.test(s));
    assert.ok(at(/^DELETE c FROM `dnd_inventory` c JOIN `dnd_characters` p ON p\.`character_id` = c\.`character_id` WHERE p\.`user_id` = \?$/) < at(/^DELETE FROM `dnd_characters` WHERE `user_id` = \?$/));
    assert.ok(sent.every(([, p]) => p.length === 1 && p[0] === USER));
    assert.ok(!sent.some(([s]) => s.includes('dnd_spell_slots')), 'a table this database does not have is not asked for');
});
