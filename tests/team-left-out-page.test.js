import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import express from 'express';
import pool from '../utils/db.js';
import { miniDb } from './fixtures/mini-sql.js';
import { excludeStreamer } from '../core/team-sync.js';
import streaming from '../dashboard/routes/api/features/streaming.js';

/* Leaving one person out of a Twitch team only worked with /admin teamsync exclude; the Stream teams page has the list now. */
const G = '100000000000000001', OTHER = '100000000000000002', USER = '300000000000000001';
axios.defaults.adapter = async () => { throw new Error('no network in tests'); };

let db;
test.beforeEach(() => {
    db = miniDb({
        twitch_teams: [{ id: 5, guild_id: G, team_name: 'maples' }],
        streamers: [{ streamer_id: 1, platform: 'twitch', platform_user_id: '111', username: 'Rowan', discord_user_id: USER }, { streamer_id: 2, platform: 'twitch', platform_user_id: '222', username: 'juniper', discord_user_id: null }],
        subscriptions: [
            { subscription_id: 10, guild_id: G, streamer_id: 1, team_subscription_id: 5, tracking_origin: 'member' },
            { subscription_id: 11, guild_id: G, streamer_id: 2, team_subscription_id: 5, tracking_origin: 'external' },
        ],
        blacklisted_users: [{ id: 1, guild_id: null, platform: 'twitch', platform_user_id: '9', username: 'everywhere', reason: 'spam' }, { id: 2, guild_id: OTHER, platform: 'twitch', platform_user_id: '8', username: 'theirs' }],
    }, { ids: { blacklisted_users: 'id' } });
    // who this server says a streamer is (core/streamer-links.js serverLink); this small database does not know names given with AS
    db.on(/ AS user_id, .+ AS source FROM subscriptions sub/, (_sql, [guild, id]) => db.tables.subscriptions.filter((s) => s.guild_id === guild && s.streamer_id === id)
        .map(() => ({ user_id: db.tables.streamers.find((x) => x.streamer_id === id).discord_user_id, source: null })));
    pool.execute = db.execute;
    pool.query = db.query;
    pool.getConnection = db.getConnection;
});

test('the page leaves somebody out, shows the list and lets them back in', async (t) => {
    const app = express();
    app.use(express.json());
    app.use('/g/:guildId', (req, _res, next) => { req.user = { id: USER }; next(); }, streaming);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => server.close());
    const call = async (method, path = '', body) => (await fetch(`http://127.0.0.1:${server.address().port}/g/${G}/teams/excluded${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json();
    const names = async () => (await call('GET')).excluded.map((x) => [x.login, x.everywhere]);

    assert.deepEqual(await names(), [['everywhere', true]], 'another server\'s list is not shown');
    assert.match((await call('POST', '', { streamer: 'not a name' })).error, /not a valid Twitch username/);

    const kept = await call('POST', '', { streamer: 'https://twitch.tv/Rowan', reason: ' asked for it ' });
    assert.match(kept.message, /^No team brings rowan here any more\. They stay on the Streamers list/);
    assert.equal(db.tables.subscriptions.find((s) => s.subscription_id === 10).team_subscription_id, null);
    assert.equal((await call('POST', '', { streamer: 'juniper' })).message, 'No team brings juniper here any more.');
    assert.deepEqual(db.tables.subscriptions.map((s) => s.subscription_id), [10], 'here only because of the team: gone');
    const saved = db.tables.blacklisted_users.find((x) => x.username === 'rowan');
    assert.deepEqual([saved.platform_user_id, saved.discord_user_id, saved.blacklisted_by, saved.reason], ['111', USER, USER, 'asked for it']);

    assert.equal((await call('DELETE', '/rowan')).success, true);
    assert.match((await call('DELETE', '/everywhere')).error, /bot owner/);
    assert.deepEqual(await names(), [['everywhere', true], ['juniper', false]]);
});

test('Twitch\'s answer wins over what we know, and without either the name has to do', async () => {
    const renamed = await excludeStreamer({ guildId: G, streamer: 'rowan', lookup: async () => ({ id: 999 }) });
    assert.deepEqual([renamed.ok, renamed.confirmed], [true, true]);
    assert.equal(db.tables.blacklisted_users.at(-1).platform_user_id, '999');
    const unknown = await excludeStreamer({ guildId: G, streamer: 'nobody_knows', lookup: async () => { throw new Error('down'); } });
    assert.deepEqual([unknown.ok, unknown.confirmed], [true, false]);
    assert.equal(db.tables.blacklisted_users.at(-1).platform_user_id, 'nobody_knows');
});
