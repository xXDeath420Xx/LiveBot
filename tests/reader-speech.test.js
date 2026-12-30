import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
    speakTextInVoice, playFileInVoice, pendingSpeech, isMusicBusy, skipReader, handleReaderMessage, quietReader, setCommandCheckForTests,
    _setSpeechDepsForTests, _resetReaderForTests, _readerStateForTests,
} from '../core/voice-reader-manager.js';
import pool from '../utils/db.js';
import { setOptOut } from '../core/voice-transcription-manager.js';

// setOptOut writes to MySQL; there is none here, and only its in-memory set matters.
pool.execute = async () => [[], []];

const flush = () => new Promise(r => setImmediate(r));
const guild = { id: 'g-speech', client: { user: { id: 'bot' } } };
const channel = { id: 'vc1' };

let log, busyMusic, gate;
function chunksOf(files) {
    return {
        discarded: [],
        discard(fn) { this.discarded.push(fn); },
        async *[Symbol.asyncIterator]() { for (const f of files) yield f; },
    };
}
beforeEach(() => {
    _resetReaderForTests();
    log = []; busyMusic = false; gate = null;
    _setSpeechDepsForTests({
        renderAudio: (text) => chunksOf([`/nonexistent/${text}.wav`]),
        getGuildConnection: () => (busyMusic ? { music: true } : null),
        isConnectionBusy: () => busyMusic,
        acquireVoice: async () => { log.push('join'); return { connection: { id: 'conn' }, created: true }; },
        playOnce: async (_s, _c, wav) => {
            log.push(`start ${wav}`);
            if (gate) await gate;
            log.push(`end ${wav}`);
            return 'finished';
        },
    });
});

test('spoken items run one at a time through the reader queue', async () => {
    let open; gate = new Promise(r => { open = r; });
    const a = speakTextInVoice({ client: guild.client, guild, channel, text: 'a', voice: 'ryan' });
    const b = speakTextInVoice({ client: guild.client, guild, channel, text: 'b', voice: 'ryan' });
    await flush(); await flush();
    assert.deepEqual(log.filter(l => l.startsWith('start')), ['start /nonexistent/a.wav']);
    assert.equal(pendingSpeech(guild), 2);
    open(); gate = null;
    assert.equal(await a, true);
    assert.equal(await b, true);
    assert.deepEqual(log.filter(l => /^(start|end)/.test(l)),
        ['start /nonexistent/a.wav', 'end /nonexistent/a.wav', 'start /nonexistent/b.wav', 'end /nonexistent/b.wav']);
    await flush();
    assert.equal(pendingSpeech(guild), 0);
});

test('skipReader settles a queued spoken item to false', async () => {
    let open; gate = new Promise(r => { open = r; });
    const a = speakTextInVoice({ client: guild.client, guild, channel, text: 'a', voice: 'ryan' });
    const b = speakTextInVoice({ client: guild.client, guild, channel, text: 'b', voice: 'ryan' });
    await flush(); await flush();
    skipReader(guild.id);
    assert.equal(await b, false);
    open(); gate = null;
    await a;
    assert.ok(!log.includes('start /nonexistent/b.wav'));
});

test('music playing: nothing is joined and the result is false', async () => {
    busyMusic = true;
    assert.equal(isMusicBusy(guild), true);
    const ok = await speakTextInVoice({ client: guild.client, guild, channel, text: 'a', voice: 'ryan' });
    assert.equal(ok, false);
    assert.deepEqual(log, []);
});

test('a member who opts out while the item is queued is not spoken', async () => {
    let open; gate = new Promise(r => { open = r; });
    const a = speakTextInVoice({ client: guild.client, guild, channel, text: 'a', voice: 'ryan' });
    const b = speakTextInVoice({ client: guild.client, guild, channel, text: 'b', voice: 'ryan', authorId: 'u-optout' });
    await flush(); await flush();
    await setOptOut('u-optout', true);
    open(); gate = null;
    await a;
    assert.equal(await b, false);
    assert.ok(!log.includes('start /nonexistent/b.wav'));
    await setOptOut('u-optout', false);
});

test('an author who has not opted out is spoken', async () => {
    assert.equal(await speakTextInVoice({ client: guild.client, guild, channel, text: 'c', voice: 'ryan', authorId: 'u-ok' }), true);
});

// ── one sound file (the music quiz) ─────────────────────────────────────────

