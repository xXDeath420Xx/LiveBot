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
 * Verification that is switched on but whose message was never posted protects nobody: a new member has nothing to press. It counts
 * as off in the protections overview and the security score, and the pages say "Not posted yet" (the setup check is in
 * tests/settings-agreement.test.js).
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const row = { enabled: 1, mode: 'button', fail_action: 'none', gate_message_id: null };
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql) => {
    if (!/FROM verify_config/.test(sql)) return [[], []];
    const cols = sql.match(/SELECT ([\s\S]*?) FROM/)[1].split(',').map((c) => c.trim());
    return [[Object.fromEntries(cols.map((c) => [c, row[c]]))], []];
};
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { protectionsOverview } = await import('../core/protection-exempt.js');
const { protectionsGrid, securityScore } = await import('../core/security-overview-logic.js');
const { describeConfig } = await import('../core/verification.js');
const { normaliseConfig } = await import('../core/verification-logic.js');

test('on but not posted counts as off, with the reason; posted counts as on', async () => {
    const look = async () => {
        const { protections } = await protectionsOverview('100000000000000001');
        const grid = protectionsGrid(protections);
        const { on, detail } = grid.find((g) => g.key === 'verification');
        return { on, detail, score: securityScore(grid).percent };
    };
    row.gate_message_id = null;
    const before = await look();
    assert.deepEqual([before.on, before.detail], [false, 'not posted yet']);
    row.gate_message_id = '100000000000000500';
    const posted = await look();
    assert.deepEqual([posted.on, posted.detail], [true, 'button']);
    assert.ok(posted.score > before.score);
});

test('the status line says so, in the command and on the page', () => {
    const cfg = (over) => normaliseConfig({ guild_id: '100000000000000001', verified_role_id: '100000000000000300', ...row, ...over });
    assert.equal(describeConfig(cfg({ gate_message_id: null })), 'Not posted yet');
    assert.equal(describeConfig(cfg({ gate_message_id: '100000000000000500' })), 'I agree button');
    assert.equal(describeConfig(cfg({ enabled: 0, gate_message_id: null })), 'Off');
});

test('the Security page does not call it on', () => {
    const engine = createViewEngine({ viewsDir: path.join(root, 'dashboard/views'), cache: false });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'not-posted-'));
    const render = (verify_posted) => {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(root, 'dashboard/views/partials/manage/security'))}) %>`);
        const locals = stubs().security;
        return engine.renderFile(file, { ...locals, joinGateConfig: { ...locals.joinGateConfig, verify_posted } });
    };
    try {
        const no = render(false);
        assert.equal((no.match(/Not posted yet/g) || []).length, 2, 'at the top and on the section');
        assert.match(no, /never posted, so nothing happens when somebody joins/);
        assert.ok(!/Not posted yet/.test(render(true)));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
