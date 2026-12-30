/*
 * Captions somebody stopped stay stopped (core/voice-transcription-manager.js, core/voice-stay.js): the wish to stop is
 * stored before the last phrases are finished, a stop right after a restart counts too, and automatic captions remember a
 * stop by hand across a restart. The real manager on a fake voice connection and a fake database.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

const pool = (await import('../utils/db.js')).default;
const GUILD = '200000000000000001', VOICE = '300000000000000001', CAPTIONS = '300000000000000002', TRANSCRIPTS = '300000000000000003';
const STARTER = '100000000000000001', BOT = '900000000000000001';

let sql, config, configError, lastReason, posts;
pool.execute = async (q, p = []) => {
    sql.push([q.replace(/\s+/g, ' ').trim(), p]);
    if (/FROM voice_transcription_config/.test(q)) { if (configError) throw configError; return [[{ guild_id: GUILD, enabled: 1, live_captions: 1, post_transcript: 1, caption_style: 'compact', ...config }]]; }
    if (/^\s*INSERT INTO voice_transcription_sessions/.test(q)) return [{ insertId: 12 }];
    if (/SELECT end_reason FROM voice_transcription_sessions/.test(q)) { if (lastReason instanceof Error) throw lastReason; return [lastReason ? [{ end_reason: lastReason }] : []]; }
    if (/FROM music_config/.test(q)) return [[{ guild_id: GUILD, enabled: 1, twenty_four_seven: 1, default_voice_channel_id: VOICE }]];
    if (/FROM guild_feature_config/.test(q)) return [[{ config: JSON.stringify({ autoCaptions: true }) }]];
    return [/^\s*SELECT/.test(q) ? [] : { affectedRows: 1 }];
};
pool.query = pool.execute;
let heard = '';
globalThis.fetch = async () => ({ ok: true, json: async () => ({ text: heard }) });   // the speech service answers

const tm = await import('../core/voice-transcription-manager.js');
const stay = await import('../core/voice-stay.js');

test.beforeEach(() => { sql = []; config = {}; configError = null; lastReason = null; posts = []; stay._resetForTests(); tm.invalidateTranscriptionConfig(GUILD); });

function world({ humans = 2 } = {}) {
    const text = (id, name) => ({ id, name, isTextBased: () => true, toString: () => `<#${id}>`, send: async (m) => { posts.push({ id, ...m }); return { delete: async () => {} }; } });
    const people = [{ user: { bot: true } }, ...Array.from({ length: humans }, () => ({ user: { bot: false } }))];
    const channels = new Map([[CAPTIONS, text(CAPTIONS, 'captions')], [TRANSCRIPTS, text(TRANSCRIPTS, 'transcripts')]]);
    // As in a large server: who is in the channel is known, the people themselves are not in memory. p0 is the bot.
    const states = () => new Map(people.map((p, i) => [`p${i}`, { id: `p${i}`, channelId: VOICE, member: p.user.bot ? p : null }]));
    const voiceStates = { cache: { values: () => states().values(), get: (id) => states().get(id) } };
    const guild = { id: GUILD, name: 'Test server', channels: { cache: channels }, voiceStates, members: { cache: new Map(), me: { id: BOT, voice: { channelId: VOICE } }, fetch: async () => null } };
    const channel = { ...text(VOICE, 'Lounge'), type: 2, guild, permissionsFor: () => ({ has: () => true }) };
    channels.set(VOICE, channel);
    const connection = Object.assign(new EventEmitter(), { state: { status: 'ready' }, joinConfig: { channelId: VOICE, selfDeaf: false }, configureNetworking() {}, rejoin() {} });
    const queue = { connection, channel, isPlaying: () => false, metadata: {}, tracks: { size: 0 }, guild };
    const client = { user: { id: BOT }, guilds: { cache: new Map([[GUILD, guild]]) }, channels: { fetch: async (id) => channels.get(id) ?? null }, player: { nodes: { get: () => queue } } };
    const starter = { id: STARTER, displayName: 'Robin', user: {}, guild, permissions: { has: () => true } };
    return { client, guild, channel, channels, starter, people };
}
const start = (w) => tm.startSession({ client: w.client, channel: w.channel, starter: w.starter, captionChannel: w.channels.get(CAPTIONS) });

test('the wish to stop is stored before the last phrases are finished', async () => {
    const w = world();
    const session = await start(w);
    let finishPhrase;
    session.pending.add(new Promise((r) => { finishPhrase = r; }));   // somebody is still being transcribed
    session.segments.push({ offsetMs: 0, name: 'Robin', text: 'hello' });
    sql = [];
    const stopping = tm.stopSession(GUILD, 'stopped');
    await new Promise((r) => setTimeout(r, 20));
    // a restart at this moment finds exactly this in the row
    assert.match(sql[0][0], /^UPDATE voice_transcription_sessions SET end_reason = \? WHERE id = \? AND ended_at IS NULL$/);
    assert.deepEqual(sql[0][1], ['stopped', 12]);
    assert.ok(!sql.some(([q]) => /SET ended_at/.test(q)), 'the session itself is not over yet');
    finishPhrase();
    assert.deepEqual(await stopping, { transcript: 'posted' });
    assert.ok(sql.some(([q, p]) => /SET ended_at = \?, end_reason = \?/.test(q) && p[1] === 'stopped'));
});

test('a regular end obeys the same rule for the transcript channel, as it is set now', async () => {
    const w = world();
    const session = await start(w);
    session.segments.push({ offsetMs: 0, name: 'Robin', text: 'hello' });
    config = { transcript_channel_id: '300000000000000009' };   // chosen during the session, and gone again
    posts = [];
    assert.deepEqual(await tm.stopSession(GUILD, 'stopped'), { transcript: 'kept' });
    assert.ok(!posts.some((p) => p.files), 'the transcript is in no channel');
    assert.deepEqual(posts.map((p) => p.id), [VOICE], 'only "transcription has stopped"');
});

test('the settings cannot be read at the end: the transcript is kept, not posted by the settings from the start', async () => {
    const w = world();
    config = { transcript_channel_id: TRANSCRIPTS };
    const session = await start(w);
    assert.equal(session.config.transcript_channel_id, TRANSCRIPTS, 'what it knew when it started');
    session.segments.push({ offsetMs: 0, name: 'Robin', text: 'hello' });
    posts = []; sql = [];
    configError = new Error('ECONNRESET');
    assert.deepEqual(await tm.stopSession(GUILD, 'stopped'), { transcript: 'kept' });
    assert.deepEqual(posts.map((p) => p.id), [VOICE], 'only "transcription has stopped"');
    assert.ok(!posts.some((p) => p.files));
    assert.equal(sql.filter(([q]) => /FROM voice_transcription_config/.test(q)).length, 3, 'tried again briefly');
    const end = sql.find(([q]) => /SET ended_at = \?/.test(q));
    assert.deepEqual(end[1].slice(1), ['stopped', 1, 'kept', 12], 'staff find it on the page');
});

test('a hiccup at the end is only that: the second try posts it where the server wants it now', async () => {
    const w = world();
    const session = await start(w);
    session.segments.push({ offsetMs: 0, name: 'Robin', text: 'hello' });
    config = { transcript_channel_id: TRANSCRIPTS };
    posts = [];
    configError = new Error('ECONNRESET');
    setTimeout(() => { configError = null; }, 700);
    assert.deepEqual(await tm.stopSession(GUILD, 'stopped'), { transcript: 'posted' });
    assert.deepEqual(posts.filter((p) => p.files).map((p) => p.id), [TRANSCRIPTS]);
});

test('posting switched off during the session: not posted, and stored so that it never is', async () => {
    const w = world();
    const session = await start(w);
    session.segments.push({ offsetMs: 0, name: 'Robin', text: 'hello' });
    config = { post_transcript: 0 };
    posts = []; sql = [];
    assert.deepEqual(await tm.stopSession(GUILD, 'stopped'), { transcript: 'off' });
    assert.ok(!posts.some((p) => p.files));
    assert.equal(sql.find(([q]) => /SET ended_at = \?/.test(q))[1][3], 'off');
});

test('somebody opts out while captions run: what they said before is not in the transcript either', async () => {
    const w = world();
    const session = await start(w);
    const SAM = '100000000000000007';
    session.segments.push({ offsetMs: 0, name: 'Robin', text: 'hello', userId: STARTER }, { offsetMs: 900, name: 'Sam', text: 'oh, this is written down', userId: SAM });
    await tm.setOptOut(SAM, true);
    posts = []; sql = [];
    try { assert.deepEqual(await tm.stopSession(GUILD, 'stopped'), { transcript: 'posted' }); }
    finally { await tm.setOptOut(SAM, false); }
    const { attachment } = posts.find((p) => p.files).files[0];
    assert.match(attachment.toString('utf8'), /Robin: hello/);
    assert.doesNotMatch(attachment.toString('utf8'), /Sam|written down/);
    assert.equal(sql.find(([q]) => /SET ended_at = \?/.test(q))[1][2], 1);
});

test('captions do not start while the settings cannot be read', async () => {
    configError = new Error('ECONNRESET');
    await assert.rejects(start(world()), /settings could not be read/);
    assert.ok(!sql.some(([q]) => /^INSERT/.test(q)));
});

test('the channel captions go to is stored, and an older table without the column still works', async () => {
    const w = world();
    await start(w);
    const insert = sql.find(([q]) => /^INSERT INTO voice_transcription_sessions/.test(q));
    assert.match(insert[0], /caption_channel_id/);
    assert.deepEqual(insert[1], [GUILD, VOICE, STARTER, CAPTIONS]);
    await tm.stopSession(GUILD, 'stopped');

    const execute = pool.execute;
    pool.execute = async (q, p) => { if (/caption_channel_id\) VALUES/.test(q)) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' }); return execute(q, p); };
    try {
        assert.equal((await start(world())).rowId, 12);
        await tm.stopSession(GUILD, 'stopped');
    } finally { pool.execute = execute; }
});

test('automatic captions: a stop by hand holds across a restart until everybody has left', async () => {
    const w = world();
    lastReason = 'stopped';
    assert.equal(await stay.maybeAutoCaption(w.client, w.guild), false);
    assert.equal(stay._isSuppressed(GUILD), true, 'people are still there who stopped them before the restart');
    assert.equal(tm.getSession(GUILD), null);

    w.people.length = 1;   // everybody leaves
    await stay.maybeAutoCaption(w.client, w.guild);
    assert.equal(stay._isSuppressed(GUILD), false);
    w.people.push({ user: { bot: false } });
    assert.equal(await stay.maybeAutoCaption(w.client, w.guild), true, 'the next people get them again');
    await tm.stopSession(GUILD, 'channel_empty');
});

test('automatic captions: nothing starts while it is not known whether somebody had stopped them', async () => {
    const w = world();
    lastReason = new Error('ECONNRESET');
    assert.equal(await stay.maybeAutoCaption(w.client, w.guild), false);
    assert.equal(tm.getSession(GUILD), null);
    lastReason = 'disconnected';
    assert.equal(await stay.maybeAutoCaption(w.client, w.guild), false, 'asked again, and the answer is that they were stopped');
    assert.equal(stay._isSuppressed(GUILD), true);

    stay._resetForTests();
    lastReason = 'restart';
    assert.equal(await stay.maybeAutoCaption(w.client, w.guild), true, 'a restart is nobody\'s wish');
    await tm.stopSession(GUILD, 'channel_empty');
});

test('/voice transcribe stop right after a restart, before the captions are back, is taken as a stop', async () => {
    const open = { id: 31, guild_id: GUILD, voice_channel_id: VOICE, starter_user_id: STARTER, ended_at: null };
    const execute = pool.execute;
    pool.execute = async (q, p) => (/WHERE ended_at IS NULL/.test(q) && /^\s*SELECT/.test(q) ? [[open]] : execute(q, p));
    const w = world();
    try { await tm.initTranscription({ client: w.client }); } finally { pool.execute = execute; }
    assert.equal(tm.getInterrupted(GUILD)?.id, 31);

    const { handleVoiceTools } = await import('../commands/voice/voice-tools-handler.js');
    const run = async (userId, manage) => {
        const replies = [];
        const member = { id: userId, guild: w.guild, user: {}, permissions: { has: () => manage }, roles: { cache: new Map() }, voice: { channelId: VOICE, channel: w.channel } };
        await handleVoiceTools({
            guild: w.guild, user: { id: userId }, member, memberPermissions: member.permissions, client: w.client,
            options: { getSubcommandGroup: () => 'transcribe', getSubcommand: () => 'stop', getChannel: () => null },
            reply: async (r) => { replies.push(r.content); }, deferReply: async () => {}, editReply: async (r) => { replies.push(r.content ?? r); },
        });
        return replies.at(-1);
    };
    assert.match(await run('100000000000000005', false), /Nothing is being transcribed/, 'only whoever started them, or staff');
    assert.equal(tm.getInterrupted(GUILD).cancelled, undefined);
    sql = [];
    assert.match(await run(STARTER, false), /will not start again/);
    assert.equal(tm.getInterrupted(GUILD).cancelled, 'stopped');
    assert.deepEqual(sql.find(([q]) => /SET end_reason = \?/.test(q))[1], ['stopped', 31]);
    assert.equal(stay._isSuppressed(GUILD), true, 'automatic captions hold too');
});

test('somebody who has only listened for a while gets captions, under their name, when they speak up', async () => {
    const w = world();
    const looked = [];
    w.guild.members.fetch = async (id) => { looked.push(id); return { id, displayName: 'Sam', user: { id }, displayAvatarURL: () => 'https://example.test/sam.png' }; };
    const session = await start(w);
    const streams = new Map();
    session.receiver.isSubscribed = () => false;
    session.receiver.subscribe = (id) => { const s = new EventEmitter(); streams.set(id, s); return s; };
    for (const id of ['p0', 'p1', 'somebody elsewhere']) session.onSpeakingStart(id);
    assert.deepEqual([...streams.keys()], ['p1'], 'not another bot, and nobody from another channel');
    // Just over a second of a tone, as Discord sends it
    const { OpusEncoder } = createRequire(import.meta.url)('mediaplex');
    const opus = new OpusEncoder(48000, 2);
    for (let frame = 0; frame < 60; frame++) {
        const pcm = Buffer.alloc(960 * 4);
        for (let i = 0; i < 960; i++) { const v = Math.round(9000 * Math.sin((frame * 960 + i) / 17)); pcm.writeInt16LE(v, i * 4); pcm.writeInt16LE(v, i * 4 + 2); }
        streams.get('p1').emit('data', opus.encode(pcm));
    }
    heard = 'good evening everyone';
    streams.get('p1').emit('end');
    await Promise.all([...session.pending]);
    heard = '';
    assert.deepEqual(session.segments.map((s) => [s.name, s.text]), [['Sam', 'good evening everyone']]);
    assert.deepEqual(looked, ['p1']);
    await tm.stopSession(GUILD, 'stopped');
});