test('a sound file waits for its turn, and stopping it before that never starts it', async () => {
    let open; gate = new Promise(r => { open = r; });
    const speech = speakTextInVoice({ client: guild.client, guild, channel, text: 'a', voice: 'ryan' });
    const first = playFileInVoice({ client: guild.client, guild, channel, file: '/nonexistent/one.ogg' });
    const second = playFileInVoice({ client: guild.client, guild, channel, file: '/nonexistent/two.ogg' });
    await flush(); await flush();
    first.stop();
    assert.equal(await first.started, false);
    open(); gate = null;
    await speech;
    assert.equal(await second.started, true);
    await second.done;
    assert.deepEqual(log.filter(l => l.startsWith('start')), ['start /nonexistent/a.wav', 'start /nonexistent/two.ogg']);
});

test('a sound file is never played over music, and never takes the bot out of another channel', async () => {
    busyMusic = true;
    const piece = playFileInVoice({ client: guild.client, guild, channel, file: '/nonexistent/one.ogg' });
    assert.equal(await piece.started, false);
    assert.deepEqual(log, []);
    busyMusic = false;
    const asked = [];
    _setSpeechDepsForTests({ acquireVoice: async (_c, _ch, options) => { asked.push(options); throw new Error("I'm already busy in #lounge in this server"); } });
    assert.equal(await playFileInVoice({ client: guild.client, guild, channel, file: '/nonexistent/one.ogg' }).started, false);
    assert.deepEqual(asked, [{ selfDeaf: true, allowMove: false }]);
});

test('stopped while the bot is still joining: it is not played after all; stopping it again later touches nothing else', async () => {
    let joined;
    _setSpeechDepsForTests({ acquireVoice: () => new Promise(r => { joined = () => r({ connection: { id: 'conn' }, created: true }); }) });
    const piece = playFileInVoice({ client: guild.client, guild, channel, file: '/nonexistent/one.ogg' });
    await flush();
    piece.stop();
    joined();
    assert.equal(await piece.started, false);
    await piece.done;
    assert.deepEqual(log, []);

    let open; gate = new Promise(r => { open = r; });
    _setSpeechDepsForTests({ acquireVoice: async () => ({ connection: { id: 'conn' }, created: false }) });
    const speech = speakTextInVoice({ client: guild.client, guild, channel, text: 'b', voice: 'ryan' });
    await flush(); await flush();
    let cut = 0;
    const state = _readerStateForTests(guild.id);
    state.player = { stop: () => { cut++; } };
    piece.stop();
    assert.equal(cut, 0, 'a message being read is not cut off by a sound that is over');
    open(); gate = null;
    assert.equal(await speech, true);
});

test('a connection that has to hear (a recording) is not deafened', async () => {
    const asked = [];
    _setSpeechDepsForTests({
        getGuildConnection: () => ({ joinConfig: { selfDeaf: false } }),
        acquireVoice: async (_c, _ch, options) => { asked.push(options.selfDeaf); return { connection: { id: 'conn' }, created: false }; },
    });
    assert.equal(await playFileInVoice({ client: guild.client, guild, channel, file: '/nonexistent/one.ogg' }).started, true);
    assert.equal(await speakTextInVoice({ client: guild.client, guild, channel, text: 'c', voice: 'ryan' }), true);
    assert.deepEqual(asked, [false, false]);
});

test('chat is not read aloud while a music quiz plays its songs, and again after it', async (t) => {
    const before = pool.execute;
    t.after(() => { pool.execute = before; });
    pool.execute = async (sql) => (/FROM voice_reader_config/.test(sql) ? [[{ guild_id: 'g-quiz', enabled: 1 }]] : [[], []]);
    setCommandCheckForTests(async () => false);
    const room = { id: 'vc-quiz', isVoiceBased: () => true };
    const message = { id: 'm1', content: 'hey jude', channel: room, author: { id: 'u1', username: 'maple', bot: false }, client: guild.client,
        guild: { id: 'g-quiz', client: guild.client, channels: { cache: new Map() }, members: { cache: new Map() } }, member: { voice: { channel: room }, roles: { cache: new Map() } } };
    quietReader('g-quiz', true);
    await handleReaderMessage(message);
    assert.equal(_readerStateForTests('g-quiz').lastQueued, null);
    quietReader('g-quiz', false);
    await handleReaderMessage(message);
    assert.equal(_readerStateForTests('g-quiz').lastQueued, 'u1', 'taken in to be read');
});
