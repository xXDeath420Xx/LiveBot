/*
 * Change history end to end, through the real settings API and the real history API with an in-memory database:
 * save → one history row with the old and new values → Revert → the settings are what they were. Every feature in
 * core/feature-config-spec.js is saved and reverted, so a new field type that does not survive the round trip fails here.
 * No MariaDB, no Discord.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { _setDb as setConfigDb, readConfig } from '../core/feature-config.js';
import { _setDb as setHistoryDb, changeLogMiddleware, noUndoReason, sameValue } from '../core/dashboard-changes.js';
import featureConfigRoutes from '../dashboard/routes/api/features/feature-config.js';
import changesRoutes from '../dashboard/routes/api/features/changes.js';
import pool from '../utils/db.js';

// Switching a feature on looks at the roles it gives (core/given-roles.js): this server has none on offer.
pool.execute = async (sql) => { assert.match(sql, /^SELECT .+ FROM (loyalty_rewards|community_goals) WHERE guild_id = \?/); return [[]]; };

const G = '123456789012345678';
// Their after-save step talks to Discord or another table; the save, record and revert code is the same for all.
const AFTER_SAVE = new Set(['cannabis', 'grow', 'translation', 'staff-contact', 'orientation', 'weekly-recap']);

/** The three tables' worth of SQL these modules send. Decimals come back as text, as mysql2 returns them. */
function memoryDb() {
    const tables = new Map(); const managed = new Map(); const history = [];
    const asDb = (v) => (typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(4) : v);
    const db = {
        tables, managed, history, failReads: false,
        async execute(sql, p = []) {
            const s = sql.replace(/\s+/g, ' ').trim();
            let m;
            if ((m = /^SELECT \* FROM `(\w+)` WHERE `\w+` = \?/.exec(s))) {
                if (db.failReads) throw new Error('read failed');
                const row = tables.get(m[1])?.get(p[0]);
                return [row ? [{ ...row }] : []];
            }
            if (s.startsWith('SELECT config FROM guild_feature_config')) {
                if (db.failReads) throw new Error('read failed');
                const c = managed.get(p.join(':'));
                return [c ? [{ config: c }] : []];
            }
            if (s.startsWith('INSERT INTO guild_feature_config')) { managed.set(`${p[0]}:${p[1]}`, p[2]); return [{ affectedRows: 1 }]; }
            if (s.startsWith('INSERT INTO dashboard_changes')) {
                const cols = /\(([^)]+)\) VALUES/.exec(s)[1].split(',').map((c) => c.trim());
                const row = { id: history.length + 1, reverted_at: null, reverted_by: null, created_at: new Date() };
                cols.forEach((c, i) => { row[c] = p[i]; });
                history.push(row);
                return [{ insertId: row.id }];
            }
            if (s.startsWith('SELECT * FROM dashboard_changes')) return [history.filter((r) => r.guild_id === p[0] && r.id === p[1])];
            if (s.startsWith('UPDATE dashboard_changes SET reverted_at')) {
                const r = history.find((x) => x.guild_id === p[1] && x.id === p[2] && !x.reverted_at);
                if (r) { r.reverted_at = new Date(); r.reverted_by = p[0]; }
                return [{ affectedRows: r ? 1 : 0 }];
            }
            if ((m = /^INSERT INTO `(\w+)` \(`\w+`, (.+?)\) VALUES/.exec(s))) {
                const cols = m[2].split(',').map((c) => c.trim().replace(/`/g, ''));
                const t = tables.get(m[1]) || tables.set(m[1], new Map()).get(m[1]);
                const row = t.get(p[0]) || {};
                cols.forEach((c, i) => { row[c] = asDb(p[i + 1]); });
                t.set(p[0], row);
                return [{ affectedRows: 1 }];
            }
            throw new Error(`unexpected SQL: ${s.slice(0, 120)}`);
        },
        async query(sql, p) {
            assert.match(sql, /FROM dashboard_changes WHERE guild_id = \?/);
            const page = /page = \?/.test(sql) ? p[1] : null;
            return [history.filter((r) => r.guild_id === p[0] && (!page || r.page === page)).sort((a, b) => b.id - a.id).slice(0, 100)];
        },
    };
    return db;
}

let db; let server; let base;
test.before(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = { id: '5', username: 'mod', global_name: 'Mod' }; next(); });
    app.use(changeLogMiddleware());
    app.use('/api/guilds/:guildId/feature-config', featureConfigRoutes);
    app.use('/api/guilds/:guildId/changes', changesRoutes);
    app.post('/manage/:guildId/music/config', (req, res) => res.redirect(`/manage/${req.params.guildId}?page=music&success=config`));
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = server.address().port;
});
test.after(() => server?.close());
test.beforeEach(() => { db = memoryDb(); setConfigDb(db); setHistoryDb(db); });

function call(method, path, body, page = 'music') {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? '' : JSON.stringify(body);
        const req = http.request({ host: '127.0.0.1', port: base, method, path, headers: {
            'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...(page ? { Referer: `https://example.test/manage/${G}?page=${page}` } : {}),
        } }, (res) => {
            let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => { let j = null; try { j = JSON.parse(t); } catch { /* redirect */ } resolve({ status: res.statusCode, json: j }); });
        });
        req.on('error', reject); req.end(data);
    });
}
const settle = () => new Promise((r) => { setTimeout(r, 15); });

