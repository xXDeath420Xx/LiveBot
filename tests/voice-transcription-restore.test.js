/*
 * Live captions across a bot restart (core/voice-transcription-restore.js): the transcript is posted from the stored
 * phrases with the right count and the reason, only where the server allows it, and captions start again only when they
 * were running normally until the restart. Discord and the database are fakes.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { recoverSessions, closeAbandoned, mayResume, stoppedLine, MAX_SESSION_MS, RESUME_WITHIN_MS } from '../core/voice-transcription-restore.js';

const GUILD = '200000000000000001', VOICE = '300000000000000001', CAPTIONS = '300000000000000002', TRANSCRIPTS = '300000000000000003';
const STARTER = '100000000000000001', BOT = '900000000000000001';
const NOW = Date.UTC(2026, 11, 29, 20, 0, 0);
const MIN = 60_000;

/** A server with the named people in the voice channel, and what was posted where. */
function world({ humans = 1, config = {}, segments = 3, startedAgo = 47 * MIN, row = {}, startSession = null, running = false, mayStart = true, readConfig = null, gone = [], optedOut = [] } = {}) {
    const posts = [];
    const channel = (id, name) => ({ id, name, toString: () => `<#${id}>`, send: async (m) => { posts.push({ id, ...m }); return { id: `m${posts.length}` }; } });
    const voice = channel(VOICE, 'Chill Lounge');
    const people = [{ user: { bot: true } }, ...Array.from({ length: humans }, () => ({ user: { bot: false } }))];
    const channels = new Map([[VOICE, voice], [CAPTIONS, channel(CAPTIONS, 'captions')], [TRANSCRIPTS, channel(TRANSCRIPTS, 'transcripts')]]);
    for (const id of gone) channels.delete(id);
    const voiceStates = { cache: new Map(people.map((p, i) => [`p${i}`, { id: `p${i}`, channelId: VOICE, member: p.user.bot ? p : null }])) };
    const guild = { id: GUILD, name: 'Test server', channels: { cache: channels }, voiceStates, members: { cache: new Map([[STARTER, { id: STARTER, displayName: 'Robin', user: {} }], [BOT, { id: BOT, displayName: 'The bot', user: { bot: true } }]]), fetch: async () => { throw new Error('unknown'); } } };
    const client = { user: { id: BOT }, guilds: { cache: new Map([[GUILD, guild]]) } };
    const stored = { id: 12, guild_id: GUILD, voice_channel_id: VOICE, starter_user_id: STARTER, started_at: new Date(NOW - startedAgo), caption_channel_id: CAPTIONS, end_reason: null, ended_at: null, transcript_state: null, ...row };
    const phrases = Array.from({ length: segments }, (_, i) => ({ display_name: i % 2 ? 'Sam' : 'Robin', offset_ms: startedAgo - (segments - i) * MIN, duration_ms: 2000, text: `phrase ${i + 1}`, opted_out: optedOut.includes(i % 2 ? 'Sam' : 'Robin') ? 1 : 0 }));
    const started = [], stopped = [], done = [];
    const deps = {
        db: {
            execute: async (q, p) => {
                if (/^\s*SELECT \* FROM voice_transcription_sessions/.test(q)) return [stored.ended_at ? [] : [{ ...stored }]];
                if (/^\s*SELECT g\.display_name/.test(q)) return [phrases];
                if (/SET transcript_channel_id = \?, transcript_message_id = \?/.test(q)) { stored.place = p; return [{ affectedRows: 1 }]; }
                if (/SET transcript_state/.test(q)) { stored.transcript_state = p[0]; return [{ affectedRows: 1 }]; }
                if (/SET ended_at = \?/.test(q)) { if (stored.ended_at) return [{ affectedRows: 0 }]; [stored.ended_at, stored.end_reason, stored.segment_count, stored.transcript_state] = p; return [{ affectedRows: 1 }]; }
                throw new Error(`unexpected: ${q}`);
            },
        },
        logger: { info() {}, warn() {}, debug() {} },
        now: () => NOW,
        clientFor: () => client,
        readConfig: readConfig ?? (async () => ({ enabled: 1, post_transcript: 1, caption_channel_id: null, transcript_channel_id: null, ...config })),
        getSession: () => (running ? {} : null),
        mayStart: async (m) => (typeof mayStart === 'function' ? mayStart(m) : mayStart),
        startSession: async (o) => { started.push(o); if (startSession) await startSession(o); return {}; },
        stopSession: async (g, reason) => { stopped.push([g, reason]); },
        nameOf: (m) => m?.displayName || 'Unknown User',
        done: (r) => done.push(r.id),
    };
    const pending = { id: stored.id, guild_id: GUILD, starter_user_id: stored.starter_user_id };   // what the start-up read
    return { deps, posts, started, stopped, done, stored, row: pending, client, voice };
}
const fileText = (post) => post.files[0].attachment.toString('utf8');

