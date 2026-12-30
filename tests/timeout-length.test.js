import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

/*
 * Discord allows a timeout of 28 days at most. /admin mod mute cuts a longer time to that and says why, and the mod log shows a
 * length as days and hours, not as "10080 minutes". Everything here is a stand-in: no database, no Discord.
 */
const LOG = '100000000000000400';
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
pool.execute = pool.query = async (sql) => (/FROM moderation_config/.test(sql) ? [[{ mod_log_channel_id: LOG }], []] : [[], []]);
pool.getConnection = async () => ({
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {},
    execute: async () => [{ affectedRows: 1, insertId: 9 }, []], query: async () => [[{ last: 12 }], []],
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { handleMute } = await import('../commands/admin/admin-mod-handler.js');

async function mute(duration) {
    const out = { timeout: null, reply: null, log: null };
    const target = {
        id: '100000000000000030', permissions: new PermissionsBitField([]), moderatable: true, roles: { highest: { position: 1 }, cache: new Map() },
        user: { id: '100000000000000030', tag: 'member', username: 'member', send: async () => {} }, timeout: async (ms) => { out.timeout = ms; },
    };
    const channel = { id: LOG, isTextBased: () => true, send: async (m) => { out.log = m.embeds[0].data; } };
    const guild = { id: '100000000000000001', name: 'Test', ownerId: '1', createdTimestamp: 0, memberCount: 5, client: {}, channels: { fetch: async () => channel, cache: new Map() }, members: { fetch: async () => target } };
    const user = { id: '100000000000000020', tag: 'mod', bot: false };
    await handleMute({
        guild, guildId: guild.id, user, client: {}, member: { id: user.id, permissions: new PermissionsBitField([P.Administrator]), roles: { highest: { position: 9 } } },
        memberPermissions: new PermissionsBitField([P.Administrator]), deferReply: async () => {}, editReply: async (r) => { out.reply = typeof r === 'string' ? r : r.embeds[0].data.description; },
        options: { getUser: () => target.user, getString: (n) => (n === 'duration' ? duration : 'because') },
    });
    return out;
}

test('more than 28 days becomes 28 days, and the answer says that is the most', async () => {
    for (const d of ['29d', '40d', '5w']) {
        const r = await mute(d);
        assert.equal(r.timeout, 28 * 86_400_000, d);
        assert.match(r.reply, /for 28 days, the longest Discord allows\./, d);
    }
    assert.match((await mute('28d')).reply, /for 28 days\. Reason/, 'asked for exactly that: nothing to explain');
});

test('the mod log shows days and hours', async () => {
    const week = await mute('7d');
    assert.equal(week.timeout, 7 * 86_400_000);
    assert.equal(week.log.fields.find((f) => f.name === 'Duration').value, '7 days');
    assert.equal((await mute('90m')).log.fields.find((f) => f.name === 'Duration').value, '1 hour 30 minutes');
});
