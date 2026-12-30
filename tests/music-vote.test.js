/*
 * A vote to skip (core/music-vote.js): one per server, the same one for /music voteskip, the buttons under its message and
 * the web player; and what the buttons outside of the commands do (core/music-controls.js). Fakes only.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const pool = (await import('../utils/db.js')).default;
const { invalidateMusicConfigCache } = await import('../utils/music_helpers.js');
const { voteToSkip, currentVote, VOTE_MS } = await import('../core/music-vote.js');
const { musicRefusal, skipNow, stopMusic } = await import('../core/music-controls.js');
const { holdVoice, releaseVoice, setLeavePolicyDeps } = await import('../core/music-leave-policy.js');
const { handleVoteSkip } = await import('../handlers/music/controls.js');
const GUILD = '200000000000000001', DJ = '400000000000000001', ROOM = '300000000000000001', ELSEWHERE = '300000000000000002';
const person = (n) => `10000000000000000${n}`;

let config;
pool.execute = async (q) => [/FROM music_config/.test(q) ? [{ guild_id: GUILD, enabled: 1, vote_skip_enabled: 1, dj_role_id: DJ, ...config }] : []];
setLeavePolicyDeps({ is247: async () => false, transcribing: () => false, reading: () => false });
test.beforeEach(() => { config = {}; invalidateMusicConfigCache(GUILD); });

/** Three people listening in ROOM, a bot, and somebody alone elsewhere. */
function world() {
    const did = [];
    const states = [[person(1), ROOM], [person(2), ROOM], [person(3), ROOM], [person(9), ELSEWHERE]].map(([id, channelId]) => [id, { channelId, member: null }]);
    const guild = { id: GUILD, channels: { cache: new Map() }, members: { me: { voice: { channelId: ROOM, channel: { id: ROOM } } } }, voiceStates: { cache: new Map([...states, ['bot', { channelId: ROOM, member: { user: { bot: true } } }]]) } };
    const queue = {
        guild, channel: { id: ROOM }, currentTrack: { id: 't1', title: 'Night Drive', thumbnail: null }, tracks: { size: 1 }, metadata: {}, repeatMode: 2,
        isPlaying: () => true, setRepeatMode(m) { this.repeatMode = m; }, setMetadata(m) { this.metadata = m; }, delete: () => did.push('left'),
        node: { skip: () => { did.push('skip'); queue.currentTrack = { id: 't2', title: 'Next' }; }, stop: () => did.push('stop') },
    };
    const member = (n, room = ROOM) => ({ id: person(n), user: { id: person(n) }, guild, roles: { cache: new Map() }, permissions: { has: () => false }, voice: { channel: room ? { id: room } : null, channelId: room } });
    /** A posted message with its buttons. */
    const posted = [];
    const post = async (m) => {
        let onCollect;
        const message = { shown: [m], edit: async (x) => { message.shown.push(x); }, createMessageComponentCollector: () => ({ on: (e, fn) => { if (e === 'collect') onCollect = fn; }, stop: () => { message.closed = true; } }), press: async (id, who) => { const said = []; await onCollect({ customId: id, user: who.user, member: who, guild, guildId: GUILD, reply: async (r) => said.push(r.content), deferUpdate: async () => {} }); return said; } };
        posted.push(message);
        return message;
    };
    const command = (who) => { const replies = []; return { replies, guild, guildId: GUILD, channelId: 'c', member: who, user: who.user, client: { player: { nodes: { get: () => queue } } }, reply: async (r) => { replies.push(r); return post(r); } }; };
    return { did, guild, queue, member, post, posted, command };
}
const text = (m) => m.embeds[0].data.description;

test('half of three listeners is two: the second vote skips, whoever gives it and wherever', async () => {
    const w = world();
    const first = w.command(w.member(1));
    await handleVoteSkip(first);
    assert.match(text(first.replies[0]), /wants to skip \*\*Night Drive\*\*[\s\S]*Votes: \*\*1\/2\*\* \(50% of the listeners\)/);
    assert.deepEqual(w.did, []);
    assert.equal(currentVote(GUILD).voters.size, 1);

    // the same person again, then somebody in the web player
    const again = w.command(w.member(1));
    await handleVoteSkip(again);
    assert.match(again.replies[0].content, /You have voted already \(1\/2\)/);
    const web = await voteToSkip({ queue: w.queue, member: w.member(2) });
    assert.deepEqual([web.started, web.passed, web.votes, web.needed], [false, true, 2, 2]);
    assert.deepEqual(w.did, ['skip']);
    assert.match(text(w.posted[0].shown.at(-1)), /Skipped \*\*Night Drive\*\* \(2\/2 votes\)/);
    assert.ok(w.posted[0].shown.at(-1).components[0].components.every((b) => b.data.disabled));
    assert.equal(currentVote(GUILD), null);
});