test('the transcript is posted from the stored phrases, with the count and the reason, and captions start again', async () => {
    const w = world();
    assert.deepEqual(await recoverSessions([w.row], w.deps), []);
    assert.equal(w.stored.segment_count, 3, 'the dashboard shows the real number');
    assert.equal(w.stored.end_reason, 'restart');
    assert.equal(w.stored.transcript_state, 'posted');
    assert.equal(new Date(w.stored.ended_at).getTime(), NOW - MIN + 2000, 'it ended with the last phrase');
    assert.deepEqual(w.posts.map((p) => p.id), [CAPTIONS], 'no transcript channel was ever chosen: where the captions went');
    assert.match(w.posts[0].content, /The bot restarted/);
    assert.match(w.posts[0].content, /session #12\) after 46 min — 3 phrases\./);
    assert.deepEqual(w.posts[0].allowedMentions, { parse: [] });
    const text = fileText(w.posts[0]);
    assert.match(text, /by Robin/);
    assert.match(text, /\(the bot restarted\)/);
    assert.ok(text.indexOf('Robin: phrase 1') < text.indexOf('Sam: phrase 2') && text.includes('Robin: phrase 3'));

    assert.equal(w.started.length, 1);
    assert.equal(w.started[0].channel, w.voice);
    assert.equal(w.started[0].starter.id, STARTER);
    assert.equal(w.started[0].captionChannel.id, CAPTIONS);
    assert.equal(w.started[0].resumedAfterMs, 47 * MIN, 'the time limit counts from the first start');
    assert.deepEqual(w.done, [12]);
});

test('somebody who has opted out since is not in it, and the session still ended when it did', async () => {
    const w = world({ optedOut: ['Robin'], segments: 3 });
    await recoverSessions([w.row], w.deps);
    assert.doesNotMatch(fileText(w.posts[0]), /Robin: |phrase 1|phrase 3/);
    assert.match(fileText(w.posts[0]), /Sam: phrase 2/);
    assert.equal(w.stored.segment_count, 1);
    assert.equal(new Date(w.stored.ended_at).getTime(), NOW - MIN + 2000);
    assert.deepEqual(w.stored.place, [CAPTIONS, 'm1', 12], 'where the file is, for deleting it later');
});

test('stopping when the restart comes: the transcript is posted, captions never come back', async () => {
    for (const reason of ['stopped', 'disconnected', 'bot_moved', 'time_limit']) {
        const w = world({ humans: 3, row: { end_reason: reason } });
        await recoverSessions([w.row], w.deps);
        assert.deepEqual(w.started, [], reason);
        assert.equal(w.stored.end_reason, reason, 'the page still says why it ended');
        assert.equal(w.stored.segment_count, 3);
        assert.match(w.posts[0].content, new RegExp(`ended \\(session #12, ${reason.replace('_', ' ')}\\)`));
        assert.equal(w.posts.at(-1).id, VOICE);
        assert.equal(w.posts.at(-1).content, '⏹️ Transcription has stopped in this channel.');
    }
});

test('somebody stops them right after the restart, before or while they come back: they stay stopped', async () => {
    const before = world();
    before.row.cancelled = 'stopped';
    await recoverSessions([before.row], before.deps);
    assert.deepEqual(before.started, []);
    assert.equal(before.stored.end_reason, 'stopped');

    const during = world({ startSession: async () => { during.row.cancelled = 'stopped'; } });
    await recoverSessions([during.row], during.deps);
    assert.deepEqual(during.stopped, [[GUILD, 'stopped']], 'the captions that were just starting are ended');
});

test('the chosen transcript channel is gone: kept, and posted nowhere else', async () => {
    const w = world({ config: { transcript_channel_id: TRANSCRIPTS }, gone: [TRANSCRIPTS] });
    await recoverSessions([w.row], w.deps);
    assert.deepEqual(w.posts, [], 'not in the caption channel, not in the voice channel');
    assert.equal(w.stored.transcript_state, 'kept', 'the page shows it');
    assert.equal(w.stored.segment_count, 3);
    assert.equal(w.started.length, 1, 'captions themselves go on where they went before');
});

test('the settings cannot be read: nothing is decided or posted, and the next pass does it right', async () => {
    let broken = true;
    const w = world({ readConfig: async () => { if (broken) throw new Error('ECONNRESET'); return { enabled: 1, post_transcript: 1, transcript_channel_id: TRANSCRIPTS }; } });
    assert.deepEqual(await recoverSessions([w.row], w.deps), [w.row], 'tried again');
    assert.equal(w.stored.ended_at, null, 'the session is not claimed');
    assert.deepEqual([w.posts, w.started, w.done], [[], [], []]);
    broken = false;
    assert.deepEqual(await recoverSessions([w.row], w.deps), []);
    assert.deepEqual(w.posts.map((p) => p.id), [TRANSCRIPTS], 'the channel the server chose, not the caption channel');

    const phrases = world();
    const execute = phrases.deps.db.execute;
    phrases.deps.db.execute = async (q, p) => { if (/SELECT g\.display_name/.test(q)) throw new Error('ECONNRESET'); return execute(q, p); };
    assert.deepEqual(await recoverSessions([phrases.row], phrases.deps), [phrases.row], 'nor is a transcript posted without its phrases');
    assert.equal(phrases.stored.ended_at, null);
});

test('the person who started them must still be allowed to; automatic captions are left to their own setting', async () => {
    const asked = [];
    const w = world({ mayStart: (m) => { asked.push(m.id); return false; } });
    await recoverSessions([w.row], w.deps);
    assert.deepEqual(asked, [STARTER]);
    assert.deepEqual(w.started, []);
    assert.match(w.posts.at(-1).content, /because the bot restarted\. Staff can start it again/);

    const left = world({ row: { starter_user_id: '100000000000000008' } });
    await recoverSessions([left.row], left.deps);
    assert.deepEqual(left.started, [], 'a starter who left the server');

    const own = world({ row: { starter_user_id: BOT } });
    await recoverSessions([own.row], own.deps);
    assert.deepEqual(own.started, []);
    assert.equal(own.posts.at(-1).content, 'Transcription has stopped in this channel because the bot restarted.');
});

test('nobody left in the channel, or captions that cannot start: no captions, and the channel is told when someone is there', async () => {
    const empty = world({ humans: 0, config: { transcript_channel_id: TRANSCRIPTS } });
    await recoverSessions([empty.row], empty.deps);
    assert.deepEqual(empty.posts.map((p) => p.id), [TRANSCRIPTS]);
    assert.equal(empty.started.length, 0);

    const offline = world({ startSession: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:1'); } });
    await recoverSessions([offline.row], offline.deps);
    assert.deepEqual(offline.posts.map((p) => p.id), [CAPTIONS, VOICE]);
    assert.ok(!/ECONN/.test(offline.posts[1].content), 'no error text in public');
});

test('nothing is posted twice', async () => {
    const w = world();
    await recoverSessions([w.row], w.deps);
    await recoverSessions([w.row], w.deps);
    assert.equal(w.posts.length, 1);
    assert.equal(w.started.length, 1);
});

test('a server whose bot is not online yet waits', async () => {
    const w = world();
    assert.deepEqual(await recoverSessions([w.row], { ...w.deps, clientFor: () => null }), [w.row]);
    assert.equal(w.stored.ended_at, null);
});

test('a bot that never comes back: closed with the count, nothing is posted, and the server\'s own setting decides what staff find', async () => {
    const [ON, OFF, UNREADABLE] = ['200000000000000011', '200000000000000012', '200000000000000013'];
    const rows = [{ id: 1, guild_id: ON }, { id: 2, guild_id: OFF }, { id: 3, guild_id: UNREADABLE }, { id: 4, guild_id: ON, end_reason: 'stopped' }, { id: 5, guild_id: ON }];
    const stored = new Map();
    let down = 5;
    const db = {
        execute: async (q, p) => {
            if (/COUNT\(\*\)/.test(q)) { if (p[0] === down) throw new Error('ECONNRESET'); return [[{ n: 3 }]]; }
            if (/SET ended_at = \?/.test(q)) { stored.set(p[4], [p[1], p[2], p[3]]); return [{ affectedRows: 1 }]; }
            throw new Error(`unexpected: ${q}`);
        },
    };
    const readConfig = async (guildId) => { if (guildId === UNREADABLE) throw new Error('ECONNRESET'); return { post_transcript: guildId === OFF ? 0 : 1 }; };
    const deps = { db, logger: { warn() {} }, readConfig };
    assert.deepEqual(await closeAbandoned(rows, deps), [rows[4]], 'the database did not answer for that one: tried again');
    assert.deepEqual([...stored], [[1, ['restart', 3, 'kept']], [2, ['restart', 3, 'off']], [3, ['restart', 3, 'kept']], [4, ['stopped', 3, 'kept']]]);
    down = null;
    assert.deepEqual(await closeAbandoned([rows[4]], deps), []);
});

test('when captions go on after a restart, and what the channel is told', () => {
    const base = { stopped: false, humans: 2, running: false, enabled: true, automatic: false, starterAllowed: true, startedAt: NOW - 60 * MIN, lastSignAt: NOW - MIN, now: NOW };
    assert.equal(mayResume(base), 'yes');
    assert.equal(mayResume({ ...base, stopped: true }), 'stopped');
    assert.equal(mayResume({ ...base, humans: 0 }), 'empty');
    assert.equal(mayResume({ ...base, running: true }), 'running');
    assert.equal(mayResume({ ...base, enabled: false }), 'off');
    assert.equal(mayResume({ ...base, automatic: true }), 'automatic');
    assert.equal(mayResume({ ...base, starterAllowed: false }), 'not_allowed');
    assert.equal(mayResume({ ...base, startedAt: NOW - MAX_SESSION_MS }), 'limit');
    assert.equal(mayResume({ ...base, lastSignAt: NOW - RESUME_WITHIN_MS - 1 }), 'quiet', 'the bot may have been away for hours');
    assert.equal(stoppedLine('empty'), null);
    assert.equal(stoppedLine('running'), null);
    assert.doesNotMatch(stoppedLine('off'), /start it again/);
    assert.match(stoppedLine('quiet'), /Staff can start it again/);
});
