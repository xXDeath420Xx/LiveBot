import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';
import { fakePost } from './fixtures/fake-post.js';

/*
 * One check decides what is an invite and whose it is, for the invite filter and for AutoMod's "Invite links" rule. The
 * rule did not know discord.com/invite, the filter did not look inside forwarded messages, and both removed invites to
 * the very server they were posted in (audit of 29 December 2026, MOD-30).
 */
const G = '100000000000000801';
const OTHER = '100000000000000802';
const RULE = { id: 1, filter_type: 'discord_invites', is_enabled: 1, action: 'delete', config: '{}', ignored_channels: null, ignored_roles: null };
async function answer(q) {
    const flat = String(q).replace(/\s+/g, ' ').trim();
    if (/FROM automod_rules WHERE guild_id = \? AND is_enabled = 1/.test(flat)) return [[RULE]];
    if (/FROM invite_filter_config/.test(flat)) return [[{ enabled: 1, use_whitelist: 0, action: 'delete_warn', log_channel_id: null }]];
    if (/^SELECT/i.test(flat)) return [[]];
    return [{ affectedRows: 1, insertId: 1 }];
}
const real = { execute: pool.execute, query: pool.query };
pool.execute = answer;
pool.query = answer;
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { inviteLinks, hasForeignInvite } = await import('../core/invite-links.js');
const { processMessage } = await import('../core/automod.js');
const { seedGuild } = await import('../core/invite-cache.js');
const { default: inviteFilter } = await import('../events/inviteLinkFilter.js');

const asked = [];
const client = { fetchInvite: async (code) => {
    asked.push(code);
    if (code === 'unreachable') throw new Error('Unknown Invite');
    return { guild: { id: code.startsWith('own') ? G : OTHER, name: 'A server' } };
} };
const post = (content, options) => fakePost(G, { content, client, ...options });
const forwarded = (content) => Object.assign(post(''), { messageSnapshots: new Collection([['1', { content }]]) });

/** Both removers on the same kind of message: [the AutoMod rule, the invite filter]. */
async function removed(make) {
    const byRule = make();
    const byFilter = make();
    await processMessage(byRule);
    assert.equal(await inviteFilter.execute(byFilter), byFilter.deleted, 'the filter says whether it removed the message');
    return [byRule.deleted, byFilter.deleted];
}

test('every way to write an invite is one, and nothing else is', () => {
    for (const text of ['discord.gg/abc', 'https://discord.gg/abc-1', 'https://discord.com/invite/abc', 'http://discordapp.com/invite/abc', 'DISCORD.GG/ABC', 'discord.gg/invite/abc']) {
        assert.equal(inviteLinks(text).length, 1, text);
        assert.equal(inviteLinks(text)[0].real, true, text);
    }
    for (const text of ['discord.me/abc', 'https://invite.gg/abc', 'discord.li/abc']) assert.deepEqual(inviteLinks(text), [{ code: 'abc', real: false }], text);
    for (const text of ['', null, 'discord.gg/', 'https://discord.com/channels/1/2', 'I love discord. gg everyone', 'https://discord.com/developers']) assert.equal(inviteLinks(text).length, 0, String(text));
});

test('an invite to another server is removed by both, however it is written or forwarded', async () => {
    for (const text of ['join discord.gg/other1', 'join https://discord.com/invite/other2', 'https://discordapp.com/invite/other3', 'discord.me/somewhere']) {
        assert.deepEqual(await removed(() => post(text)), [true, true], text);
        assert.deepEqual(await removed(() => forwarded(text)), [true, true], `forwarded: ${text}`);
    }
});

test('an invite to this server itself stays', async () => {
    // Known from the server's own list, from its vanity link, or by asking Discord.
    const guild = post('').guild;
    guild.invites = { fetch: async () => new Collection([['listed1', { code: 'listed1', uses: 0 }]]) };
    await seedGuild(guild);
    asked.length = 0;
    assert.deepEqual(await removed(() => post('our invite: https://discord.gg/listed1')), [false, false]);
    assert.deepEqual(await removed(() => { const m = post('our invite: https://discord.gg/OurPlace'); m.guild.vanityURLCode = 'ourplace'; return m; }), [false, false]);
    assert.equal(asked.length, 0, 'nobody had to be asked');
    assert.deepEqual(await removed(() => post('our invite: https://discord.com/invite/own1')), [false, false]);
    assert.deepEqual(asked, ['own1'], 'asked once, then remembered');
    assert.deepEqual(await removed(() => post('ours https://discord.gg/own1 and theirs https://discord.gg/other1')), [true, true], 'one foreign invite is enough');
});

test('an invite nobody can place is treated as somebody else\'s, as before', async () => {
    assert.deepEqual(await removed(() => post('https://discord.gg/unreachable')), [true, true]);
    // A listing page that happens to carry an own code is not an invite of ours.
    assert.equal(await hasForeignInvite(post('').guild, 'https://discord.me/own1'), true);
});
