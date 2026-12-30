/*
 * A server with its own bot runs in a separate process, where Spotify itself cannot play (core/spotify-connect-manager.js).
 * /spotify says so and names what works instead of answering that no account is linked. Fakes only.
 */
process.env.CF_PROCESS_ROLE = 'worker';   // read when the module loads
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);   // the module wants one to load; nothing is encrypted here
const pool = (await import('../utils/db.js')).default;
const { default: spotify, linkText, linkedText } = await import('../commands/music/spotify.js');
pool.execute = async (q) => [/FROM music_config/.test(q) ? [{ guild_id: 'g', enabled: 1 }] : []];

async function run(sub) {
    const replies = [];
    const text = (m) => (typeof m === 'string' ? m : m.content);
    await spotify.execute({
        guildId: 'g', guild: { id: 'g', channels: { cache: new Map() }, members: {} }, channelId: 'c', user: { id: '100000000000000001' },
        member: { id: '100000000000000001', roles: { cache: new Map() }, permissions: { has: () => false }, voice: { channel: { id: 'v' } } },
        options: { getSubcommand: () => sub, getString: () => 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC' },
        reply: async (m) => { replies.push(text(m)); }, deferReply: async () => {}, editReply: async (m) => { replies.push(text(m)); },
    });
    return replies.at(-1);
}

test('/spotify play: what does not work here, and what does', async () => {
    assert.equal(await run('play'), 'This server has its own bot, and Spotify can\'t play directly there. `/music play` with the same Spotify link works: it plays the songs from YouTube.');
    assert.match(await run('stop'), /`\/music play` with the same Spotify link works/);
});

test('linking an account: says that it is not used in this server, and where it is', () => {
    for (const text of [linkText('https://accounts.example/authorize'), linkedText('robin')]) {
        assert.match(text, /own bot/);
        assert.match(text, /`\/music play` with the same Spotify link works/);
        assert.match(text, /account is used in servers without their own bot/);
    }
    assert.doesNotMatch(linkedText('robin'), /Your Spotify now plays/);
    assert.doesNotMatch(linkText('https://accounts.example/authorize', true) + linkedText('robin', true), /own bot/, 'elsewhere the answers are as before');
});
