// The Action log shows what somebody wrote only to people who can read the channel in Discord.
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

const G = '100000000000000001', STAFF = '200000000000000001', LOBBY = '200000000000000002', ANA = '400000000000000001', BEN = '400000000000000002';
const row = (id, channel_id, content) => ({
    id, guild_id: G, event_type: 'AUTOMOD_ACTION', user_id: BEN, target_id: BEN, moderator_id: null, for_user_id: null, channel_id, action: 'Message blocked', reason: null,
    old_value: null, new_value: null, metadata: JSON.stringify({ matchedKeyword: 'pizza', content }), timestamp: new Date('2026-12-28T12:00:00Z'),
});
const real = [pool.execute, pool.query];
pool.execute = pool.query = async (sql) => {
    if (/COUNT\(\*\) as total FROM audit_logs/.test(sql)) return [[{ total: 2 }]];
    if (/SELECT \* FROM audit_logs/.test(sql)) return [[row(1, STAFF, 'we let Cy go on Friday, pizza'), row(2, LOBBY, 'who wants pizza')]];
    if (/SELECT DISTINCT event_type/.test(sql)) return [[{ event_type: 'AUTOMOD_ACTION' }]];
    return [[]];
};
const { default: router } = await import('../dashboard/routes/features/statistics.js');

// Ana may manage the server and open its dashboard. In Discord she sees the lobby and not the staff channel.
const user = (id, username) => ({ id, username, tag: username, bot: false, displayAvatarURL: () => 'https://cdn.example/a.png' });
const member = (id, name) => ({ id, user: user(id, name), displayName: name, permissions: new PermissionsBitField(P.ManageGuild), roles: { highest: { position: 1 }, cache: new Collection() } });
const members = new Collection([[ANA, member(ANA, 'ana')], [BEN, member(BEN, 'ben')]]);
const channel = (id, name, open) => ({ id, name, type: 0, isTextBased: () => true, permissionsFor: () => new PermissionsBitField(open ? [P.ViewChannel, P.ReadMessageHistory] : []) });
const channels = new Collection([[STAFF, channel(STAFF, 'staff', false)], [LOBBY, channel(LOBBY, 'lobby', true)]]);
const client = { users: { cache: new Collection(), fetch: async (id) => members.get(id).user }, guilds: { cache: new Collection() } };
const guild = { id: G, name: 'Maple', ownerId: '1', client, channels: { cache: channels, fetch: async (id) => channels.get(id) }, roles: { cache: new Collection() },
    members: { cache: members, fetch: async (o) => (Array.isArray(o?.user) ? members.filter((m) => o.user.includes(m.id)) : members.get(o?.user ?? o)) } };
client.guilds.cache.set(G, guild);
global.botManager = { getClientForGuild: () => client };
const server = express().use((req, res, next) => { req.user = { id: ANA }; req.guildObject = guild; next(); }, router).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(async () => { server.close(); delete global.botManager; [pool.execute, pool.query] = real; await pool.end().catch(() => {}); });

test('the Action log shows the text of a stopped message only to somebody who can open its channel in Discord', async () => {
    const body = await (await fetch(`http://127.0.0.1:${server.address().port}/manage/${G}/audit-logs`)).text();
    assert.match(body, /who wants pizza/, 'the one of the lobby');
    assert.doesNotMatch(body, /Cy go on Friday/, 'neither in words nor in the raw row');
    const staffRow = JSON.stringify(JSON.parse(body).logs.find((log) => log.id === 1));
    assert.doesNotMatch(staffRow, /pizza/, 'the word that was matched goes with it');
    assert.match(staffRow, /What it said is not shown/);
});
