/*
 * The hourly check of the Twitch teams asks about each team once (LIVE-20, 29 December 2026). Every one of our ~49 bots used to
 * go through every team, and only the bot of the team's own server could do anything with the answer.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
process.env.LOG_LEVEL ||= 'error';
const { default: pool } = await import('../utils/db.js');
const { default: logger } = await import('../utils/logger.js');
const { default: axios } = await import('axios');
const { checkTeams } = await import('../core/stream-checker.js');
logger.error = () => {}; logger.warn = () => {};

const G1 = '100000000000000001', G2 = '100000000000000002', G3 = '100000000000000003';
const TEAMS = [{ id: 1, guild_id: G1, team_name: 'one' }, { id: 2, guild_id: G2, team_name: 'two' }, { id: 3, guild_id: G2, team_name: 'three' }, { id: 4, guild_id: G3, team_name: 'four' }];
const bot = (name, ...guilds) => ({ name, guilds: { cache: new Map(guilds.map((g) => [g, { id: g }])) } });
const main = bot('main', G1), theirs = bot('theirs', G2), third = bot('third', G3);
global.botManager = {
    clients: new Map([['default', main], ['77', theirs], ['78', third]]),
    getClientForGuild: (g) => [main, theirs, third].find((c) => c.guilds.cache.has(g)) || main,
};
pool.execute = async (sql) => (/^SELECT id, guild_id, team_name FROM twitch_teams/.test(sql) ? [TEAMS] : [[]]);
pool.getConnection = async () => ({ execute: async (sql, p) => (/FROM twitch_teams WHERE id/.test(sql) ? [TEAMS.filter((t) => t.id === p[0])] : [[]]), query: async () => [[]], release() {} });

test('each team once, through the bot of its server; one that fails does not stop the others', async () => {
    const runs = [];
    const results = await checkTeams({ sync: async (id, client) => { runs.push([id, client.name]); if (id === 2) throw new Error('boom'); return { success: id !== 4, message: id === 4 ? 'no roster' : 'ok' }; } });
    assert.deepEqual(runs, [[1, 'main'], [2, 'theirs'], [3, 'theirs'], [4, 'third']]);
    assert.deepEqual(results.map((r) => [r.guildId, r.team, r.success, r.message]), [[G1, 'one', true, 'ok'], [G2, 'two', false, 'boom'], [G2, 'three', true, 'ok'], [G3, 'four', false, 'no roster']]);
});

test('Twitch gets one question per team, however many bots there are', async () => {
    process.env.TWITCH_CLIENT_ID ||= 'test'; process.env.TWITCH_CLIENT_SECRET ||= 'test';
    const asked = [];
    axios.post = async () => ({ data: { access_token: 'test', expires_in: 3600 } });
    axios.get = async (url) => { asked.push(new URL(url).searchParams.get('name')); return { data: { data: [] } }; };
    const { syncAllTeams } = await import('../jobs/team-sync-scheduler.js');
    const r = await syncAllTeams();
    assert.deepEqual(asked, ['one', 'two', 'three', 'four']);
    assert.match(r.message, /^Synced 0 of 4 teams in /);
});
