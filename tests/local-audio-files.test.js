import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Client, GatewayIntentBits } from 'discord.js';
import { BaseExtractor, Player } from 'discord-player';
import { LOCAL_FILE, LocalFileExtractor } from '../core/local-file-extractor.js';

/*
 * A file of this server plays only when our own code asks for it: what the AI DJ says. What a member types into /music play is a name or
 * a link, never a file (core/local-file-extractor.js). The real discord-player, without Discord and without sound.
 */

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'laf-'));
const recording = path.join(tmp, 'recording.ogg');
fs.writeFileSync(recording, 'a private conversation');
fs.mkdirSync(path.join(root, 'temp_audio'), { recursive: true });
const inProject = path.join(root, 'temp_audio', `laf-${process.pid}.wav`);
fs.writeFileSync(inProject, 'a clip in the folder of the bot');

const asked = [];
/** Stands for yt-dlp and Spotify: whatever nobody else wants. */
class TheRest extends BaseExtractor {
    static identifier = 'test.the-rest';
    async validate() { return true; }
    async handle(query) { asked.push(query); return this.createResponse(); }
}
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
const player = new Player(client, { skipFFmpeg: true });
test.before(async () => {
    await player.extractors.register(LocalFileExtractor, {});
    await player.extractors.register(TheRest, {});
});
test.after(async () => {
    await player.destroy().catch(() => null);
    await client.destroy();
    fs.unlinkSync(inProject);
    fs.rmSync(tmp, { recursive: true, force: true });
});
const local = () => player.extractors.get(LocalFileExtractor.identifier);

test('a path that a member types is looked up like any name, and plays nothing from this server', async () => {
    const typed = [recording, inProject, path.join(tmp, '..', path.basename(tmp), 'recording.ogg'), `file://${recording}`, `${LocalFileExtractor.identifier}:${recording}`];
    for (const text of typed) {
        asked.length = 0;
        const found = await player.search(text, {});
        assert.equal(found.hasTracks(), false, text);
        assert.equal(asked.length, 1, `${text} went on to the others`);
        for (const type of [undefined, 'arbitrary', 'autoSearch', 'youtubeSearch', 'file']) assert.equal(await local().validate(text, type), false);
        // discord-player hands a title over without asking first when a song cannot be played
        assert.deepEqual((await local().handle(text, { requestedBy: null })).tracks, []);
        await assert.rejects(local().stream({ url: text }), /File not found/);
    }
});

test('what our own code hands over is found and can start', async () => {
    const found = await player.search(inProject, { searchEngine: LOCAL_FILE });
    assert.equal(found.tracks.length, 1);
    const [track] = found.tracks;
    // discord-player asks again when the track starts
    assert.equal(await local().validate(track.url, track.queryType), true);
    const sound = await local().stream(track);
    assert.equal(Buffer.concat(await sound.toArray()).toString(), 'a clip in the folder of the bot');
    assert.equal((await player.search(path.join(tmp, 'gone.wav'), { searchEngine: LOCAL_FILE })).hasTracks(), false);
});

test('the AI DJ still gets a word in when a song is skipped', async () => {
    const gemini = require('../utils/gemini-api.cjs');
    const real = gemini.generatePassiveAggressiveCommentary;
    gemini.generatePassiveAggressiveCommentary = async () => 'That was my favourite.';
    const DJManager = require('../core/dj-manager.cjs').default;
    const dj = new DJManager({ player, user: null });
    const guild = { id: '100000000000000001' };
    dj.setCachedVoiceModel(guild.id, 'any');
    const banter = path.join(tmp, 'banter.wav');   // a file nobody has looked up yet: discord-player remembers what it found
    fs.writeFileSync(banter, 'spoken');
    dj.generatePiperAudio = async () => banter;
    const inserted = [];
    let skipped = 0;
    try {
        await dj.handleDJSkip({ guild, metadata: { djMode: true }, insertTrack: (t, at) => inserted.push([t.url, t.title, at]), node: { skip: () => { skipped++; } } }, { title: 'x' }, null);
    } finally { gemini.generatePassiveAggressiveCommentary = real; }
    assert.deepEqual(inserted, [[banter, 'DJ Skip Comment', 0]]);
    assert.equal(skipped, 1);
});

test('the other two places where the DJ speaks name the extractor as well', () => {
    const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
    assert.ok(read('events/interactionCreate.js').includes(`...(firstPlayUrl === commentaryPath ? { searchEngine: '${LOCAL_FILE}' } : {})`));
    const searches = read('core/dj-manager.cjs').split('player.search(audioFilePath, {').slice(1);
    assert.equal(searches.length, 2);
    for (const after of searches) assert.ok(after.trimStart().startsWith(`searchEngine: '${LOCAL_FILE}'`));
});
