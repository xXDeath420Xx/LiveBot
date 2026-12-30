/*
 * Who may use music, and with what (utils/music_helpers.js): the Music switch with where to turn it on, "Only in these
 * channels", the DJ role and what "alone" means, settings saved for a server that had none, and the start volume.
 * A fake database.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const pool = (await import('../utils/db.js')).default;
const m = await import('../utils/music_helpers.js');
const GUILD = '200000000000000001', DJ = '400000000000000001', TEXT = '300000000000000001', OTHER = '300000000000000002', GONE = '300000000000000009';

let row, sql;
pool.execute = async (q, p) => { sql.push([q.replace(/\s+/g, ' ').trim(), p]); return /FROM music_config/.test(q) ? [row ? [{ guild_id: GUILD, ...row }] : []] : [{ affectedRows: 1 }]; };
test.beforeEach(() => { sql = []; row = { enabled: 1 }; m.invalidateMusicConfigCache(GUILD); });
const set = (r) => { row = r; m.invalidateMusicConfigCache(GUILD); };

/** A voice channel with people (not cached, as in a large server of a custom bot) and bots in it. */
const voice = (id, people, bots = 0) => ({ id, states: [...Array.from({ length: people }, () => ({ channelId: id, member: null })), ...Array.from({ length: bots }, () => ({ channelId: id, member: { user: { bot: true } } }))] });
/** Somebody typing in `channelId`; `own` is their voice channel, `bots` the one the bot is in. */
const who = ({ own = null, bots = null, roles = [], admin = false, channelId = TEXT, thread = null } = {}) => ({
    guild: {
        id: GUILD, channels: { cache: new Map([[TEXT, {}], [OTHER, {}]]) }, members: { me: { voice: { channel: bots } } },
        voiceStates: { cache: new Map([...(own?.states ?? []), ...(bots && bots.id !== own?.id ? bots.states : [])].map((s, i) => [i, s])) },
    },
    channelId, channel: { isThread: () => !!thread, parentId: thread },
    member: { id: '100000000000000001', roles: { cache: new Map(roles.map((r) => [r, {}])) }, permissions: { has: () => admin }, voice: { channel: own } },
});

test('Music off, or never set up: it says who can switch it on, and where', async () => {
    for (const r of [null, { enabled: 0 }]) {
        set(r);
        const no = await m.checkMusicPermissions(who());
        assert.deepEqual([no.permitted, no.off], [false, true]);
        assert.match(no.message, /The music system is disabled on this server\. An admin can switch it on under Music on the dashboard: <https?:\/\/[^>]+\/manage\/200000000000000001\?page=music>/);
    }
});

test('the DJ role: DJs, administrators, and somebody who is alone with the music', async () => {
    set({ enabled: 1, dj_role_id: DJ });
    const room = voice('a', 3, 1), other = voice('b', 1);
    const may = async (o, opts) => (await m.checkMusicPermissions(who(o), opts)).permitted;
    assert.equal(await may({ own: room, bots: room }), false);
    assert.equal(await may({ own: room, bots: room, roles: [DJ] }), true);
    assert.equal(await may({ own: room, bots: room, admin: true }), true);
    assert.equal(await may({ own: voice('a', 1, 1), bots: voice('a', 1, 1) }), true, 'alone with the bot');
    assert.equal(await may({ own: other, bots: null }), true, 'alone, and nothing plays');
    assert.equal(await may({ own: other, bots: voice('a', 0, 1) }), true, 'alone, and nobody listens to the bot (24/7)');
    assert.equal(await may({ own: other, bots: room }), false, 'alone in one channel does not control what others hear in another');
    assert.equal(await may({ bots: room }), false, 'not in a voice channel at all');
    assert.equal(await may({ own: room, bots: room }, { requireDJ: false }), true, 'a vote to skip, looking at the queue');
    set({ enabled: 1, dj_role_id: null });
    assert.equal(await may({ own: room, bots: room }), true, 'no DJ role is set: everybody');
});

test('only in these channels: elsewhere it names them; threads count; the panel and the request channel are exempt', async () => {
    set({ enabled: 1, text_channel_ids: JSON.stringify([TEXT, GONE]) });
    assert.equal((await m.checkMusicPermissions(who())).permitted, true);
    const no = await m.checkMusicPermissions(who({ channelId: OTHER }));
    assert.equal(no.permitted, false);
    assert.match(no.message, new RegExp(`only be used in the following channels: <#${TEXT}>\\.$`), 'not the deleted one');
    assert.equal((await m.checkMusicPermissions(who({ channelId: '300000000000000055', thread: TEXT }))).permitted, true, 'a thread of that channel');
    assert.equal((await m.checkMusicPermissions(who({ channelId: OTHER }), { anyChannel: true })).permitted, true);
    set({ enabled: 1, text_channel_ids: JSON.stringify([GONE]) });
    assert.equal((await m.checkMusicPermissions(who({ channelId: OTHER }))).permitted, true, 'every chosen channel is deleted: music is not locked everywhere');
});

test('a setting is saved for a server without music settings, and the reply can say that Music is still off', async () => {
    set(null);
    await m.updateMusicConfig(GUILD, { request_channel_id: TEXT, vote_skip_enabled: 1 });
    const [q, p] = sql.at(-1);
    assert.match(q, /^INSERT INTO music_config \(guild_id, request_channel_id, vote_skip_enabled\) VALUES \(\?, \?, \?\) ON DUPLICATE KEY UPDATE request_channel_id = VALUES\(request_channel_id\), vote_skip_enabled = VALUES\(vote_skip_enabled\)$/);
    assert.deepEqual(p, [GUILD, TEXT, 1]);
    assert.ok(!/enabled\b.*=.*1/.test(q.replace('vote_skip_enabled', '')), 'Music itself is not switched on');
    assert.match(await m.musicOffNote(GUILD), /Music is still off in this server, so this has no effect yet.*page=music/s);
    set({ enabled: 1 });
    assert.equal(await m.musicOffNote(GUILD), '');
});

test('start volume: 80 unless chosen; an idle queue that is there already gets the chosen one, a playing one keeps its own', async () => {
    const queue = (o = {}) => { const volumes = []; return { volumes, tracks: { size: 0 }, currentTrack: null, node: { setVolume: (v) => volumes.push(v) }, ...o }; };
    const player = (q) => ({ nodes: { get: () => q } });
    const idle = queue();
    assert.equal((await m.getPlayOptions(player(idle), GUILD)).volume, 80);
    assert.deepEqual(idle.volumes, [], 'nothing chosen: the volume it had stays (24/7)');
    set({ enabled: 1, start_volume: 35 });
    const o = await m.getPlayOptions(player(idle), GUILD);
    assert.deepEqual([o.volume, o.leaveOnEnd], [35, false]);
    assert.deepEqual(idle.volumes, [35]);
    const playing = queue({ currentTrack: {} });
    await m.getPlayOptions(player(playing), GUILD);
    assert.deepEqual(playing.volumes, [], 'adding a song does not change the volume');
    assert.equal((await m.getPlayOptions(player(null), GUILD)).volume, 35);
});
