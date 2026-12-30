import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import axios from 'axios';
import pool from '../utils/db.js';
import encryption from '../utils/encryption.js';
import { miniDb } from './fixtures/mini-sql.js';
import { getValidToken, saveRoleSync, syncsRoles } from '../jobs/twitch-role-sync-scheduler.js';
import { up } from '../migrations/639_twitch_sync_roles_switch.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';

/* "Sync roles" and "the Twitch channel is connected" were one switch: roles off also stopped analytics, bans and /stream. */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001';

test('switching the roles off leaves the connection alone', async () => {
    const db = miniDb({ twitch_role_sync_config: [{ guild_id: G, enabled: 1, sync_roles: 1, vip_role_id: null, mod_role_id: '5', remove_vip_on_leave: 0 }] });
    const [row] = db.tables.twitch_role_sync_config;
    await saveRoleSync(db, G, { vipRoleId: '7', modRoleId: '', removeVipOnLeave: 'on', syncRoles: undefined });
    assert.deepEqual(row, { guild_id: G, enabled: 1, sync_roles: 0, vip_role_id: '7', mod_role_id: null, remove_vip_on_leave: 1 });
    assert.equal(syncsRoles(row), false);
    assert.equal(syncsRoles({ enabled: 1, sync_roles: 1 }), true);
    assert.equal(syncsRoles({ enabled: 0, sync_roles: 1 }), false, 'no connection, no roles');
    assert.equal(syncsRoles({ enabled: 1 }), true, 'before the migration');
});

test('before the migration the one switch still saves', async () => {
    const wrote = [];
    const db = { execute: async (sql, params) => { if (/sync_roles/.test(sql)) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' }); wrote.push([sql, params]); return [{}]; } };
    await saveRoleSync(db, G, { syncRoles: '1' });
    assert.match(wrote[0][0], /enabled = \?/);
    assert.deepEqual(wrote[0][1], [null, null, 0, 1, G]);
});

test('the migration copies the switch once and starts nothing', async () => {
    const ran = [];
    const db = (cols) => ({ query: async (sql) => { ran.push(sql); return [/^SHOW/.test(sql) ? cols : {}]; } });
    await up(db([]));
    assert.match(ran.at(-1), /SET sync_roles = 0 WHERE enabled = 0$/);
    assert.ok(!ran.some((s) => /SET enabled/.test(s)));
    ran.length = 0;
    await up(db([{ Field: 'sync_roles' }]));
    assert.equal(ran.length, 1, 'a second run does not switch anything off again');
});

test('only a refusal by Twitch ends the connection, not a timeout', async () => {
    const real = { execute: pool.execute, post: axios.post };
    const wrote = [];
    const enc = (s) => JSON.stringify(encryption.encrypt(s));
    const config = { guild_id: G, broadcaster_twitch_username: 'x', broadcaster_token: enc('a'), broadcaster_refresh_token: enc('b'), token_expires_at: new Date(0) };
    pool.execute = async (sql) => { wrote.push(sql); return [[]]; };
    try {
        axios.post = async () => { throw Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }); };
        assert.equal(await getValidToken(config), null);
        axios.post = async () => { throw Object.assign(new Error('bad gateway'), { response: { status: 502 } }); };
        assert.equal(await getValidToken(config), null);
        assert.deepEqual(wrote, []);
        axios.post = async () => { throw Object.assign(new Error('Invalid refresh token'), { response: { status: 400 } }); };
        assert.equal(await getValidToken(config), null);
        assert.match(wrote[0], /SET enabled = 0/);
    } finally { Object.assign(pool, { execute: real.execute }); axios.post = real.post; }
});

test('the page shows the switch as its own, and says when the connection is paused', () => {
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trs-')), 'p.ejs');
    fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/streaming'))}) %>`);
    const render = (config) => engine.renderFile(file, { guild: { id: G, name: 'x', memberCount: 1 }, roles: [], channels: [], voiceChannels: [], consolidatedStreamers: [], teamSubscriptions: [], twitchScheduleSyncs: [], scheduleTemplates: [],
        autoTrackConfigs: [], streamEndedSubs: [], settings: {}, twitchRoleSyncConfig: { broadcaster_twitch_username: 'x', broadcaster_token_status: 'active', ...config }, twitchRoleSyncMembers: [], twitchAnalyticsData: null });
    const off = render({ enabled: 1, sync_roles: 0 });
    assert.match(off, /name="sync_roles" value="1" >/);
    assert.doesNotMatch(off, /The connection is paused/);
    const paused = render({ enabled: 0, sync_roles: 0 });
    assert.match(paused, /The connection is paused/);
    assert.match(render({ enabled: 1, sync_roles: 1 }), /name="sync_roles" value="1" checked>/);
});
