import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pool from '../utils/db.js';

/*
 * Release from quarantine (core/quarantine.js, used by the command and by the dashboard's Release button): the saved roles are the
 * only copy, so they are deleted only after Discord gave them back. The dashboard works on the server its own bot sees; the main bot
 * is not in a server with a custom bot.
 */
const G = '100000000000000001';
const M = '100000000000000030';
const Q = '100000000000000200';
const db = { saved: null, deleted: 0 };
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql) => {
    if (/FROM quarantine_config/.test(sql)) return [[{ is_enabled: 1, quarantine_role_id: Q }], []];
    if (/^SELECT previous_roles/.test(sql)) return [db.saved ? [{ previous_roles: JSON.stringify(db.saved) }] : [], []];
    if (/^DELETE FROM quarantined_users/.test(sql)) { db.deleted++; db.saved = null; return [{ affectedRows: 1 }, []]; }
    return [[], []];
};
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { registerQuarantineReleaseRoute } = await import('../dashboard/routes/quarantine-release.js');
let handler;
registerQuarantineReleaseRoute({ post: (_p, ...fns) => { handler = fns.at(-1); } }, { checkAuth: () => {}, checkGuildAdmin: () => {} });

const role = (id, over = {}) => [id, { id, name: id.slice(-2), managed: false, editable: true, ...over }];
async function release({ saved, fail = null, fetchError = null }) {
    db.saved = saved; db.deleted = 0;
    const has = new Set([Q]);
    const member = { id: M, roles: {
        cache: { has: (id) => has.has(id) },
        add: async (roles) => { if (fail === 'add') throw new Error('Missing Permissions'); for (const r of roles) has.add(r.id); },
        remove: async (id) => { if (fail === 'remove') throw new Error('Missing Permissions'); has.delete(id); },
    } };
    const guild = {
        id: G, roles: { cache: new Map([role('100000000000000101'), role('100000000000000102'), role('100000000000000103', { editable: false }), role(Q)]) },
        members: { fetch: async () => { if (fetchError) throw Object.assign(new Error('x'), fetchError); return member; } },
    };
    const out = {};
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    await handler({ params: { guildId: G }, guildObject: guild, user: { id: '1', username: 'mod' }, body: { userId: M }, xhr: true }, res);
    return { ...out, has: [...has] };
}

test('the roles come back, the quarantine role goes, and only then is the saved list deleted', async () => {
    const r = await release({ saved: ['100000000000000101', '100000000000000102', '100000000000000103', '100000000000000999'] });
    assert.deepEqual(r.has, ['100000000000000101', '100000000000000102']);
    assert.equal(db.deleted, 1);
    assert.equal(r.body.message, 'The member has been released from quarantine. 2 role(s) restored. 2 could not be restored (deleted, managed, or above my highest role).');
});

test('when Discord refuses, or the member cannot be read, the saved roles stay and the page says so', async () => {
    for (const how of [{ fail: 'add' }, { fail: 'remove' }, { fetchError: { code: 500 } }]) {
        const r = await release({ saved: ['100000000000000101'], ...how });
        assert.equal(r.status, 400, JSON.stringify(how));
        assert.match(r.body.error, /stays in quarantine and their saved roles are kept/);
        assert.equal(db.deleted, 0);
        assert.deepEqual(db.saved, ['100000000000000101']);
    }
});

test('somebody who left is only taken off the list', async () => {
    const r = await release({ saved: ['100000000000000101'], fetchError: { code: 10007 } });
    assert.equal(r.body.message, 'The member is no longer in the server, so they were only taken off the list.');
    assert.equal(db.deleted, 1);
});

test('the ticket panel is posted by the server\'s own bot too', () => {
    const server = fs.readFileSync(new URL('../dashboard/server.js', import.meta.url), 'utf8');
    const route = server.slice(server.indexOf("app.post('/manage/:guildId/create-ticket-panel'"));
    assert.match(route.slice(0, 1200), /req\.guildObject\.channels\.fetch\(config\.panel_channel_id\)/);
});
