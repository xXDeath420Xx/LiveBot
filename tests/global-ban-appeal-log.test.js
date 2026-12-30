import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { up, down } from '../migrations/570_global_ban_appeal_action.js';

/*
 * Every action core/global-ban-manager.js writes to global_ban_action_log is one the table allows (migration 570). The database
 * runs in strict mode, so any other word refuses the whole row: "accepted for this server" was never logged.
 */
function table(values) {
    const t = { values: [...values], altered: 0, deleted: 0 };
    t.query = async (sql, p = []) => {
        if (/information_schema/.test(sql)) return [t.values ? [{ t: `enum(${t.values.map((v) => `'${v}'`).join(',')})` }] : [], []];
        if (/^ALTER TABLE/.test(sql)) { t.altered++; t.values = [...sql.match(/ENUM\((.*)\)/)[1].matchAll(/'([^']*)'/g)].map((m) => m[1]); return [{}, []]; }
        if (/^DELETE/.test(sql)) { t.deleted++; assert.deepEqual(p, ['appeal_server_allow']); return [{}, []]; }
        throw new Error(sql);
    };
    return t;
}
const LIVE = ['ban', 'kick', 'alert', 'appeal_submitted', 'appeal_approved', 'appeal_denied', 'report_created', 'report_approved', 'report_denied',
    'entry_created', 'entry_expired', 'entry_removed', 'entry_updated'];

test('the migration adds the word once and keeps every other one', async () => {
    const t = table(LIVE);
    await up(t);
    assert.deepEqual(t.values, [...LIVE, 'appeal_server_allow']);
    await up(t);
    assert.equal(t.altered, 1, 'running it again changes nothing');
    await down(t);
    assert.deepEqual(t.values, LIVE);
    const none = table([]);
    none.values = null;
    await up(none);
    assert.equal(none.altered, 0, 'no table: nothing to do');
});

test('the code writes no other word', async () => {
    const t = table(LIVE);
    await up(t);
    const written = new Set();
    for (const f of ['core/global-ban-manager.js', 'dashboard/routes/super-admin.js']) {
        const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
        for (const m of src.matchAll(/logAction\(((?:[^()]|\([^()]*\))*)\)/g)) for (const w of m[1].matchAll(/'([a-z]+(?:_[a-z]+)*)'/g)) written.add(w[1]);
    }
    assert.ok(written.has('appeal_server_allow') && written.has('entry_created'), [...written].join());
    assert.deepEqual([...written].filter((w) => w !== 'system' && !t.values.includes(w)), [], "'system' is the server of an action nobody's server took");
});
