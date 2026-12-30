/*
 * The soundboard (core/soundboard-manager.js, /soundboard, the panel's buttons, the Soundboard page): stop ends a clip and
 * never the music, nobody replaces somebody else's clip, and a server can choose who plays and uploads. And spoken text
 * (/tools tts speak), which goes over the music the same way. Fakes only: no audio, no files, no network.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { dialogStandIn } from './fixtures/dialog.js';

// linkedom is not a direct dependency (it comes with rettiwt-api): without it the page test is skipped, never failed.
let parseHTML = null;
try { ({ parseHTML } = await import('linkedom')); } catch { /* skipped below */ }

const pool = (await import('../utils/db.js')).default;
const { invalidateGuild } = await import('../core/feature-config.js');
const sb = await import('../core/soundboard-manager.js');
const { default: command } = await import('../commands/music/soundboard.js');
const { handleSoundboardPlay } = await import('../interactions/buttons/soundboard_play.js');
const { isClip } = await import('../core/voice-clips.js');
const { invalidateMusicConfigCache } = await import('../utils/music_helpers.js');
const { speakInVoice } = await import('../commands/tools/tools-tts-handler.js');
const GUILD = '200000000000000001', ROOM = '300000000000000001', PLAYERS = '400000000000000001', UPLOADERS = '400000000000000002';
const ROBIN = '100000000000000001', SAM = '100000000000000002';
const FILE = fileURLToPath(import.meta.url);   // any file that exists: it is never read as audio here

let settings, clip, music;
pool.execute = async (q, p) => {
    if (/FROM music_config/.test(q)) return [[{ guild_id: GUILD, enabled: 1, ...music }]];
    if (/FROM guild_feature_config/.test(q)) { if (settings instanceof Error) throw settings; return [settings ? [{ config: JSON.stringify(settings) }] : []]; }
    if (/FROM vc_sound_files WHERE id = \?/.test(q)) return [[{ ...clip, id: 7 }]];
    if (/FROM vc_sound_files WHERE guild_id = \? AND name = \?/.test(q)) return [p[1] === clip.name ? [{ ...clip }] : []];
    return [{ affectedRows: 1 }];
};
test.beforeEach(() => { settings = null; clip = { name: 'airhorn', guild_id: GUILD, added_by: ROBIN, file_path: FILE }; music = {}; invalidateGuild(GUILD); invalidateMusicConfigCache(GUILD); });

const guild = { id: GUILD, roles: { cache: new Map([[PLAYERS, {}], [UPLOADERS, {}]]) }, members: { me: {} }, voiceStates: { cache: new Map([[SAM, { channelId: ROOM }], [ROBIN, { channelId: ROOM }]]) } };
const room = { id: ROOM, name: 'lounge', guild, permissionsFor: () => ({ has: () => true }), toString: () => `<#${ROOM}>` };
const member = (id, { roles = [], manager = false } = {}) => ({ id, guild, roles: { cache: new Map(roles.map((r) => [r, {}])) }, permissions: { has: () => manager }, voice: { channel: room } });

/** A player with or without a song; clips run on fake audio players the test can end. */
function world({ song = null } = {}) {
    const did = [], clipPlayers = [];
    let paused = false;
    const musicPlayer = { music: true };
    const queue = {
        guild, channel: room, currentTrack: song, tracks: { size: 0 }, isPlaying: () => !!queue.currentTrack,
        delete: () => { did.push('music ended'); },
        node: { isPaused: () => paused, setPaused: (v) => { paused = v; did.push(v ? 'music paused' : 'music goes on'); }, skip: () => { did.push('track ended'); queue.currentTrack = null; return true; } },
        dispatcher: { audioPlayer: musicPlayer, voiceConnection: { subscribe: (p) => { did.push(p.music ? 'music back' : 'clip on'); return { unsubscribe() {} }; } } },
    };
    sb._setAudioForTests({
        createAudioResource: (stream) => { stream.on('error', () => {}); stream.destroy(); return { volume: { setVolume() {} } }; },
        createAudioPlayer: () => {
            const p = new EventEmitter();
            const go = (status) => p.emit('stateChange', {}, { status });
            Object.assign(p, { play: () => setImmediate(go, 'playing'), stop: () => {}, end: () => go('idle') });   // "playing" comes a moment later, as in discord-voip
            clipPlayers.push(p);
            return p;
        },
    });
    const player = { nodes: { get: () => (queue.currentTrack ? queue : null) }, play: async (_c, file) => { queue.currentTrack = { url: file }; did.push('clip as track'); return { track: queue.currentTrack }; } };
    return { did, queue, clipPlayers, client: { player } };
}
test.after(() => sb._setAudioForTests(null));

