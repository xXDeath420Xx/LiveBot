import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    pageFromReferer, routeLabel, fieldNames, genericSummary, looksFailed, diffFields, settingsSummary, showValue,
    sameValue, changeLogMiddleware, manageReferrerPolicy, recordChange, listChanges, _setDb,
} from '../core/dashboard-changes.js';

const G = '123456789012345678';

test('pageFromReferer: only this server\'s manage page', () => {
    assert.equal(pageFromReferer(`https://x.com/manage/${G}?page=voice-stay`, G), 'voice-stay');
    assert.equal(pageFromReferer(`https://x.com/manage/${G}`, G), 'overview');
    assert.equal(pageFromReferer('https://x.com/manage/999999999999999999?page=music', G), null);
    assert.equal(pageFromReferer(`https://x.com/manage/${G}?page=<script>`, G), 'overview');
    assert.equal(pageFromReferer(null, G), null);
});

test('routeLabel hides ids', () => {
    assert.equal(routeLabel(`/api/guilds/${G}/welcome/settings`, G), 'welcome/settings');
    assert.equal(routeLabel(`/api/guilds/${G}/reaction-roles/panels/223456789012345678`, G), 'reaction-roles/panels/:id');
    assert.equal(routeLabel(`/manage/${G}/automod`, G), 'form automod');
});

test('fieldNames and genericSummary keep names only', () => {
    assert.deepEqual(fieldNames({ enabled: true, channel_id: '1', _csrf: 'x' }), ['enabled', 'channel_id']);
    assert.deepEqual(fieldNames(null), []);
    assert.deepEqual(fieldNames([1, 2]), []);
    const say = (m, p, f) => genericSummary(m, p.replace('G', G), G, f);
    assert.equal(say('POST', '/manage/G/music/config', ['enabled', 'djRoleId']), 'Changed music settings: enabled, dj role');
    assert.equal(say('PUT', '/api/guilds/G/welcome/settings', ['channel_id']), 'Changed welcome settings: channel');
    assert.equal(say('POST', '/manage/G/add-streamer', ['platform']), 'Added streamer: platform');
    assert.equal(say('POST', '/manage/G/update-leveling', []), 'Changed leveling');
    assert.equal(say('POST', '/manage/G/delete-poll', []), 'Removed poll');
    assert.equal(say('DELETE', '/api/guilds/G/reaction-roles/panels/223456789012345678', []), 'Removed reaction roles panels');
    assert.equal(say('POST', '/manage/G/mass-ban', ['user_ids', 'reason']), 'Ran mass ban: user, reason');
    assert.equal(say('POST', '/manage/G', []), 'Changed settings');
    assert.match(say('POST', '/manage/G/x', Array.from({ length: 15 }, (_, i) => `f${i}`)), / and 3 more$/);
});

test('looksFailed', () => {
    assert.ok(looksFailed(400, null, null));
    assert.ok(looksFailed(200, { success: false }, null));
    assert.ok(looksFailed(200, { error: 'nope' }, null));
    assert.ok(!looksFailed(200, { success: true, error: null }, null));
    assert.ok(looksFailed(302, null, `/manage/${G}?page=x&error=Bad`));
    assert.ok(!looksFailed(302, null, `/manage/${G}?page=x&success=Saved`));
    assert.ok(!looksFailed(200, { success: true }, null));
});

test('diffFields keeps only real changes', () => {
    assert.ok(sameValue(1, true) && sameValue(null, '') && sameValue('5', 5) && !sameValue(0, 1));
    const d = diffFields(['enabled', 'channel_id', 'same'], { enabled: 0, channel_id: null, same: 'x' }, { enabled: 1, channel_id: '9', same: 'x' });
    assert.deepEqual(d, { before: { enabled: 0, channel_id: null }, after: { enabled: 1, channel_id: '9' } });
});

