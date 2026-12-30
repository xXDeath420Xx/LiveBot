/*
 * Where a voice transcript may go (core/voice-transcript.js): the channel the server chose for it and nowhere else. One
 * that cannot be posted when its session ends is kept and never posted by itself later; staff do that by hand. Fakes only.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSession, stateFor, persist, deliverTranscript, transcriptTarget, postKept, storedSessions, loadPhrases, removeSession, transcriptText, summaryLine } from '../core/voice-transcript.js';
import { up, down } from '../migrations/692_transcript_message.js';

const GUILD = '200000000000000001', VOICE = '300000000000000001', CAPTIONS = '300000000000000002', TRANSCRIPTS = '300000000000000003', BOT = '900000000000000001';
const NOW = Date.UTC(2026, 11, 29, 20, 0, 0);

function world({ channels = [VOICE, CAPTIONS, TRANSCRIPTS], denied = [], failing = [] } = {}) {
    const posts = [], states = [], places = [], logs = [];
    const make = (id) => ({
        id, name: `c${id.slice(-1)}`, toString: () => `<#${id}>`,
        permissionsFor: () => ({ has: () => !denied.includes(id) }),
        send: async (m) => { if (failing.includes(id)) throw new Error('Missing Access'); posts.push({ id, ...m }); return { id: `m${posts.length}` }; },
    });
    const guild = { id: GUILD, name: 'Test server', members: { me: {} }, channels: { cache: new Map(channels.map((id) => [id, make(id)])) } };
    const rows = [];   // stored sessions, for postKept
    const db = {
        execute: async (sql, p) => {
            if (/SET transcript_state = \?/.test(sql)) { states.push(p); const r = rows.find((x) => x.id === p[1]); if (r) r.state = p[0]; return [{ affectedRows: 1 }]; }
            if (/SET transcript_channel_id = \?, transcript_message_id = \?/.test(sql)) { places.push(p); return [{ affectedRows: 1 }]; }
            if (/SET transcript_state = 'posted'/.test(sql)) { const r = rows.find((x) => x.id === p[0] && x.state === 'kept'); if (r) r.state = 'posted'; return [{ affectedRows: r ? 1 : 0 }]; }
            if (/FROM voice_transcription_segments/.test(sql)) return [[{ display_name: 'Robin', offset_ms: 1000, duration_ms: 500, text: 'hello there' }]];
            throw new Error(`unexpected: ${sql}`);
        },
    };
    const log = (l) => (m) => logs.push(`${l} ${m}`);
    return { guild, posts, states, places, logs, rows, db, logger: { info: log('info'), warn: log('warn'), debug() {} } };
}
const info = (segments = [{ offsetMs: 0, name: 'Robin', text: 'hello there' }]) => ({ channelName: 'Lounge', guildName: 'Test server', id: 12, startedAt: NOW, endedAt: NOW, starterName: 'Robin', reason: 'stopped', segments });
const deliver = (w, config, over = {}) => deliverTranscript({ db: w.db, logger: w.logger, guild: w.guild, config: { post_transcript: 1, ...config }, captions: w.guild.channels.cache.get(CAPTIONS), id: 12, summary: 'summary', info: info(), ...over });

test('a chosen transcript channel gets the transcript', async () => {
    const w = world();
    assert.equal(await deliver(w, { transcript_channel_id: TRANSCRIPTS }), 'posted');
    assert.deepEqual(w.posts.map((p) => p.id), [TRANSCRIPTS]);
    assert.match(w.posts[0].files[0].attachment.toString('utf8'), /Robin: hello there/);
    assert.deepEqual(w.states, [['posted', 12]], 'noted only once it really is posted');
    assert.deepEqual(w.places, [[TRANSCRIPTS, 'm1', 12]], 'and where, so that the file goes when staff delete the transcript');
});

test('what is stored when a session is closed: kept until it is posted, off, or empty', async () => {
    assert.equal(stateFor({ post_transcript: 1 }, 3), 'kept');
    assert.equal(stateFor({ post_transcript: 0 }, 3), 'off');
    assert.equal(stateFor(null, 3), 'kept', 'the settings could not be read: staff find it on the page');
    assert.equal(stateFor({ post_transcript: 1 }, 0), 'empty');
    const calls = [];
    const db = { execute: async (q, p) => { calls.push([q, p]); return [{ affectedRows: 1 }]; } };
    assert.equal(await closeSession(db, { id: 12, endedAt: new Date(NOW), reason: 'stopped', count: 3, state: 'off' }), true);
    assert.equal(calls.length, 1, 'the end and the state in one write, so nothing can happen in between');
    assert.deepEqual(calls[0][1], [new Date(NOW), 'stopped', 3, 'off', 12]);
});

test('a write about the end of a session is tried again', async () => {
    let left = 2;
    assert.equal(await persist({ warn() {}, error() {} }, 'x', async () => { if (left-- > 0) throw new Error('ECONNRESET'); }, { waitMs: 1 }), true);
    const warned = [];
    assert.equal(await persist({ warn: (m) => warned.push(m), error() {} }, 'x', async () => { throw new Error('ECONNRESET'); }, { waitMs: 1 }), false, 'and goes on in the background');
    assert.equal(warned.length, 1);
});

test('the chosen channel is gone, forbidden or refuses: the transcript goes nowhere else, is kept and logged', async () => {
    for (const o of [{ channels: [VOICE, CAPTIONS] }, { denied: [TRANSCRIPTS] }, { failing: [TRANSCRIPTS] }]) {
        const w = world(o);
        assert.equal(await deliver(w, { transcript_channel_id: TRANSCRIPTS }), 'kept');
        assert.deepEqual(w.posts, [], 'not in the caption channel and not in the voice channel');
        assert.deepEqual(w.states, [], 'the row already says kept');
        assert.ok(w.logs.some((l) => /^warn .*(kept)/.test(l)), JSON.stringify(w.logs));
    }
});

test('the settings could not be read: posted nowhere, not even the summary line', async () => {
    const w = world();
    assert.equal(await deliver(w, null, { config: null }), 'kept');
    assert.deepEqual([w.posts, w.states], [[], []]);
});

test('a server that never chose one gets it where the captions went', async () => {
    const w = world();
    assert.equal(await deliver(w, { transcript_channel_id: null }), 'posted');
    assert.deepEqual(w.posts.map((p) => p.id), [CAPTIONS]);
    assert.equal(transcriptTarget({ transcript_channel_id: null }, w.guild, null), null);
    const none = world();
    assert.equal(await deliver(none, { transcript_channel_id: null }, { captions: null }), 'kept');
});

test('posting switched off, and a session without phrases: the summary line only', async () => {
    const off = world();
    assert.equal(await deliver(off, { transcript_channel_id: TRANSCRIPTS, post_transcript: 0 }), 'off');
    assert.equal(off.posts[0].files, undefined);
    const empty = world();
    assert.equal(await deliver(empty, { transcript_channel_id: TRANSCRIPTS }, { info: info([]) }), 'empty');
    assert.equal(empty.posts[0].files, undefined);
});

const kept = (id, state = 'kept') => ({ id, state, voice_channel_id: VOICE, starter_user_id: '100000000000000001', started_at: new Date(NOW), ended_at: new Date(NOW), end_reason: 'restart' });
const byHand = (w, row) => postKept({ db: w.db, logger: w.logger, guild: w.guild, channel: w.guild.channels.cache.get(TRANSCRIPTS), row, nameOf: () => 'Robin' });

test('staff post a kept transcript by hand: once, and it stays when the channel refuses', async () => {
    const w = world();
    w.rows.push(kept(5), kept(6), kept(7, 'off'));
    assert.equal(await byHand(w, w.rows[0]), true);
    assert.equal(await byHand(w, w.rows[0]), false, 'never twice');
    assert.deepEqual(w.posts.map((p) => p.id), [TRANSCRIPTS]);
    assert.match(w.posts[0].files[0].attachment.toString('utf8'), /Robin: hello there/);
    assert.deepEqual(w.posts[0].allowedMentions, { parse: [] });
    assert.deepEqual(w.rows.map((r) => r.state), ['posted', 'kept', 'off'], 'the others are not touched');
    assert.deepEqual(w.places, [[TRANSCRIPTS, 'm1', 5]]);
    assert.equal(await byHand(w, w.rows[2]), false, 'nor one from a time when posting was off');

    const refused = world({ failing: [TRANSCRIPTS] });
    refused.rows.push(kept(5));
    await assert.rejects(byHand(refused, refused.rows[0]), /Missing Access/);
    assert.equal(refused.rows[0].state, 'kept');
});

test('before its migration has run nothing breaks', async () => {
    const missing = Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' });
    const w = world();
    const db = { execute: async () => { throw missing; } };
    assert.equal(await deliver({ ...w, db }, { transcript_channel_id: TRANSCRIPTS }), 'posted');
    assert.equal(w.posts.length, 1);
    assert.ok(!w.logs.some((l) => l.startsWith('warn')));
});

test('whoever has opted out is left out of the phrases, but the time of the last one counts', async () => {
    const asked = [];
    const db = { execute: async (sql, p) => { asked.push([sql, p]); return [[
        { display_name: 'Robin', offset_ms: 1000, duration_ms: 500, text: 'hello there', opted_out: 0 },
        { display_name: 'Sam', offset_ms: 9000, duration_ms: 1000, text: 'not me please', opted_out: 1 },
    ]]; } };
    assert.deepEqual(await loadPhrases(db, 12), { segments: [{ offsetMs: 1000, name: 'Robin', text: 'hello there' }], lastMs: 10_000 });
    assert.match(asked[0][0], /LEFT JOIN voice_transcription_optouts o ON o\.user_id = g\.user_id/);
    await assert.rejects(loadPhrases({ execute: async () => { throw new Error('no answer'); } }, 12), /no answer/, 'never shown on a guess');
});

test('what staff can find: ended sessions of this server within its keeping time, with the phrases that can be read', async () => {
    const asked = [];
    const db = { query: async (sql, p) => { asked.push([sql.replace(/\s+/g, ' '), p]); return /COUNT/.test(sql) ? [[{ session_id: 7, n: '4' }]] : [[{ id: 7 }, { id: 5 }]]; } };
    assert.deepEqual((await storedSessions(db, GUILD, { before: 9, limit: 3 })).map((r) => [r.id, r.phrases]), [[7, 4], [5, 0]]);
    assert.match(asked[0][0], /s\.guild_id = \? AND s\.ended_at IS NOT NULL AND NOT \(s\.started_at < NOW\(\) - INTERVAL COALESCE\(c\.retention_days, 30\) DAY\) AND s\.id < \? ORDER BY s\.id DESC LIMIT \?/);
    assert.deepEqual(asked[0][1], [GUILD, 9, 3]);
    assert.match(asked[1][0], /o\.user_id IS NULL GROUP BY/);
    assert.deepEqual(await storedSessions({ query: async () => [[]] }, GUILD), []);
});

test('deleting: the text always, the file only when it is still there and ours', async () => {
    const run = async (row, { author = BOT, fetchError = null, channels, deleteError = null } = {}) => {
        const w = world(channels ? { channels } : {}), deleted = [], sql = [];
        w.guild.members.me.id = BOT;
        w.guild.channels.fetch = async () => { throw Object.assign(new Error('Unknown Channel'), { code: 10003 }); };
        for (const c of w.guild.channels.cache.values()) c.messages = { fetch: async (id) => {
            if (fetchError) throw Object.assign(new Error('x'), { code: fetchError });
            return { id, author: { id: author }, delete: async () => { if (deleteError) throw Object.assign(new Error('Missing Access'), { code: deleteError }); deleted.push(`${c.id}/${id}`); } };
        } };
        const db = { execute: async (q, p) => { sql.push([q, p]); return [{ affectedRows: 3 }]; } };
        const r = await removeSession({ db, logger: w.logger, guild: w.guild, row: { id: 12, transcript_channel_id: TRANSCRIPTS, transcript_message_id: 'm1', ...row } });
        assert.match(sql[0][0], /^DELETE s, g FROM voice_transcription_sessions s LEFT JOIN voice_transcription_segments g ON g\.session_id = s\.id WHERE s\.id = \? AND s\.guild_id = \?$/);
        assert.deepEqual([sql.length, sql[0][1], r.done], [1, [12, GUILD], true]);
        return [r.file, deleted];
    };
    assert.deepEqual(await run({ transcript_state: 'posted' }), ['deleted', [`${TRANSCRIPTS}/m1`]]);
    assert.deepEqual(await run({ transcript_state: 'posted' }, { fetchError: 10008 }), ['gone', []]);
    assert.deepEqual(await run({ transcript_state: 'posted' }, { channels: [VOICE] }), ['gone', []], 'with its channel');
    assert.deepEqual(await run({ transcript_state: 'posted' }, { author: '900000000000000002' }), ['left', []], 'of the bot that was here before');
    assert.deepEqual(await run({ transcript_state: 'posted' }, { deleteError: 50001 }), ['left', []]);
    assert.deepEqual(await run({ transcript_state: 'posted', transcript_message_id: null }), ['unknown', []], 'from before migration 692');
    assert.deepEqual(await run({ transcript_state: undefined, transcript_message_id: undefined }), ['unknown', []], 'from before migration 580');
    for (const state of ['kept', 'off', 'empty']) assert.deepEqual(await run({ transcript_state: state, transcript_message_id: null }), ['none', []]);

    // The database does not answer after the file is gone: nothing is lost, it can be tried again.
    const w = world();
    await assert.rejects(removeSession({ db: { execute: async () => { throw new Error('no answer'); } }, logger: w.logger, guild: w.guild, row: { id: 12, transcript_state: 'kept' } }), /no answer/);
});

test('migration 692 can run twice', async () => {
    const sql = [];
    const db = { query: async (q) => { sql.push(q); return [{}]; } };
    await up(db); await up(db); await down(db);
    assert.ok(sql.every((q) => !/ADD COLUMN(?! IF NOT EXISTS)|DROP COLUMN(?! IF EXISTS)/.test(q)));
});

test('texts', () => {
    assert.match(transcriptText(info([])), /\(nothing was transcribed\)/);
    assert.equal(summaryLine({ where: '#a', id: 3, reason: 'time_limit', minutes: 5, count: 1 }), '⏹️ Transcription of #a ended (session #3, time limit) after 5 min — 1 phrase.');
    assert.match(summaryLine({ where: '#a', id: 3, reason: 'restart', minutes: 5, count: 2 }), /^The bot restarted, .*2 phrases\.$/);
});