/** A valid value for a field that differs from what is saved now, as the page would send it. */
function newValueFor(f, current) {
    switch (f.type) {
        case 'toggle': return !(current === 1 || current === true || current === '1' || current === 'true');
        case 'number': {
            const now = Math.round(Number(current ?? 0) * (f.scale || 1));
            for (const n of [f.min ?? 1, (f.min ?? 1) + 1, f.max ?? 7]) if (n !== now) return n;
            return undefined;
        }
        case 'select': return f.options?.find((o) => String(o.value) !== String(current ?? ''))?.value;
        case 'color': return '#123456';
        case 'role': if (f.gives) return undefined;   // asks the server who may give it: tests/given-roles.test.js
        // falls through
        case 'channel': return '323456789012345678';
        case 'channels': case 'roles': return ['323456789012345678', '423456789012345678'];
        case 'days': return ['monday', 'friday'];
        case 'time': return '07:45';
        case 'timezone': return 'Europe/Madrid';
        case 'checks': return f.options?.length ? [f.options[0].value] : undefined;
        case 'text': case 'multiline': case 'message': return f.each === 'time' ? '07:45, 20:30' : f.list ? 'rock, pop' : 'changed';
        case 'numbers': return '{"banned_word":7}';
        case 'steps': return '[{"type":"mute","threshold":9,"duration":3}]';
        default: return undefined;   // custom / weekly have their own editors; voice needs an installed model
    }
}