test('settingsSummary reads like the page', () => {
    const spec = { label: 'Voice reader', fields: [
        { key: 'enabled', label: 'Read chat aloud', type: 'toggle' },
        { key: 'channel_id', label: 'Channel', type: 'channel' },
        { key: 'roles', label: 'Roles', type: 'roles' },
        { key: 'msg', label: 'Message', type: 'text' },
    ] };
    const guild = { channels: { cache: new Map([['9', { name: 'lounge' }]]) }, roles: { cache: new Map([['7', { name: 'Mods' }]]) } };
    const s = settingsSummary(spec, { before: { enabled: 0, channel_id: null, roles: null, msg: 'hi' }, after: { enabled: 1, channel_id: '9', roles: '["7"]', msg: 'x'.repeat(80) } }, guild);
    assert.match(s, /^Voice reader: Read chat aloud: off → on; Channel: empty → #lounge; Roles: empty → @Mods; Message: "hi" → "x+\.\.\."$/);
    assert.equal(settingsSummary(spec, { before: {}, after: {} }), null);
    assert.equal(showValue({ type: 'channels' }, '1,2'), '#1, #2');
});

function fakeDb() {
    const rows = [];
    return {
        rows,
        async execute(sql, args) {
            if (sql.startsWith('INSERT')) { rows.push(args); return [{ insertId: rows.length }]; }
            return [[]];
        },
        async query() { return [[]]; },
    };
}

test('middleware records successful saves only, once', async () => {
    const db = fakeDb(); _setDb(db);
    const mw = changeLogMiddleware();
    async function run({ method = 'POST', path, status = 200, json = { success: true }, logged = false, user = { id: '5', username: 'mod' }, location = null }) {
        const handlers = {};
        const req = { method, path, user, body: { enabled: true }, get: (h) => (h === 'Referer' ? `https://x.com/manage/${G}?page=welcome` : null) };
        const res = { statusCode: status, locals: { changeLogged: logged }, json(b) { return b; }, on: (e, f) => { handlers[e] = f; }, get: (h) => (h === 'Location' ? location : null) };
        let nexted = false;
        mw(req, res, () => { nexted = true; });
        assert.ok(nexted);
        if (handlers.finish) { res.json(json); handlers.finish(); }
        await new Promise(r => setTimeout(r, 5));
    }
    await run({ path: `/api/guilds/${G}/welcome/settings` });
    assert.equal(db.rows.length, 1);
    assert.equal(db.rows[0][0], G);
    assert.equal(db.rows[0][3], 'welcome');
    assert.equal(db.rows[0][6], 'Changed welcome settings: enabled');
    await run({ path: `/api/guilds/${G}/welcome/settings`, status: 400 });
    await run({ path: `/api/guilds/${G}/welcome/settings`, json: { success: false } });
    await run({ path: `/api/guilds/${G}/welcome/settings`, logged: true });
    await run({ path: `/api/guilds/${G}/welcome/preview` });
    for (const p of ['test-dm', 'takeover/scan', 'checkurl', 'backups/export']) await run({ path: `/api/guilds/${G}/${p}` });
    await run({ path: `/api/guilds/${G}/changes/3/revert` });
    await run({ method: 'GET', path: `/api/guilds/${G}/welcome/settings` });
    await run({ path: '/api/me/prefs' });
    await run({ path: `/api/guilds/${G}/x`, user: null });
    await run({ path: `/manage/${G}/automod`, status: 302, location: `/manage/${G}?page=automod&error=No` });
    assert.equal(db.rows.length, 1);
    await run({ path: `/manage/${G}/automod`, status: 302, location: `/manage/${G}?page=automod&success=Saved` });
    assert.equal(db.rows.length, 2);
});

test('recordChange never throws', async () => {
    _setDb({ execute: async () => { throw new Error('db down'); } });
    assert.equal(await recordChange({ guildId: G, method: 'PUT', route: 'x', summary: 'y' }), null);
    _setDb({ query: async (sql, args) => { assert.match(sql, /LIMIT 100$/); assert.deepEqual(args, [G, 'music']); return [[{ id: 1, revertable: 1, reverted_at: null }]]; } });
    const rows = await listChanges(G, { page: 'music', limit: 500 });
    assert.equal(rows[0].revertable, true);
});

test('manage pages send their own address back to this site, and nothing to other sites', async () => {
    const headers = {};
    let nexted = false;
    manageReferrerPolicy({}, { setHeader: (k, v) => { headers[k] = v; } }, () => { nexted = true; });
    assert.ok(nexted);
    assert.equal(headers['Referrer-Policy'], 'same-origin');
    // Mounted after helmet: before it, helmet's no-referrer would win and every "page" would be lost.
    const src = (await import('node:fs')).readFileSync(new URL('../dashboard/server.js', import.meta.url), 'utf8');
    const helmetAt = src.indexOf('app.use(helmet(');
    const oursAt = src.indexOf("app.use('/manage', manageReferrerPolicy)");
    assert.ok(helmetAt > 0 && oursAt > helmetAt);
});

test('the history table is covered by /privacy delete: the row stays, the name and id go', async () => {
    const { ANONYMISE_PLAN, unclassifiedColumns } = await import('../core/privacy-tables.js');
    const step = ANONYMISE_PLAN.find((p) => p.table === 'dashboard_changes');
    assert.deepEqual([step?.column, step?.set], ['user_id', ['user_id', 'user_name']]);
    const sql = (await import('node:fs')).readFileSync(new URL('../migrations/566_dashboard_changes.js', import.meta.url), 'utf8');
    const columns = [...sql.matchAll(/^ {12}([a-z_]+) (?:BIGINT|VARCHAR|TEXT|LONGTEXT|TINYINT|TIMESTAMP)/gm)].map((m) => m[1]);
    assert.ok(columns.includes('user_id') && columns.includes('reverted_by') && columns.length >= 12, columns.join());
    assert.deepEqual(unclassifiedColumns({ dashboard_changes: columns }), []);
    for (const c of step.set) assert.match(sql, new RegExp(`^ {12}${c} VARCHAR\\(\\d+\\) NULL`, 'm'), `${c} is nullable`);
});