test('the buttons under a vote: from the channel the music plays in, and a vote can be taken back', async () => {
    const w = world();
    config = { vote_skip_percentage: 100 }; invalidateMusicConfigCache(GUILD);
    await voteToSkip({ queue: w.queue, member: w.member(1), post: w.post });
    const [message] = w.posted;
    assert.match((await message.press('voteskip_yes', w.member(9, ELSEWHERE)))[0], new RegExp(`The music plays in <#${ROOM}>`));
    assert.equal(currentVote(GUILD).voters.size, 1);
    await message.press('voteskip_yes', w.member(2));
    assert.equal(currentVote(GUILD).voters.size, 2);
    assert.match((await message.press('voteskip_no', w.member(2)))[0], /no longer counts/);
    assert.equal(currentVote(GUILD).voters.size, 1);
    await message.press('voteskip_yes', w.member(2));
    await message.press('voteskip_yes', w.member(3));
    assert.deepEqual(w.did, ['skip']);
});

test('somebody alone in another channel does not decide for those who listen', async () => {
    const w = world();
    const alone = w.command(w.member(9, ELSEWHERE));
    await handleVoteSkip(alone);
    assert.match(alone.replies[0].content, new RegExp(`The music plays in <#${ROOM}>`));
    assert.deepEqual([w.did, currentVote(GUILD)], [[], null]);
});

test('too few votes: the song stays; a song that ended first is not a skipped next song', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const w = world();
    await voteToSkip({ queue: w.queue, member: w.member(1), post: w.post });
    t.mock.timers.tick(VOTE_MS);
    assert.match(text(w.posted[0].shown.at(-1)), /Not enough votes \(1\/2\)/);
    assert.deepEqual([w.did, currentVote(GUILD)], [[], null]);

    await voteToSkip({ queue: w.queue, member: w.member(1), post: w.post });
    w.queue.currentTrack = { id: 't5', title: 'The one after' };
    const next = await voteToSkip({ queue: w.queue, member: w.member(2), post: w.post });
    assert.deepEqual([next.started, next.passed, next.title], [true, false, 'The one after']);
    assert.match(text(w.posted[1].shown.at(-1)), /ended before the vote did/);
    assert.deepEqual(w.did, []);
    t.mock.timers.tick(VOTE_MS);
});

test('who may: the DJ role for the controls, every listener for a vote, and nobody from another channel', async () => {
    const w = world();
    const may = (who, kind) => musicRefusal({ guild: w.guild, member: who }, kind);
    assert.match(await may(w.member(1), 'control'), /You need the/);
    assert.match(await may(w.member(1), 'add'), /You need the/);
    assert.equal(await may(w.member(1), 'vote'), null);
    assert.equal(await may(w.member(1), 'view'), null);
    const dj = w.member(2); dj.roles.cache.set(DJ, {});
    assert.equal(await may(dj, 'control'), null);
    assert.match(await may(w.member(3, null), 'vote'), /must be in a voice channel/);
    config = { enabled: 0 }; invalidateMusicConfigCache(GUILD);
    assert.match(await may(dj, 'control'), /disabled on this server/);
});

test('skipping the last song of an AI DJ playlist asks it for the next one', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world(), asked = [];
    const dj = { onQueueEnd: async (q) => { asked.push(q); } };
    w.queue.metadata = { djMode: true };
    skipNow(w.queue, dj);
    t.mock.timers.tick(500);
    assert.equal(asked.length, 0, 'more songs wait');
    w.queue.tracks.size = 0;
    skipNow(w.queue, dj);
    t.mock.timers.tick(500);
    assert.deepEqual(asked, [w.queue]);
    assert.equal(skipNow({ currentTrack: null }, dj), false);
});

test('stop: leaves, or only ends the music while something else needs the channel', async () => {
    const w = world();
    assert.equal(await stopMusic(w.queue, GUILD), null);
    assert.deepEqual(w.did, ['left']);
    holdVoice(GUILD, 'recording');
    try {
        w.queue.metadata = { djMode: true, channelId: 'c' };
        assert.match(await stopMusic(w.queue, GUILD), /recording/);
        assert.deepEqual([w.did, w.queue.repeatMode, w.queue.metadata.djMode, w.queue.metadata.channelId], [['left', 'stop'], 0, false, 'c']);
    } finally { releaseVoice(GUILD, 'recording'); }
});