async function run(w, sub, who = member(SAM), options = {}) {
    const replies = [];
    const say = async (m) => { replies.push(typeof m === 'string' ? m : m.content); };
    await command.execute({
        guildId: GUILD, guild, member: who, memberPermissions: who.permissions, user: { id: who.id }, client: w.client, reply: say, editReply: say, deferReply: async () => {},
        options: { getSubcommand: () => sub, getString: (k) => options[k] ?? null, getInteger: () => null, getAttachment: () => options.file ?? null },
    });
    return replies.at(-1);
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test('/soundboard stop leaves the music alone, whoever asks', async () => {
    const w = world({ song: { title: 'a song' } });
    assert.equal(await run(w, 'stop'), 'No clip is playing. `/music stop` ends the music.');
    assert.deepEqual(w.did, []);
    assert.equal(await run(world(), 'stop'), 'No clip is playing.');
});

test('/soundboard stop ends a clip that plays on its own', async () => {
    const w = world();
    await run(w, 'play', member(SAM), { sound: 'airhorn' });
    assert.equal(await run(w, 'stop'), '⏹️ Stopped the clip.');
    assert.deepEqual(w.did, ['clip as track', 'track ended']);
});

test('/soundboard stop during a clip over the music: the clip ends and the song goes on', async () => {
    const w = world({ song: { title: 'a song' } });
    const playing = run(w, 'play', member(SAM), { sound: 'airhorn' });
    await tick();
    assert.deepEqual(w.did, ['music paused', 'clip on']);
    assert.equal(await run(w, 'stop'), '⏹️ Stopped the clip.');
    assert.match(await playing, /over the music/);
    assert.deepEqual(w.did, ['music paused', 'clip on', 'music back', 'music goes on']);
    assert.match(await run(w, 'stop'), /No clip is playing/);
});

test('a second clip over the music ends the first, and the song goes on after it', async () => {
    const w = world({ song: { title: 'a song' } });
    const first = run(w, 'play', member(SAM), { sound: 'airhorn' });
    await tick();
    const second = run(w, 'play', member(ROBIN), { sound: 'airhorn' });
    await first; await tick();
    assert.deepEqual(w.did.slice(-2), ['music paused', 'clip on'], 'the second one is on');
    w.clipPlayers[1].end();
    await second;
    assert.deepEqual(w.did.slice(-2), ['music back', 'music goes on']);
    assert.equal(w.queue.node.isPaused(), false);
});

test('who may play and upload: everybody until roles are chosen; managers always', async () => {
    const may = async (who, action) => (await sb.soundboardRefusal(who, action)) === null;
    assert.deepEqual([await may(member(SAM), 'play'), await may(member(SAM), 'upload')], [true, true]);
    settings = { play_role_ids: JSON.stringify([PLAYERS]), upload_role_ids: [UPLOADERS] }; invalidateGuild(GUILD);
    assert.equal(await sb.soundboardRefusal(member(SAM), 'play'), `Only <@&${PLAYERS}>, members with Manage Server can play clips here.`);
    assert.equal(await may(member(SAM, { roles: [PLAYERS] }), 'play'), true);
    assert.equal(await may(member(SAM, { roles: [PLAYERS] }), 'upload'), false);
    assert.equal(await may(member(SAM, { manager: true }), 'upload'), true);
    settings = { play_role_ids: ['400000000000000009'] }; invalidateGuild(GUILD);
    assert.equal(await sb.soundboardRefusal(member(SAM), 'play'), 'Only members with Manage Server can play clips here.', 'the chosen role was deleted: still limited');
    settings = new Error('ECONNRESET'); invalidateGuild(GUILD);
    assert.match(await sb.soundboardRefusal(member(SAM), 'play'), /Could not check/);
});

test('the command and the panel button both ask', async () => {
    settings = { play_role_ids: [PLAYERS], upload_role_ids: [UPLOADERS] };
    const w = world();
    for (const sub of ['play', 'panel', 'upload']) assert.match(await run(w, sub, member(SAM), { sound: 'airhorn', name: 'x' }), /^Only <@&/, sub);
    const replies = [];
    await handleSoundboardPlay({ customId: 'sb_play:7', guildId: GUILD, guild, member: member(SAM), client: w.client, reply: async (m) => { replies.push(m); }, deferReply: async () => {}, editReply: async () => {} });
    assert.match(replies[0].content, new RegExp(`Only <@&${PLAYERS}>`));
    assert.deepEqual(replies[0].allowedMentions, { parse: [] });
    assert.deepEqual(w.did, []);
});

test('in a direct message there is no soundboard', async () => {
    const replies = [];
    await command.execute({ guildId: null, guild: null, member: null, user: { id: SAM }, options: { getSubcommand: () => 'play', getString: () => 'airhorn' }, reply: async (m) => { replies.push(m.content); } });
    assert.match(replies[0], /Use this in a server/);
});

test('upload under a name that is taken: only the person who added it, or a manager, may replace it', async () => {
    const [mkdir, fetchBefore] = [fs.mkdirSync, globalThis.fetch];
    let asked = 0;
    fs.mkdirSync = () => {}; globalThis.fetch = async () => { asked++; return { ok: false, status: 404 }; };   // stops right after the check
    const file = { name: 'clip.mp3', size: 1000, url: 'https://cdn.example/clip.mp3' };
    try {
        assert.match(await run(world(), 'upload', member(SAM), { name: 'Airhorn', file }), /There is already a sound called \*\*airhorn\*\*, added by someone else\. Choose another name\./);
        assert.equal(asked, 0, 'nothing was downloaded or written');
        for (const who of [member(ROBIN), member(SAM, { manager: true })]) assert.match(await run(world(), 'upload', who, { name: 'airhorn', file }), /HTTP 404/);
        assert.match(await run(world(), 'upload', member(SAM), { name: 'another', file }), /HTTP 404/);
    } finally { fs.mkdirSync = mkdir; globalThis.fetch = fetchBefore; }
});

/** /tools tts speak with a finished audio file, by somebody in `room` or in `channel`. */
async function say(w, who = member(SAM), channel = room) {
    const replies = [];
    const voiceInfo = { flag: '', name: 'amy', locale: 'en_US', quality: 'medium', gender: 'female', description: 'Amy' };
    const done = speakInVoice({ client: w.client, guild, member: who, channelId: 'c', deferred: true, editReply: async (m) => { replies.push(m); } }, channel, FILE, voiceInfo, 'hello');
    await tick();
    return { replies, done };
}

test('spoken text over music: the song is paused, the text is heard at once, and the song goes on', async () => {
    const w = world({ song: { title: 'a song' } });
    const { replies, done } = await say(w);
    assert.match(replies[0].content, /Playing TTS in lounge/);
    assert.deepEqual(w.did, ['music paused', 'clip on'], 'not put behind the queue');
    w.clipPlayers[0].end();
    await done;
    assert.deepEqual(w.did.slice(-2), ['music back', 'music goes on']);
    assert.equal(replies.length, 1);
});

test('spoken text without music plays by itself, and is not taken for a song', async () => {
    const w = world();
    await (await say(w)).done;
    assert.deepEqual(w.did, ['clip as track']);
    assert.equal(isClip(w.queue.currentTrack), true);
});

test('spoken text that cannot be heard: the file and the reason, and the music is not touched', async () => {
    music = { dj_role_id: PLAYERS }; invalidateMusicConfigCache(GUILD);
    const w = world({ song: { title: 'a song' } });
    const guest = await say(w);
    await guest.done;
    assert.equal(guest.replies[0].files.length, 1);
    assert.match(guest.replies[0].content, /speaking over it needs the DJ role here, so this is the audio file/);
    assert.deepEqual(w.did, []);
    const dj = await say(w, member(SAM, { roles: [PLAYERS] }));
    assert.deepEqual(w.did, ['music paused', 'clip on']);
    w.clipPlayers[0].end(); await dj.done;

    const elsewhere = world({ song: { title: 'a song' } });
    const far = await say(elsewhere, member(SAM, { roles: [PLAYERS] }), { ...room, id: '300000000000000007' });
    await far.done;
    assert.match(far.replies.at(-1).content, /music in another voice channel right now.*This is the audio file/);
    assert.equal(far.replies.at(-1).files.length, 1);
    assert.deepEqual(elsewhere.did, []);
});

(parseHTML ? test : test.skip)('the page: shows the saved roles, saves what is chosen, and cannot save before it knows them', async () => {
    const views = path.join(path.dirname(FILE), '..', 'dashboard', 'views');
    const html = await createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/soundboard.ejs'),
        { guild: { id: GUILD }, roles: [{ id: PLAYERS, name: 'Players' }, { id: UPLOADERS, name: 'Uploaders' }] });
    const open = async (answer) => {
        const { document, Event } = parseHTML(`<!doctype html><html><body>${html.replace(/<script>[\s\S]*?<\/script>/g, '')}</body></html>`);
        for (const o of document.querySelectorAll('option')) { let on = false; Object.defineProperty(o, 'selected', { get: () => on, set: (v) => { on = !!v; } }); }
        for (const s of document.querySelectorAll('select')) Object.defineProperty(s, 'options', { get: () => [...s.querySelectorAll('option')] });
        const sent = [];
        const fetch = async (url, init = {}) => {
            if (!/feature-config\/soundboard$/.test(url)) return { ok: true, json: async () => ({ sounds: [] }) };
            if (init.method === 'PUT') { sent.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ success: true }) }; }
            return answer;
        };
        const page = vm.createContext({ document, window: { addEventListener() {}, dispatchEvent() {} }, Event, CustomEvent: class {}, fetch, FormData: class {}, Audio: class {}, CFDialog: dialogStandIn() });
        for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(script, page);   // the upload form brings its own
        await tick();
        return { $: (id) => document.getElementById(id), sent, chosen: (id) => [...document.getElementById(id).querySelectorAll('option')].filter((o) => o.selected).map((o) => o.value) };
    };
    const p = await open({ ok: true, json: async () => ({ config: { play_role_ids: JSON.stringify([PLAYERS]), upload_role_ids: null } }) });
    assert.deepEqual([p.chosen('sb-play-roles'), p.chosen('sb-upload-roles'), p.$('sb-access-save').disabled], [[PLAYERS], [], false]);
    p.$('sb-upload-roles').querySelectorAll('option')[1].selected = true;
    p.$('sb-access-save').click();
    await tick();
    assert.deepEqual(p.sent, [{ play_role_ids: [PLAYERS], upload_role_ids: [UPLOADERS] }]);
    assert.equal(p.$('sb-access-status').textContent, 'Saved.');

    const broken = await open({ ok: false, json: async () => ({ error: 'x' }) });
    assert.match(broken.$('sb-access-status').textContent, /Could not load/);
    assert.equal(broken.$('sb-access-save').disabled, true);
});
