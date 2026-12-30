/* The server list says which servers have something switched on that cannot work (core/perm-drift.js finds it, countDrift reads it). */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'test';
const db = (await import('../utils/db.js')).default;
const { countDrift } = await import('../core/security-guard-settings.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

const views = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dashboard/views');
const engine = createViewEngine({ viewsDir: views, cache: false });
const page = (guilds) => engine.renderFile(path.join(views, 'servers-tailwind.ejs'), { guilds, manageableGuilds: guilds, user: { id: '1', username: 'x' }, clientId: '1' });
const guild = (n, extra = {}) => ({ id: String(100000000000000000n + BigInt(n)), name: `Server ${n}`, securityFeatures: [], hasAnySecurity: false, ...extra });

test('countDrift: one question for all servers, only those with problems', async () => {
    const asked = [];
    db.query = async (sql, params) => { asked.push([sql, params]); return [[{ guild_id: '1', n: 2 }, { guild_id: '2', n: 0 }, { guild_id: '3', n: null }]]; };
    assert.deepEqual([...await countDrift(['1', '2', '3'])], [['1', 2]]);
    assert.deepEqual(asked[0][1], ['security_drift', ['1', '2', '3']]);
    assert.equal((await countDrift([])).size, 0); assert.equal(asked.length, 1, 'no servers, no question');
});

test('the list names the servers that need attention, and says nothing when none do', () => {
    const quiet = page([guild(1), guild(2, { toFix: 0 })]);
    assert.doesNotMatch(quiet, /do not work as intended|to fix</);
    const one = page([guild(1, { toFix: 2 }), guild(2)]);
    assert.match(one, /One server has features toggled on that currently do not work as intended:\s*<a href="\/manage\/100000000000000001">Server 1<\/a>\./);
    assert.equal((one.match(/>2 to fix</g) || []).length, 1);
    const many = page([...Array.from({ length: 11 }, (_, i) => guild(i, { toFix: 1 })), guild(50, { name: '<b>x</b>', toFix: 0 })]);
    assert.match(many, /11 servers have/); assert.match(many, /and 3 more\./); assert.doesNotMatch(many, /<b>x<\/b>/);
});
