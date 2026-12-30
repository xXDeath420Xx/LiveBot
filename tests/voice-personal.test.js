/*
 * A voice made from a real person speaks only where that person allowed it (core/voice-clone/personal-voices.js), on every
 * path that turns text into speech: /tools tts and previews (utils/piper-tts.cjs), the chat reader (utils/piper-worker.js),
 * the AI DJ (core/dj-manager.cjs), and every clip carries its mark. Piper and ffmpeg are small stand-ins that say which
 * model they were asked for; the voices are made-up files in a temp folder.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-voice-'));
const models = path.join(tmp, 'models');
const spokenLog = path.join(tmp, 'spoken.log');
const OWNER = '100000000000000001';
const OTHER = '100000000000000002';
const HOME = { id: '200000000000000001', ownerId: OWNER, members: { cache: new Map(), fetch: async () => null } };
const ELSEWHERE = { id: '200000000000000002', ownerId: '100000000000000009', members: { cache: new Map(), fetch: async () => null } };
const LISTED = { id: '200000000000000003', ownerId: '100000000000000009', members: { cache: new Map(), fetch: async () => null } };

function model(locale, name, quality, config = {}) {
    const dir = path.join(models, locale, name, quality);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${locale}-${name}-${quality}.onnx`);
    fs.writeFileSync(file, 'model');
    fs.writeFileSync(`${file}.json`, JSON.stringify(config));
    return file;
}
model('en_US', 'ryan', 'high');
model('en_US', 'amy', 'medium');
const personalModel = model('en_GB', 'sample', 'medium', { certifried: { ownerId: OWNER, gender: 'male' } });

// Piper: the per-phrase form (-m, -f), the long-lived form (--json-input) and the DJ's raw form (--model, --output-raw).
const script = (name, body) => {
    const file = path.join(tmp, name);
    fs.writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o755 });
    return file;
};
process.env.PIPER_PATH = script('piper', `
const fs = require('fs');
const a = process.argv.slice(2);
const at = (k) => a[a.indexOf(k) + 1];
const model = a.includes('-m') ? at('-m') : at('--model');
const wav = (f) => { const b = Buffer.alloc(44 + 200); b.write('RIFF', 0); b.writeUInt32LE(236, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(22050, 24); b.writeUInt32LE(44100, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(200, 40); fs.writeFileSync(f, b); };
const said = (text) => fs.appendFileSync(${JSON.stringify(spokenLog)}, require('path').basename(model) + '|' + text + '\\n');
let buf = '';
process.stdin.on('data', (d) => {
    buf += d;
    if (!a.includes('--json-input')) return;
    let nl;
    while ((nl = buf.indexOf('\\n')) !== -1) { const j = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1); said(j.text); wav(j.output_file); process.stdout.write(j.output_file + '\\n'); }
});
process.stdin.on('end', () => {
    if (a.includes('--json-input')) return;
    said(buf);
    if (a.includes('-f')) wav(at('-f')); else process.stdout.write(Buffer.alloc(200));
});
`);
process.env.FFMPEG_PATH = script('ffmpeg', `
process.stdin.on('data', () => {});
process.stdin.on('end', () => { require('fs').writeFileSync(process.argv[process.argv.length - 1], 'wav'); });
`);
process.env.PIPER_MODEL_DIR = models;
delete process.env.PIPER_DEFAULT_MODEL;

const pool = (await import('../utils/db.js')).default;
pool.execute = async () => [[], []];
pool.query = async () => [[], []];

const tts = await import('../utils/piper-tts.js');
tts._setModelsDirForTests(models);
const worker = await import('../utils/piper-worker.js');
const pv = await import('../core/voice-clone/personal-voices.js');
const { PLACES } = pv;
const DJManager = createRequire(import.meta.url)('../core/dj-manager.cjs').default;

const spoken = () => (fs.existsSync(spokenLog) ? fs.readFileSync(spokenLog, 'utf8').trim().split('\n').filter(Boolean) : []);
const lastModel = () => spoken().at(-1)?.split('|')[0];
const SAMPLE = 'en_GB-sample-medium.onnx', RYAN = 'en_US-ryan-high.onnx', AMY = 'en_US-amy-medium.onnx';
const MARK = Buffer.from('MARKED');

let record, marked, markError, used;
test.beforeEach(() => {
    fs.rmSync(spokenLog, { force: true });
    record = { voiceId: 'v1', ownerUserId: OWNER, status: 'active', viewerText: false, iSaid: true, wmId: 77, readerGuilds: [LISTED.id] };
    marked = []; markError = null; used = 0;
    pv._setPersonalVoiceDepsForTests({
        rules: async () => record,
        watermark: async (wav, wmId) => { if (markError) throw markError; marked.push(wmId); return Buffer.concat([wav, MARK]); },
        noteUse: async () => { used++; },
    });
});
test.after(() => { worker.stopAllPiperWorkers(); fs.rmSync(tmp, { recursive: true, force: true }); });

const isMarked = (file) => fs.readFileSync(file).subarray(-MARK.length).equals(MARK);
const reader = (speakerId, guild) => ({ place: PLACES.CHAT_READER, speakerId, guild });

test('/tools tts: only the person themselves gets their voice, marked; everyone else gets an ordinary one', async () => {
    const theirs = await tts.synthesizeDetailed('hello', 'sample', { where: { place: PLACES.COMMAND, speakerId: OTHER, guild: HOME } });
    assert.equal(lastModel(), RYAN, 'also in the person\'s own server');
    assert.equal(theirs.voice, 'ryan');
    assert.ok(theirs.refused);
    assert.deepEqual(marked, []);

    record = { ...record, viewerText: true };
    await tts.synthesizeDetailed('hello', 'sample', { where: { place: PLACES.COMMAND, speakerId: OTHER, guild: HOME } });
    assert.equal(lastModel(), RYAN, 'reading other people\'s messages in the reader is not a sound file of any text');

    const own = await tts.synthesizeDetailed('hello', 'sample', { where: { place: PLACES.COMMAND, speakerId: OWNER, guild: ELSEWHERE } });
    assert.equal(lastModel(), SAMPLE);
    assert.equal(own.refused, null);
    assert.deepEqual(marked, [77]);
    assert.ok(isMarked(own.path), 'the file people get is the marked one');
    assert.equal(used, 1, 'its use is noted, so a voice in use is never deleted as idle');
});

test('a caller that does not say where the words are heard never gets a personal voice', async () => {
    await tts.synthesize('hello', 'sample');
    assert.equal(lastModel(), RYAN);
    await worker.synthesizeFast('hello', 'sample');
    assert.equal(lastModel(), RYAN);
    assert.equal((await tts.synthesizeDetailed('hello', 'amy')).refused, null, 'ordinary voices need nothing');
    assert.equal(lastModel(), AMY);
});

test('the chat reader: own messages anywhere; other people only with the opt-in, in the person\'s own or a listed server', async () => {
    const say = async (speakerId, guild) => {
        const file = await worker.synthesizeFast('hello', 'sample', { where: reader(speakerId, guild) });
        const was = { model: lastModel(), marked: isMarked(file) };
        fs.rmSync(file, { force: true });
        return was;
    };
    assert.deepEqual(await say(OWNER, ELSEWHERE), { model: SAMPLE, marked: true });
    assert.equal((await say(OTHER, HOME)).model, RYAN, 'off by default');
    assert.equal((await say(OTHER, LISTED)).model, RYAN, 'a listed server alone is not the opt-in');
    record = { ...record, viewerText: true };
    assert.deepEqual(await say(OTHER, HOME), { model: SAMPLE, marked: true });
    assert.deepEqual(await say(OTHER, LISTED), { model: SAMPLE, marked: true });
    assert.equal((await say(OTHER, ELSEWHERE)).model, RYAN);
    const managed = { ...ELSEWHERE, id: '200000000000000004', members: { cache: new Map([[OWNER, { permissions: { has: (p) => p === 'ManageGuild' } }]]) } };
    assert.equal((await say(OTHER, managed)).model, SAMPLE, 'a server the person manages');
    record = { ...record, status: 'suspended' };
    assert.equal((await say(OWNER, HOME)).model, RYAN, 'a suspended voice says nothing');
});

test('a clip that cannot be marked is never handed out: an ordinary voice says it, and is used for the next minute', async () => {
    markError = new Error('the voice service is not running');
    const out = await tts.synthesizeDetailed('hello', 'sample', { where: { place: PLACES.COMMAND, speakerId: OWNER } });
    assert.deepEqual(spoken().map((l) => l.split('|')[0]), [SAMPLE, RYAN]);
    assert.equal(out.voice, 'ryan');
    assert.ok(!isMarked(out.path));
    assert.equal(await pv.canSpeakNow('sample', reader(OWNER, HOME)), false, 'so the reader does not announce "I said" in another voice');
    markError = null;
    await tts.synthesizeDetailed('again', 'sample', { where: { place: PLACES.COMMAND, speakerId: OWNER } });
    assert.equal(lastModel(), RYAN, 'not tried again at once');

    const fast = await (async () => { pv._setPersonalVoiceDepsForTests({ watermark: async () => { throw new Error('gone'); } }); return worker.synthesizeFast('hey', 'sample', { where: reader(OWNER, HOME) }); })();
    assert.equal(lastModel(), RYAN);
    assert.ok(!isMarked(fast));
    record = { ...record, wmId: null };
    pv._setPersonalVoiceDepsForTests({});
    assert.equal(await pv.canSpeakNow('sample', reader(OWNER, HOME)), false, 'a voice without a mark number never speaks');
});

test('the AI DJ never speaks in a personal voice, by name or by model path', async () => {
    const dj = Object.create(DJManager.prototype);
    const out = path.join(tmp, 'dj.wav');
    await dj.generatePiperAudio('Next up', dj.getAllVoices().sample, out);
    assert.equal(lastModel(), AMY);
    await dj.generatePiperAudio('Next up', path.relative(models, personalModel), out);
    assert.equal(lastModel(), AMY);
    await dj.generatePiperAudio('Next up', 'en_US/ryan/high/en_US-ryan-high.onnx', out);
    assert.equal(lastModel(), RYAN, 'an ordinary choice is kept');
});

test('lists: nobody is offered somebody else\'s voice; a server that saved one sees it and is told what speaks instead', async () => {
    const names = (list) => list.map((v) => v.name);
    assert.ok(!names(tts.getAvailableVoices()).includes('sample'));
    assert.ok(!Object.values(tts.getVoicesByLanguage()).flat().some((v) => v.name === 'sample'));
    assert.ok(!tts.getVoiceOptions().flatMap((g) => g.voices).some((v) => v.value === 'sample'));
    assert.ok(!names(await pv.offeredVoices({ place: PLACES.COMMAND, speakerId: OTHER, guild: HOME })).includes('sample'));
    assert.ok(names(await pv.offeredVoices({ place: PLACES.COMMAND, speakerId: OWNER })).includes('sample'));

    const values = (groups) => groups.flatMap((g) => g.voices).map((v) => v.value);
    const there = { place: PLACES.CHAT_READER, guild: ELSEWHERE }, listed = { place: PLACES.CHAT_READER, guild: LISTED };
    assert.ok(!values(await pv.offeredVoiceGroups(listed)).includes('sample'));
    record = { ...record, viewerText: true };
    assert.ok(values(await pv.offeredVoiceGroups(listed)).includes('sample'), 'allowed here');
    assert.ok(!values(await pv.offeredVoiceGroups(there)).includes('sample'));
    assert.equal(values(await pv.offeredVoiceGroups(there, 'sample'))[0], 'sample', 'the saved one stays visible, so a save changes nothing by itself');

    assert.equal(await pv.savedVoiceNotice('sample', listed), null);
    assert.equal(await pv.savedVoiceNotice('ryan', there), null);
    assert.match((await pv.savedVoiceNotice('sample', there)).text, /not allowed it for other people in this server/);
    assert.match((await pv.savedVoiceNotice('sample', { place: PLACES.AI_DJ })).text, /Amy speaks instead/);
    assert.match((await pv.savedVoiceNotice('sample', { place: PLACES.COMMAND, guild: LISTED })).text, /Ryan speaks instead\. The chat reader may still read with it here/);
});

test('/tools tts speak and preview refuse somebody else\'s voice; the server default falls back', async () => {
    const { handleSpeak, handlePreview, handleAutocomplete } = await import('../commands/tools/tools-tts-handler.js');
    const run = async (handler, userId, options) => {
        const replies = [];
        await handler({
            user: { id: userId }, guild: HOME, guildId: HOME.id, channelId: 'c', member: { roles: { cache: new Map() } }, deferred: true, replied: false,
            options: { getString: (k) => options[k] ?? null, getBoolean: () => null, getFocused: () => ({ name: 'voice', value: 'sam' }) },
            deferReply: async () => {}, editReply: async (r) => { replies.push(r); }, reply: async (r) => { replies.push(r); }, respond: async (r) => { replies.push(r); },
        });
        return replies.at(-1);
    };
    assert.match((await run(handleSpeak, OTHER, { text: 'hi', voice: 'sample' })).content, /made from a member's own voice/);
    assert.match((await run(handlePreview, OTHER, { voice: 'sample' })).content, /made from a member's own voice/);
    assert.deepEqual(spoken(), [], 'nothing was synthesised');
    assert.deepEqual(await run(handleAutocomplete, OTHER, {}), []);
    assert.deepEqual((await run(handleAutocomplete, OWNER, {})).map((o) => o.value), ['sample']);

    const ttsConfig = await import('../core/tts-config.js');
    pool.execute = async (sql) => (/FROM tts_config/.test(sql) ? [[{ guild_id: HOME.id, enabled: 1, default_voice: 'sample' }], []] : [[], []]);
    ttsConfig.invalidate(HOME.id);
    await run(handleSpeak, OTHER, { text: 'hi' });
    assert.equal(lastModel(), RYAN, 'the server default is a personal voice: Ryan speaks');
    await run(handleSpeak, OWNER, { text: 'hi' });
    assert.equal(lastModel(), SAMPLE, 'its owner may still use it');
    pool.execute = async () => [[], []];
    ttsConfig.invalidate(HOME.id);
});

test('the settings pages refuse a personal voice the server may not use, but keep one that is already saved', async () => {
    const { saveFeatureConfig } = await import('../dashboard/routes/api/features/feature-config.js');
    const refused = await saveFeatureConfig(ELSEWHERE.id, 'voice-reader', { voice: 'sample' }, {});
    assert.equal(refused.status, 400);
    assert.match(refused.json.error, /made from a member's own voice/);
    const saved = '200000000000000005';   // a server that chose it before
    pool.execute = async (sql) => (/^\s*SELECT/i.test(sql) && /voice_reader_config/.test(sql) ? [[{ guild_id: saved, enabled: 1, voice: 'sample' }], []] : [{ affectedRows: 1 }, []]);
    pool.query = pool.execute;
    const same = await saveFeatureConfig(saved, 'voice-reader', { voice: 'sample', read_names: true }, {});
    assert.equal(same.status, 200, JSON.stringify(same.json));
});
