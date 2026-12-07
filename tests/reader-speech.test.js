import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
    speakTextInVoice, pendingSpeech, isMusicBusy, skipReader,
    _setSpeechDepsForTests, _resetReaderForTests,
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
