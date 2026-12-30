import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { up, down } from '../migrations/686_leftover_settings.js';
import { restoreSettings } from '../core/backup-settings.js';

// Nine settings that nothing read were removed from the database (audit of 29 December 2026, MOD-53).
const GONE = {
    guilds: ['panic_mode_active', 'heat_decay_minutes', 'heat_action_thresholds', 'threat_intelligence_sharing'],
    guild_settings: ['dm_disable_set_at', 'dm_disable_renewed_at'],
    global_ban_config: ['log_actions'],
    join_gate_config: ['verification_enabled', 'verification_channel_id'],
};

/** Tables as column lists; ALTER TABLE changes them like the database does, and complains like it. */
function database(tables) {
    const ran = [];
    const query = async (sql, params = []) => {
        if (/information_schema/.test(sql)) return [(tables[params[0]] ?? []).map((name) => ({ name, COLUMN_NAME: name, COLUMN_KEY: name === 'guild_id' ? 'PRI' : '' }))];
        ran.push(sql);
        const [, table, rest] = /^ALTER TABLE (\w+) (.+)$/.exec(sql);
        for (const part of rest.split(/, (?=ADD|DROP)/)) {
            const [, what, column] = /^(ADD|DROP) COLUMN (\w+)/.exec(part);
            const there = tables[table].includes(column);
            if (there === (what === 'ADD')) throw new Error(`${part}: ${there ? 'duplicate' : 'unknown'} column`);
            tables[table] = what === 'ADD' ? [...tables[table], column] : tables[table].filter((c) => c !== column);
        }
        return [{}];
    };
    return { query, execute: query, tables, ran };
}
const full = () => database(Object.fromEntries(Object.entries(GONE).map(([table, columns]) => [table, ['guild_id', 'enabled', ...columns]])));

test('the migration removes these nine and nothing else, also when it runs twice or half of it has run', async () => {
    const db = full();
    await up(db);
    assert.deepEqual(db.tables, { guilds: ['guild_id', 'enabled'], guild_settings: ['guild_id', 'enabled'], global_ban_config: ['guild_id', 'enabled'], join_gate_config: ['guild_id', 'enabled'] });
    const times = db.ran.length;
    await up(db);
    assert.equal(db.ran.length, times, 'the second time there is nothing to do');
    db.tables.guilds.push('heat_decay_minutes');
    await up(db);
    assert.deepEqual(db.tables.guilds, ['guild_id', 'enabled']);
    await down(db);
    assert.deepEqual(db.tables.guilds.slice(2), GONE.guilds, 'and back');
    await up(database({ guilds: ['guild_id'] }));   // a database without the other tables
});

test('nothing in the code names them any more', () => {
    const root = path.resolve(import.meta.dirname, '..');
    const names = Object.values(GONE).flat();
    const found = [];
    const look = (dir) => {
        for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
            const file = path.join(dir, e.name);
            if (e.isDirectory()) { if (e.name !== 'node_modules' && !e.name.startsWith('.')) look(file); continue; }
            if (!/\.(js|mjs|cjs|ejs)$/.test(e.name)) continue;
            const text = fs.readFileSync(path.join(root, file), 'utf8');
            for (const name of names) if (new RegExp(`\\b${name}\\b`).test(text)) found.push(`${file}: ${name}`);
        }
    };
    for (const dir of ['core', 'commands', 'dashboard', 'events', 'handlers', 'interactions', 'jobs', 'scripts', 'services', 'utils']) if (fs.existsSync(path.join(root, dir))) look(dir);
    assert.deepEqual(found, []);
});

test('a backup of a server from before still restores: the old columns are left out and named', async () => {
    const db = database({ join_gate_config: ['guild_id', 'prune_enabled'] });
    const saved = [];
    const conn = { beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, query: async (sql, values) => { if (/^\s*INSERT/.test(sql)) saved.push([sql, values]); return [[]]; } };
    const out = await restoreSettings({ ...db, getConnection: async () => conn }, '100000000000000001', 'join_gate_config',
        [{ guild_id: '100000000000000001', prune_enabled: 1, verification_enabled: 1, verification_channel_id: null }]);
    assert.deepEqual(out.ignored, ['verification_enabled', 'verification_channel_id']);
    assert.equal(saved.length, 1);
    assert.doesNotMatch(saved[0][0], /verification_/);
    assert.deepEqual([...saved[0][1]].sort(), [1, '100000000000000001'], 'the settings that are left are restored');
});
