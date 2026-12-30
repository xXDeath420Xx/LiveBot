/*
 * /spotify follows the rules of /music (Music is on, the DJ role), and does not claim to pause what does not play.
 * Fakes only. In a server with its own bot: tests/spotify-own-bot.test.js.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);   // the module wants one to load; nothing is encrypted here
const pool = (await import('../utils/db.js')).default;
const { invalidateMusicConfigCache } = await import('../utils/music_helpers.js');
const { default: spotify } = await import('../commands/music/spotify.js');
const GUILD = '200000000000000001', DJ = '400000000000000001';

let config;
pool.execute = async (q) => [/FROM music_config/.test(q) ? [{ guild_id: GUILD, ...config }] : /SELECT 1 FROM spotify_links/.test(q) ? [{ 1: 1 }] : []];   // everybody here has linked an account

async function run(sub, roles = [], guild = { id: GUILD, channels: { cache: new Map() }, members: { me: { voice: {} } }, voiceStates: { cache: new Map([[1, { channelId: 'v' }], [2, { channelId: 'v' }]]) } }) {
    const replies = [];
    await spotify.execute({
        guildId: GUILD, guild, channelId: 'c', user: { id: '100000000000000001' },
        member: { id: '100000000000000001', roles: { cache: new Map(roles.map((r) => [r, {}])) }, permissions: { has: () => false }, voice: { channel: { id: 'v' } } },
        options: { getSubcommand: () => sub, getString: () => 'not a link' },
        reply: async (m) => { replies.push(m); }, deferReply: async () => {}, editReply: async (m) => { replies.push(m); },
    });
    return replies[0].content;
}

test('Music off, or a DJ role the person does not have: play, pause, resume and stop are refused', async () => {
    for (const [c, why] of [[{ enabled: 0 }, /disabled on this server/], [{ enabled: 1, dj_role_id: DJ }, new RegExp(`<@&${DJ}>`)]]) {
        config = c; invalidateMusicConfigCache(GUILD);
        for (const sub of ['play', 'pause', 'resume', 'stop']) assert.match(await run(sub), why, sub);
    }
    assert.match(await run('play', [DJ]), /doesn't look like a Spotify link/, 'a DJ gets on with it');
    assert.match(await run('nowplaying'), /Nothing playing/, 'looking is for everybody');
});

test('in a direct message there is no server to play in', async () => {
    for (const sub of ['play', 'stop']) assert.equal(await run(sub, [], null), 'Use this in a server, from a voice channel.');
});

test('nothing plays with /spotify: pause and stop say so and name the command that would work', async () => {
    config = { enabled: 1 }; invalidateMusicConfigCache(GUILD);
    assert.equal(await run('pause'), 'Nothing is playing with /spotify here. For music from `/music play`, use `/music pause`.');
    assert.match(await run('stop'), /use `\/music stop`/);
});
