import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { restreamDelete, restreamExport } from '../core/stream-bot/restream-privacy.js';
import { memberFiles, removeFiles } from '../core/privacy-files.js';
import { createStreamBotPrivacy } from '../core/stream-bot/privacy.js';
import { up, RETENTION_ROWS } from '../migrations/640_app_install_notices_retention.js';
import { CATEGORIES } from '../dashboard/content/legal/data-inventory.js';

/*
 * What /privacy delete used to leave behind: the member's own stream key with the stream keys of other platforms they typed in
 * (H-824), and the files of rows it did delete (pictures of proxy members, Creator Showcase uploads). And Discord's install
 * notices, which were kept for ever (migration 640). A fake database: nothing real is read or deleted.
 */
const USER = '100000000000000011', OTHER = '100000000000000012';

/** Three tables with just enough SQL for these queries: "owned by this member" is a sub-select on stream_keys. */
function restreamDb() {
    const t = {
        stream_keys: [{ id: 1, owner_type: 'discord', owner_id: USER, label: null, enabled: 1 }, { id: 2, owner_type: 'discord', owner_id: OTHER }, { id: 3, owner_type: 'guest', owner_id: USER }],
        stream_destinations: [{ id: 1, stream_key_id: 1, account_id: null, platform: 'custom', name: 'Typed in' }, { id: 2, stream_key_id: 1, account_id: 7, platform: 'twitch', name: 'From a sign-in' }, { id: 3, stream_key_id: 2, account_id: null, name: 'Somebody else' }],
        stream_sessions: [{ id: 1, stream_key_id: 1, status: 'ended' }, { id: 2, stream_key_id: 2, status: 'ended' }],
    };
    const sql = [];
    return {
        t, sql,
        async query(text, params) {
            sql.push(text);
            const table = text.match(/FROM `(\w+)`/)[1];
            const mine = t.stream_keys.filter((k) => k.owner_type === 'discord' && k.owner_id === params[0]).map((k) => k.id);
            const hit = (r) => (table === 'stream_keys' ? mine.includes(r.id) : mine.includes(r.stream_key_id)) && (!/account_id IS NULL/.test(text) || r.account_id === null);
            if (/^DELETE/.test(text)) { const before = t[table].length; t[table] = t[table].filter((r) => !hit(r)); return [{ affectedRows: before - t[table].length }]; }
            return [t[table].filter(hit)];
        },
    };
}

test('the member\'s stream key goes, with the destinations they typed in and the log of their streams; nobody else\'s does', async () => {
    const db = restreamDb();
    assert.deepEqual(await restreamDelete(db, USER), { stream_destinations: 2, stream_sessions: 1, stream_keys: 1 });
    assert.deepEqual([db.t.stream_keys.map((r) => r.id), db.t.stream_destinations.map((r) => r.id), db.t.stream_sessions.map((r) => r.id)], [[2, 3], [3], [2]]);
    assert.deepEqual(await restreamDelete(db, USER), {}, 'nothing the second time');
    assert.deepEqual(await restreamDelete(db, null), {});
});

test('the export names the destinations and never a key or an address', async () => {
    const db = restreamDb();
    const out = await restreamExport(db, USER);
    assert.deepEqual(Object.keys(out).sort(), ['destinations', 'stream_key', 'streams']);
    assert.deepEqual(out.destinations.map((d) => d.name), ['Typed in'], 'those from a sign-in are exported with it');
    for (const q of db.sql) assert.ok(!/SELECT[^]*?(dest_stream_key|rtmp_url|config_json|\bstream_key\b|stream_key_hash)[^]*?FROM/.test(q), q);
    const missing = { query: async () => { throw Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' }); } };
    assert.deepEqual([await restreamExport(missing, USER), await restreamDelete(missing, USER)], [{}, {}]);
});

test('the stream bot\'s part of /privacy delete uses it', async () => {
    const db = restreamDb();
    const query = db.query;
    db.query = async (text, params) => (/`stream_(keys|destinations|sessions)`/.test(text) ? query(text, params) : /^\s*(DELETE|UPDATE)/i.test(text) ? [{ affectedRows: 0 }] : [[]]);
    db.execute = db.query;
    const store = {
        prefix: 'stream_bot_', getProfileByOwner: async () => null, deleteOwner: async () => ({}), deleteViewer: async () => ({}),
        named: { identify: async () => [], exportFor: async () => ({ tables: {} }), deleteFor: async () => ({}), redactFor: async () => ({}) },
    };
    const deleted = await createStreamBotPrivacy({ store, db }).deleteFor(USER).then((r) => r.deleted, (e) => assert.fail(e.stack));
    assert.equal(deleted.stream_keys, 1);
    assert.deepEqual(db.t.stream_keys.map((r) => r.id), [2, 3]);
});

test('files: read before the rows go, removed after, and nothing outside their own folders', async () => {
    const seen = [];
    const db = { query: async (sql, [id]) => { seen.push(id); return [/proxy_members/.test(sql) ? [{ v: 'proxy_1_2_1700000000000.png' }, { v: null }] : [{ v: '00112233445566aa' }]]; } };
    assert.deepEqual(await memberFiles(db, USER), { pictures: ['proxy_1_2_1700000000000.png'], showcase: ['00112233445566aa'] });
    assert.deepEqual(seen, [USER, USER]);
    assert.deepEqual(await memberFiles({ query: async () => { throw new Error('down'); } }, USER), { pictures: [], showcase: [] }, 'a delete goes on');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showcase-'));
    for (const d of ['00112233445566aa', 'ffffffffffffffff']) { fs.mkdirSync(path.join(dir, d)); fs.writeFileSync(path.join(dir, d, 'a.ts'), 'x'); }
    const asked = [];
    const n = await removeFiles({ pictures: ['proxy_1_2_1700000000000.png'], showcase: ['00112233445566aa', '..', '../x', ''] }, { showcaseDir: dir, removePicture: async (f) => { asked.push(f); return true; } });
    assert.equal(n, 2);
    assert.deepEqual(asked, ['proxy_1_2_1700000000000.png']);
    assert.deepEqual(fs.readdirSync(dir), ['ffffffffffffffff']);
    assert.equal(await removeFiles({ showcase: ['00112233445566aa'] }, { showcaseDir: dir }), 0, 'gone already');
    fs.rmSync(dir, { recursive: true });
});

test('/privacy delete reads the files first and removes them after the rows', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '../core/privacy-manager.js'), 'utf8');
    const body = src.slice(src.indexOf('export async function deleteUserData('));
    const at = (s) => { const i = body.indexOf(s); assert.ok(i > 0, s); return i; };
    assert.ok(at('await memberFiles(pool, userId)') < at('for (const step of DELETE_PLAN)') && at('for (const step of retry)') < at('await removeFiles({'));
});

test('install notices: 90 days, as the page says, and running it twice changes nothing', async () => {
    const policy = new Map();
    const db = { query: async (sql, [table, column, days]) => { assert.match(sql, /^INSERT IGNORE INTO data_retention_policy/); if (!policy.has(table)) policy.set(table, { column, days }); } };
    await up(db); policy.get('discord_webhook_events').days = 30; await up(db);
    assert.deepEqual(policy.get('discord_webhook_events'), { column: 'received_at', days: 30 }, 'a value somebody chose stays');
    const row = CATEGORIES.flatMap((c) => c.rows).find((r) => r.retention.table === 'discord_webhook_events');
    assert.equal(row.retention.days, RETENTION_ROWS[0][2]);
});
