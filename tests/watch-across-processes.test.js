// /movie, /watch and the film panel in every process. The sessions and the picks live in the bot process (it serves
// /activity); the commands of a server with its own bot run in another one (pm2 cf-bots). Until 2026-12-29 both kept what the
// other needed in memory: a pick made there was lost, /movie stop found nothing, and the panel read a table nothing wrote.
import './fixtures/test-log-dir.js';
import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { receiveForTest } from '../core/cache-bus.js';
import { setIntent, takeIntent, _resetIntentsForTests, _setPublishForTest as intentPublish } from '../core/activities/intents.js';
import { setWatchSessions, requestWatch, liveSessions, waitForWatch, _setPublishForTest as watchPublish } from '../core/activities/watch/registry.js';
import { createWatchSessions } from '../core/activities/watch/sessions.js';
import { createWatchStore } from '../core/activities/watch/store.js';
import { launchWatchFromPicker, handleMovieActivity } from '../handlers/activities/launch.js';
import { handleCinemaButton, handleCinemaSeekModal } from '../handlers/cinema/panel.js';
import { TheaterPanel, panelPayload } from '../core/theater-panel.js';

const G = '100000000000000001', V1 = '100000000000000021', V2 = '100000000000000022';
const HOST = '100000000000000011', OTHER = '100000000000000012', MOD_ROLE = '100000000000000031';
const env = ['CF_PROCESS_ROLE', 'ACTIVITIES_ENABLED', 'ACTIVITY_APP_ID', 'ACTIVITY_CLIENT_SECRET', 'ACTIVITY_SESSION_SECRET'];
const saved = Object.fromEntries(env.map((k) => [k, process.env[k]]));
Object.assign(process.env, { ACTIVITIES_ENABLED: '1', ACTIVITY_APP_ID: '100000000000000900', ACTIVITY_CLIENT_SECRET: 'cs-test', ACTIVITY_SESSION_SECRET: 's'.repeat(43) });
const inProcess = (role) => { process.env.CF_PROCESS_ROLE = role; };
const arrives = (name, args) => receiveForTest(JSON.stringify({ o: 'another process', n: name, a: args }));
beforeEach(() => { inProcess('bot'); _resetIntentsForTests(); setWatchSessions(null); intentPublish(null); watchPublish(null); });
after(async () => {
    for (const k of env) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    setWatchSessions(null);
    await pool.end().catch(() => {});
});

/** The table activity_watch_sessions, enough of it for store.js to write and registry.js to read. */
function fakeTable() {
    const rows = new Map();
    let n = 0;
    return { rows, execute: async (sql, p) => {
        if (/^INSERT INTO activity_watch_sessions/.test(sql.trim())) {
            rows.set(p[0], { id: p[0], guild_id: p[2], channel_id: p[3], user_id: p[4], state_json: p[7], ended_at: p[8], n: ++n });
            return [{}];
        }
        assert.match(sql, /ended_at IS NULL/);
        return [[...rows.values()].filter((r) => r.guild_id === p[0] && !r.ended_at).sort((a, b) => b.n - a.n)];
    } };
}

/** The bot process: a real session manager with a film playing, saved in the table. */
async function filmPlaying({ queue = null, channelId = V1, hostId = HOST, table = fakeTable() } = {}) {
    const ITEM = (id, name) => ({ id, name, type: 'Movie', year: 2020, runtimeSec: 3600, mediaSourceId: id, audio: [], subtitles: [] });
    const watch = createWatchSessions({
        cfg: { watch: { maxSessions: 9, maxViewers: 9, maxBitrateKbps: 6000, idleEndSec: 120, hostHandoverSec: 60 } },
        media: { startPlayback: async () => ({ playSessionId: 'ps', path: '/videos/x/master.m3u8', runtimeSec: 3600, remux: true }), stopPlayback: async () => {} },
        store: createWatchStore({ pool: table }), logger: { info() {}, warn() {} },
        onAdvance: async (s, i) => { await watch.play(s, { item: ITEM(s.queue[i].itemId, s.queue[i].label), keepQueue: true, queueIndex: i }); },
    });
    const s = watch.open({ instanceId: `i-${channelId}`, guildId: G, channelId, user: { id: hostId, name: 'Ash' } });
    watch.join(s, { id: hostId, name: 'Ash' }, () => {});
    await watch.play(s, { item: ITEM('a'.repeat(32), 'Film One'), queue });
    const read = (g) => liveSessions(g, { db: table });
    await waitForWatch(G, (list) => list.some((x) => x.id === s.id && x.label), { read, everyMs: 100, tries: 30 });
    return { watch, s, table, read };
}