test('every feature: save, one history row, revert, and the settings are back', async () => {
    let tested = 0; const types = new Set();
    for (const [feature, spec] of Object.entries(FEATURE_SPECS)) {
        if (AFTER_SAVE.has(feature) || spec.fields.some((f) => f.posts)) continue;   // posts: asks Discord who may write there (tests/com-rest.test.js)
        const { value: start } = await readConfig(feature, G, { fresh: true });
        const body = {};
        for (const f of spec.fields) {
            const v = newValueFor(f, start[f.key]);
            if (v !== undefined) { body[f.key] = v; types.add(f.type); }
        }
        if (!Object.keys(body).length) continue;
        const rowsBefore = db.history.length;
        const saved = await call('PUT', `/api/guilds/${G}/feature-config/${feature}`, body, 'music');
        await settle();
        assert.equal(saved.status, 200, `${feature}: ${JSON.stringify(saved.json)}`);
        assert.equal(db.history.length, rowsBefore + 1, `${feature}: one row, not a second generic one`);
        const row = db.history.at(-1);
        assert.deepEqual([row.page, row.user_id, row.user_name, row.revertable], ['music', '5', 'Mod', 1], feature);
        const detail = JSON.parse(row.detail);
        for (const k of Object.keys(body)) assert.ok(k in detail.after, `${feature}.${k} was changed but not recorded`);
        assert.ok(!/undefined|\[object|NaN/.test(row.summary), `${feature}: ${row.summary}`);

        const undone = await call('POST', `/api/guilds/${G}/changes/${row.id}/revert`, {}, 'music');
        await settle();
        assert.equal(undone.status, 200, `${feature}: ${JSON.stringify(undone.json)}`);
        const { value: end } = await readConfig(feature, G, { fresh: true });
        for (const f of spec.fields) assert.ok(sameValue(end[f.key], start[f.key], f), `${feature}.${f.key}: ${start[f.key]} came back as ${end[f.key]}`);
        assert.equal(db.history.length, rowsBefore + 2, `${feature}: the revert is one row`);
        assert.deepEqual([db.history.at(-1).method, db.history.at(-1).revert_of, !!row.reverted_at], ['REVERT', row.id, true]);
        assert.equal((await call('POST', `/api/guilds/${G}/changes/${row.id}/revert`, {})).status, 409, `${feature}: not twice`);
        tested++;
    }
    assert.ok(tested >= 40, `features tested: ${tested}`);
    for (const t of ['toggle', 'number', 'select', 'channel', 'channels', 'role', 'roles', 'text']) assert.ok(types.has(t), t);
});

// A plain on/off feature to exercise the rules with.
// A page with a switch that starts off, and without a required field (that one is read once more before the save).
const SIMPLE = Object.entries(FEATURE_SPECS).find(([k, sp]) => !AFTER_SAVE.has(k) && !sp.fields.some((f) => f.required) && sp.fields.some((f) => f.type === 'toggle') && !Number(sp.fields.find((f) => f.type === 'toggle').default ?? 0));
const [feature, spec] = SIMPLE;
const toggle = spec.fields.find((f) => f.type === 'toggle').key;
const put = (v, page) => call('PUT', `/api/guilds/${G}/feature-config/${feature}`, { [toggle]: v }, page);

test('an older change is not reverted over a newer one', async () => {
    const { value } = await readConfig(feature, G, { fresh: true });
    const was = value[toggle] === 1 || value[toggle] === true;
    await put(!was); await put(was); await settle();
    assert.equal(db.history.length, 2);
    const old = await call('POST', `/api/guilds/${G}/changes/1/revert`, {});
    assert.equal(old.status, 409);
    assert.match(old.json.error, /^Changed again since: /);
    assert.equal(db.history.length, 2, 'nothing was written');
});

test('saving the same values again records nothing', async () => {
    const { value } = await readConfig(feature, G, { fresh: true });
    const was = value[toggle] === 1 || value[toggle] === true;
    await put(!was); await put(!was); await settle();
    assert.equal(db.history.length, 1);
});

test('when the old values cannot be read, the save is recorded but cannot be reverted to defaults', async () => {
    db.failReads = true;
    const real = db.execute;
    // The read before the save fails; everything after it works.
    db.execute = async (sql, p) => { try { return await real(sql, p); } finally { if (/^\s*SELECT/.test(sql)) db.failReads = false; } };
    const r = await put(true); await settle();
    assert.equal(r.status, 200);
    assert.equal(db.history.length, 1);
    assert.equal(db.history[0].revertable, 0);
    assert.equal(db.history[0].detail, null);
    assert.equal((await call('POST', `/api/guilds/${G}/changes/1/revert`, {})).status, 400);
});

test('the list is per page, newest first; a bad id is not found; another server sees nothing', async () => {
    await put(true, 'music'); await put(false, 'welcome'); await settle();
    const music = await call('GET', `/api/guilds/${G}/changes?page=music`);
    assert.deepEqual(music.json.changes.map((c) => c.page), ['music']);
    const all = await call('GET', `/api/guilds/${G}/changes`);
    assert.deepEqual(all.json.changes.map((c) => c.id), [2, 1]);
    assert.equal((await call('POST', `/api/guilds/${G}/changes/abc/revert`, {})).status, 404);
    assert.equal((await call('POST', '/api/guilds/999999999999999999/changes/1/revert', {})).status, 404);
});

test('a stripped Referer still files the change under the feature; other forms are recorded by name only', async () => {
    await put(true, null); await settle();
    assert.equal(db.history[0].page, feature);
    await call('POST', `/manage/${G}/music/config`, { enabled: 'on', djRoleId: '323456789012345678' }); await settle();
    const row = db.history.at(-1);
    assert.equal(row.summary, 'Changed music settings: enabled, dj role');
    assert.deepEqual([row.revertable, row.detail, row.page], [0, null, 'music']);
    assert.ok(!JSON.stringify(row).includes('323456789012345678'), 'no values');
});

test('every entry either has Revert or says that it cannot be undone, and why', async () => {
    await put(true, 'music');
    await call('POST', `/manage/${G}/music/config`, { enabled: 'on' });
    await settle();
    const { json } = await call('GET', `/api/guilds/${G}/changes?page=music`);
    const [form, settings] = json.changes;
    assert.deepEqual([settings.revertable, settings.no_undo], [true, null]);
    assert.deepEqual([form.revertable, form.no_undo], [false, 'Cannot be undone here: the old values were not kept. Change it back on its page.']);

    assert.equal(noUndoReason({ summary: 'Added streamer' }), 'Cannot be undone here. Remove it on its page if you do not want it.');
    assert.equal(noUndoReason({ summary: 'Removed streamer' }), 'Cannot be undone here: what was removed was not kept.');
    assert.equal(noUndoReason({ summary: 'Ran mass ban' }), 'Cannot be undone here.');
    assert.equal(noUndoReason({ summary: 'Music updated (the values could not be read, so this cannot be reverted)' }), null, 'said once is enough');
    assert.equal(noUndoReason({ revertable: 1, reverted_at: new Date(), summary: 'Music: off to on' }), null);
});
