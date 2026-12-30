import './fixtures/test-log-dir.js';
import 'data:text/javascript,process.env.BOT_OWNER_ID="300000000000000009"';   // read once by utils/constants.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { miniDb } from './fixtures/mini-sql.js';
import { handleAll, handleAutocomplete, handleStatus, handleTeam } from '../commands/admin/admin-teamsync-handler.js';

/*
 * /admin teamsync worked on every server's teams for everybody: any administrator could start the check for the whole bot
 * and read other servers' team names while typing. Those are for the bot owner now.
 */
const G = '100000000000000001', OTHER = '100000000000000002', ADMIN = '300000000000000001', OWNER = '300000000000000009';
const db = miniDb({
    twitch_teams: [{ id: 1, guild_id: G, team_name: 'maples' }, { id: 2, guild_id: G, team_name: 'pines' }, { id: 3, guild_id: OTHER, team_name: 'mapleguild' }],
    subscriptions: [{ subscription_id: 1, guild_id: G, streamer_id: 1, team_subscription_id: 1 }, { subscription_id: 2, guild_id: OTHER, streamer_id: 2, team_subscription_id: 3 }],
    streamers: [], blacklisted_users: [],
});
const like = (rows, [typed, guildId]) => rows.filter((t) => t.team_name.includes(typed.replace(/%/g, '')) && (!guildId || t.guild_id === guildId)).sort((a, b) => a.team_name.localeCompare(b.team_name));
db.on(/FROM twitch_teams WHERE LOWER\(team_name\) LIKE/, (_sql, params) => like(db.tables.twitch_teams, params));
db.on(/COUNT\(DISTINCT streamer_id\)/, (_sql, params) => [{ count: db.tables.subscriptions.filter((s) => !params.length || s.guild_id === params[0]).length }]);
const checked = [];
db.on(/SELECT \* FROM twitch_teams WHERE id = /, (_sql, [id]) => { checked.push(id); return []; });   // the check itself is not under test
pool.execute = db.execute; pool.query = db.query; pool.getConnection = db.getConnection;

function interaction(userId, team = '') {
    const out = { said: null, choices: null };
    return Object.assign(out, {
        user: { id: userId }, guildId: G, client: {},
        options: { getFocused: () => ({ name: 'team_name', value: team }), getString: () => team },
        respond: async (c) => { out.choices = c.map((x) => x.name); }, deferReply: async (o) => { out.ephemeral = o?.ephemeral; },
        editReply: async (m) => { out.said = JSON.stringify(m.embeds?.[0]?.toJSON?.() ?? m); }, reply: async (m) => { out.said = JSON.stringify(m.embeds?.[0]?.toJSON?.() ?? m); },
    });
}
test.beforeEach(() => { checked.length = 0; });

test('typing shows the teams of this server only; the bot owner sees every server\'s', async () => {
    const admin = interaction(ADMIN, 'maple'), owner = interaction(OWNER, 'maple');
    await handleAutocomplete(admin);
    await handleAutocomplete(owner);
    assert.deepEqual(admin.choices, ['maples']);
    assert.deepEqual(owner.choices, ['mapleguild', 'maples']);
});

test('"all" checks this server\'s teams, and "team" refuses one of another server, also by its number', async () => {
    const all = interaction(ADMIN);
    await handleAll(all);
    assert.deepEqual(checked, [1, 2]);
    assert.equal(all.ephemeral, true);
    assert.match(all.said, /2 teams checked/);
    for (const other of ['3', 'mapleguild']) {
        checked.length = 0;
        const i = interaction(ADMIN, other);
        await handleTeam(i);
        assert.deepEqual(checked, [], other);
        assert.match(i.said, /does not follow a team called.*maples.*pines/);
        assert.doesNotMatch(i.said.replace(/called .*?\. /, ''), /mapleguild/);
    }
    const own = interaction(ADMIN, 'Pines');
    await handleTeam(own);
    assert.deepEqual(checked, [2]);
});

test('"all" by the bot owner checks every server, and names the teams that failed', async () => {
    const i = interaction(OWNER);
    await handleAll(i);
    assert.deepEqual([...checked].sort(), [1, 2, 3]);
    assert.match(i.said, /Teams of every server checked.*Synced 0 of 3 teams.*mapleguild: Team not found\./);
});

test('the status names this server\'s teams, and the real time of the next check', async () => {
    const i = interaction(ADMIN);
    await handleStatus(i);
    assert.match(i.said, /maples, pines/);
    assert.doesNotMatch(i.said, /mapleguild|Active Bots/);
    const at = Number(/<t:(\d+):R>/.exec(i.said)[1]) * 1000;
    assert.ok(at > Date.now() && at <= Date.now() + 3_600_000);
    const owner = interaction(OWNER);
    await handleStatus(owner);
    assert.match(owner.said, /3 in 2 servers/);
});

test('a server without a team is told where to add one', async () => {
    const i = Object.assign(interaction(ADMIN), { guildId: '100000000000000005' });
    await handleAll(i);
    assert.match(i.said, /does not follow a Twitch team/);
    assert.deepEqual(checked, []);
});