/** Another process asks, the bot process hears it on the bus. */
function throughTheBus(watch) {
    watchPublish((name, args) => {
        setImmediate(() => { setWatchSessions(watch); arrives(name, args); setWatchSessions(null); });
        return true;
    });
}
const wait = (read) => (g, done) => waitForWatch(g, done, { read, everyMs: 100, tries: 40 });
const member = ({ id = HOST, voice = V1, roles = [], manage = false } = {}) => ({ id, voice: { channelId: voice }, permissions: { has: () => manage }, roles: { cache: new Map(roles.map((r) => [r, {}])) } });
function interaction(m = member(), extra = {}) {
    const said = [];
    return { said, guildId: G, user: { id: m.id }, member: m, applicationId: '100000000000000777',
        reply: async (p) => { said.push(p); }, deferReply: async () => {}, editReply: async (p) => { said.push(p); },
        deferUpdate: async () => {}, followUp: async (p) => { said.push(p); }, showModal: async (p) => { said.push({ modal: p }); }, ...extra };
}

test('a film picked in a server with its own bot waits in the bot process', async () => {
    const sent = [];
    intentPublish((name, args) => { sent.push([name, args]); return true; });
    inProcess('worker');
    const ix = interaction(undefined, { member: { voice: { channel: { isVoiceBased: () => true } } } });
    await launchWatchFromPicker(ix, { itemId: 'a'.repeat(32), audioIndex: 2, queue: null, libraryId: null });
    assert.match(ix.said.at(-1).content, /Your pick is saved for 10 minutes/);
    assert.equal(takeIntent(G, HOST), null, 'nothing is kept in the process that cannot serve the Activity');
    assert.equal(sent.length, 1);

    inProcess('dashboard');
    arrives(...sent[0]);
    assert.equal(takeIntent(G, HOST), null, 'the dashboard processes do not serve it either');
    inProcess('bot');
    arrives(...sent[0]);
    const got = takeIntent(G, HOST);
    assert.deepEqual([got.kind, got.itemId, got.audioIndex], ['watch', 'a'.repeat(32), 2], 'the Activity finds the pick');
    assert.equal(takeIntent(G, HOST), null, 'once');
});

test('a pick that cannot be handed over is not called saved', async () => {
    intentPublish(() => false);
    inProcess('worker');
    assert.equal(setIntent(G, HOST, { kind: 'watch', itemId: 'a'.repeat(32) }), false);
    const ix = interaction(undefined, { member: { voice: { channel: { isVoiceBased: () => true } } } });
    await launchWatchFromPicker(ix, { itemId: 'a'.repeat(32), queue: null, libraryId: null });
    assert.match(ix.said.at(-1).content, /could not be saved, so choose the title again/);
    assert.doesNotMatch(ix.said.at(-1).content, /is saved|starts there/);
});

test('/movie status and queue in another process tell what is really playing', async () => {
    const queue = [{ itemId: 'a'.repeat(32), label: 'Film One' }, { itemId: 'b'.repeat(32), label: 'Film Two' }, { itemId: 'c'.repeat(32), label: 'Film_Three' }];
    const { read } = await filmPlaying({ queue });
    inProcess('worker');
    let ix = interaction();
    await handleMovieActivity(ix, 'status', {}, { read });
    assert.match(ix.said[0].content, new RegExp(`\\*\\*Film One \\(2020\\)\\*\\* in <#${V1}>: 1 watching$`));
    ix = interaction();
    await handleMovieActivity(ix, 'queue', {}, { read });
    assert.equal(ix.said[0].content, 'Playing **Film One (2020)**. Up next:\n1. Film Two\n2. Film\\_Three');
    ix = interaction();
    await handleMovieActivity(ix, 'status', {}, { read: async () => [] });
    assert.match(ix.said[0].content, /^Nothing is playing/);
    ix = interaction();
    await handleMovieActivity(ix, 'status', {}, { read: async () => { throw new Error('no database'); } });
    assert.match(ix.said[0].content, /could not be read/, 'a failed read is not "nothing is playing"');
});

