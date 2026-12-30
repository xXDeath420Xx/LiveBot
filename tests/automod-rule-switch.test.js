import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from '../utils/db.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { stubs } from './fixtures/kit-rollout-a-stubs.js';

/*
 * AutoMod rules can be paused: each rule on the page has a switch, and the route behind it changes only that rule of this server
 * (never the Filtered words row, which also lives in Discord). The page says which of the two word lists to use when.
 */
const G = '100000000000000001';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rows = [{ id: 5, guild_id: G, filter_type: 'bannedWords', is_enabled: 1 }, { id: 6, guild_id: G, filter_type: 'word_filter', is_enabled: 1 }, { id: 7, guild_id: '100000000000000002', filter_type: 'allCaps', is_enabled: 1 }];
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql, [on, id, guildId]) => {
    const hit = rows.filter((r) => r.id === id && r.guild_id === guildId && !(sql.includes("<> 'word_filter'") && r.filter_type === 'word_filter'));
    for (const r of hit) r.is_enabled = on;
    return [{ affectedRows: hit.length }, []];
};
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { registerAutomodRuleSwitch } = await import('../dashboard/routes/automod-rule-switch.js');
let handler;
const dropped = [];
registerAutomodRuleSwitch({ post: (_p, ...fns) => { handler = fns.at(-1); } }, { checkAuth: () => {}, checkGuildAdmin: () => {}, dropAutomodCache: async (g) => dropped.push(g) });
async function flip(ruleId, enabled) {
    const out = { status: 200 };
    await handler({ params: { guildId: G }, body: { ruleId, enabled }, xhr: true }, { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } });
    return out;
}

test('a rule is switched off and on, and the bot is told to read the rules again', async () => {
    assert.equal((await flip('5', '0')).body.message, 'The rule is off. It keeps its settings.');
    assert.equal(rows[0].is_enabled, 0);
    assert.equal((await flip('5', '1')).body.success, true);
    assert.equal(rows[0].is_enabled, 1);
    assert.deepEqual(dropped, [G, G]);
});

test('not the Filtered words row, not another server\'s rule, not one that is gone', async () => {
    for (const id of ['6', '7', '99', 'x']) assert.equal((await flip(id, '0')).status, 400, id);
    assert.deepEqual(rows.map((r) => r.is_enabled), [1, 1, 1]);
});

test('the page: a switch per rule that shows its state, and when to use which word list', () => {
    const engine = createViewEngine({ viewsDir: path.join(root, 'dashboard/views'), cache: false });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-'));
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(root, 'dashboard/views/partials/manage/automod'))}) %>`);
        const html = engine.renderFile(file, {
            ...stubs().security, automodRules: [
                { id: 5, filter_type: 'bannedWords', config: { words: ['one'] }, action: 'delete', is_enabled: 1 },
                { id: 8, filter_type: 'allCaps', config: { limit: 70 }, action: 'warn', is_enabled: 0 },
                { id: 6, filter_type: 'word_filter', config: { words: ['two'] }, action: 'delete', is_enabled: 1 }],
        });
        const switches = [...html.matchAll(/<input[^>]*data-rule-switch="(\d+)"[^>]*>/g)].map((m) => [m[1], /checked/.test(m[0])]);
        assert.deepEqual(switches, [['5', true], ['8', false]]);
        assert.match(html, /Use this list when a moderator should decide/);
        assert.match(html, /For whole words only, or to let a moderator decide, use <a href="#am-wf-title">Filtered words<\/a>/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
