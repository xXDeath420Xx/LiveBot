import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import pool from '../utils/db.js';
import { miniDb } from './fixtures/mini-sql.js';
import settings from '../dashboard/routes/api/features/feature-config.js';

/* Creator Showcase channels could only be added with a command; the page had just the on/off switch and a list to look at. */
const G = '100000000000000001', OTHER = '100000000000000002';
const MUSIC = '200000000000000001', VOICE = '200000000000000002', THEIRS = '200000000000000003', USER = '300000000000000001';
const CHANNELS = { [MUSIC]: { type: 0, guild_id: G }, [VOICE]: { type: 2, guild_id: G }, [THEIRS]: { type: 0, guild_id: OTHER } };

test('channels are added and switched off on the page', async (t) => {
    process.env.DISCORD_CLIENT_ID = '900000000000000001';
    process.env.DISCORD_TOKEN = 'x';
    const db = miniDb({ showcase_channels: [{ channel_id: THEIRS, guild_id: OTHER, enabled: 1 }], guild_bot_mapping: [], custom_bots: [], guild_feature_config: [] }, { keys: { showcase_channels: ['channel_id'] } });
    pool.execute = db.execute;
    pool.query = db.query;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
        if (!String(url).startsWith('https://discord.com/')) return realFetch(url, opts);
        const c = CHANNELS[String(url).split('/').pop()];
        return new Response(JSON.stringify(c || {}), { status: c ? 200 : 404 });
    };
    const app = express();
    app.use(express.json());
    app.use('/g/:guildId', (req, _res, next) => { req.user = { id: USER }; next(); }, settings);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => { server.close(); globalThis.fetch = realFetch; });
    const call = async (method, url, body) => (await fetch(`http://127.0.0.1:${server.address().port}/g/${G}/showcase${url}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json();

    assert.match((await call('POST', '/rows', { id: VOICE })).error, /text or announcement channel/);
    assert.match((await call('POST', '/rows', { id: THEIRS })).error, /cannot see that channel/, 'a channel of another server');
    assert.equal((await call('POST', '/rows', { id: MUSIC })).success, true);
    assert.deepEqual({ ...db.tables.showcase_channels[1] }, { channel_id: MUSIC, guild_id: G, enabled: 1, added_by: USER });
    const page = await call('GET', '');
    assert.equal(page.spec.listAddLabel, 'Add a channel');
    assert.deepEqual(page.rows.map((r) => r.channel_id), [MUSIC]);

    assert.equal((await call('PUT', `/rows/${MUSIC}`, { enabled: false })).success, true);
    assert.equal(db.tables.showcase_channels[1].enabled, 0);
    assert.match((await call('PUT', `/rows/${THEIRS}`, { enabled: false })).error, /not on the list/);
    assert.equal(db.tables.showcase_channels[0].enabled, 1, 'the other server keeps its channel');
});