test('/movie skip and stop in another process reach the session and say what happened', async () => {
    const queue = [{ itemId: 'a'.repeat(32), label: 'Film One' }, { itemId: 'b'.repeat(32), label: 'Film Two' }];
    const { watch, s, table, read } = await filmPlaying({ queue });
    throughTheBus(watch);
    inProcess('worker');
    let ix = interaction();
    await handleMovieActivity(ix, 'skip', {}, { read, wait: wait(read) });
    assert.equal(ix.said.at(-1).content, '⏭ Now playing **Film Two**.');
    assert.equal(s.media.itemId, 'b'.repeat(32));
    ix = interaction();
    await handleMovieActivity(ix, 'skip', {}, { read, wait: wait(read) });
    assert.match(ix.said.at(-1).content, /^Nothing is queued after/);

    ix = interaction(member({ id: OTHER }));
    await handleMovieActivity(ix, 'stop', {}, { read, wait: wait(read) });
    assert.equal(ix.said.at(-1).content, 'Only the host or a mod can stop Watch Together.');
    assert.equal(s.ended, false);
    ix = interaction(member({ id: OTHER, roles: [MOD_ROLE] }));
    await handleMovieActivity(ix, 'stop', { control_role_id: MOD_ROLE }, { read, wait: wait(read) });
    assert.equal(ix.said.at(-1).content, '⏹ Stopped Watch Together.');
    assert.equal(s.ended, true);
    assert.equal(table.rows.get(s.id).ended_at instanceof Date, true);
});

test('with the bus down or no answer, stop does not claim it worked', async () => {
    const { s, read } = await filmPlaying();
    inProcess('worker');
    watchPublish(() => false);
    let ix = interaction();
    await handleMovieActivity(ix, 'stop', {}, { read, wait: wait(read) });
    assert.match(ix.said.at(-1).content, /cannot be reached from here/);
    watchPublish(() => true); // published, but nobody carries it out
    ix = interaction();
    await handleMovieActivity(ix, 'stop', {}, { read, wait: (g, done) => waitForWatch(g, done, { read, everyMs: 5, tries: 2 }) });
    assert.match(ix.said.at(-1).content, /^Asked Watch Together to stop/);
    assert.equal(s.ended, false);
});

test('two films at once: skip acts on the one in your voice channel, or asks which', async () => {
    const table = fakeTable();
    const queue = [{ itemId: 'a'.repeat(32), label: 'Film One' }, { itemId: 'b'.repeat(32), label: 'Film Two' }];
    const one = await filmPlaying({ queue, table });
    const two = await filmPlaying({ queue, table, channelId: V2, hostId: OTHER });
    const asked = [];
    const run = async (m) => { const ix = interaction(m); await handleMovieActivity(ix, 'skip', {}, { read: one.read, request: (id, a) => { asked.push([id, a]); return true; }, wait: async () => [] }); return ix.said.at(-1).content; };
    await run(member({ manage: true, voice: V2 }));
    assert.deepEqual(asked, [[two.s.id, 'next']]);
    assert.match(await run(member({ manage: true, voice: null })), /^More than one film is playing/);
    assert.equal(asked.length, 1);
    await run(member({ voice: null }));
    assert.deepEqual(asked.at(-1), [one.s.id, 'next'], 'a host without other rights can only mean their own');
});

test('the bot process carries out only known requests, on its own sessions', async () => {
    const { watch, s } = await filmPlaying();
    setWatchSessions(watch);
    assert.equal(requestWatch(s.id, 'pause'), true);
    assert.equal(s.playback.paused, true);
    assert.equal(requestWatch(s.id, 'delete everything'), false);
    arrives('core/activities/watch/registry.js#request', ['no such session', 'stop', null]);
    arrives('core/activities/watch/registry.js#request', [s.id, 'constructor', null]);
    assert.equal(s.ended, false);
    assert.equal(requestWatch(s.id, 'seek', 90), true);
    assert.equal(s.playback.position, 90);
});

test('the film panel shows the film, and is edited only when something changes', async () => {
    const { watch, s, read } = await filmPlaying();
    const edits = [];
    const client = { user: { id: '100000000000000900' }, channels: { fetch: async () => null } };
    const panel = new TheaterPanel(client, G, { read });
    const message = { edit: async (p) => { edits.push(p); } };
    await panel.createPanel({ send: async (p) => { edits.push(p); return message; } });
    const shown = (p) => { const e = p.embeds[0].toJSON(); return `${e.title} | ${e.description} | ${(e.fields || []).map((f) => `${f.name}=${f.value}`).join(', ')}`; };
    assert.match(shown(edits[0]), new RegExp(`^Now playing: Film One \\(2020\\) \\| Playing\\. Ends at <t:\\d+:t>\\. \\| Channel=<#${V1}>, Host=<@${HOST}>, Watching=1$`));
    assert.deepEqual(edits[0].allowedMentions, { parse: [] }, 'the host is shown, not pinged');
    await panel.refresh();
    await panel.refresh();
    assert.equal(edits.length, 1, 'no edit while the film just plays on');
    await watch.control(s, { action: 'seek', position: 65 });
    await watch.control(s, { action: 'pause' });
    await waitForWatch(G, (list) => list[0].paused, { read, everyMs: 100, tries: 30 });
    await panel.refresh();
    assert.match(shown(edits[1]), /Paused at 1:05 of 1:00:00\./);
    await watch.end(s);
    await panel.refresh();
    assert.match(edits[2].embeds[0].toJSON().description, /^Nothing is playing right now/);
    assert.equal(edits.length, 3);
});

test('a panel that is gone, or that another bot posted, is left alone', async () => {
    const row = { execute: async () => [[{ channel_id: V1, message_id: '100000000000000041' }]] };
    const client = (author) => ({ user: { id: '1' }, channels: { fetch: async () => ({ messages: { fetch: async () => ({ author: { id: author }, edit: async () => { throw Object.assign(new Error('Unknown Message'), { code: 10008 }); } }) } }) } });
    const mine = new TheaterPanel(client('1'), G, { read: async () => [], db: row });
    await mine.refresh();
    assert.equal(mine.gone, true, 'deleted by hand: no further tries');
    const theirs = new TheaterPanel(client('2'), G, { read: async () => { throw new Error('not read'); }, db: row });
    await theirs.refresh();
    assert.equal(theirs.gone, true);
});

test('the panel buttons control the session, for the host and those allowed to', async () => {
    const queue = [{ itemId: 'a'.repeat(32), label: 'Film One' }, { itemId: 'b'.repeat(32), label: 'Film Two' }];
    const { watch, s, read } = await filmPlaying({ queue });
    throughTheBus(watch);
    inProcess('worker');
    const deps = { read, wait: wait(read), settings: async () => ({ control_role_id: MOD_ROLE }) };
    const press = async (customId, m = member()) => { const ix = interaction(m, { customId }); assert.equal(await handleCinemaButton(ix, deps), true); return ix.said; };

    assert.equal((await press('cinema_pause', member({ id: OTHER })))[0].content, 'Only the host or a mod can control playback.');
    assert.equal(s.playback.paused, false);
    let said = await press('cinema_pause');
    assert.equal(s.playback.paused, true);
    assert.match(said[0].embeds[0].toJSON().description, /^Paused at/, 'the panel is redrawn');
    await press('cinema_resume', member({ id: OTHER, roles: [MOD_ROLE] }));
    assert.equal(s.playback.paused, false);
    assert.ok((await press('cinema_seek'))[0].modal);
    const ix = interaction(member(), { customId: 'cinema_seek_modal', fields: { getTextInputValue: () => '0:20:00' } });
    await handleCinemaSeekModal(ix, deps);
    assert.equal(s.playback.position, 1200);
    said = await press('cinema_skip');
    assert.equal(s.media.itemId, 'b'.repeat(32));
    assert.equal(said[0].components[0].components.some((b) => b.data.custom_id === 'cinema_skip'), false, 'nothing left to skip to');
    await press('cinema_stop');
    assert.equal(s.ended, true);
    assert.equal((await press('cinema_pause'))[0].content, 'Nothing is playing in this server.');
});

test('the idle panel keeps its Browse menu and has no dead buttons', () => {
    const p = panelPayload(G, [{ id: 'x', label: null, queue: [], queueIndex: -1 }]);
    assert.deepEqual(p.components.map((r) => r.components.map((c) => c.data.custom_id)), [['theater_browse']]);
});
