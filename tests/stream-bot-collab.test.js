import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sharedPartners, titleMentions, collabPartners, collabValues } from '../core/stream-bot/collab/logic.js';
import { attachCollab } from '../core/stream-bot/collab/index.js';
import { createRenderer } from '../core/stream-bot/render.js';
import { normaliseExtraTwitch } from '../core/stream-bot/extras/events.js';

/*
 * Collab partners (2026-12-14, Maple: tell chat who I'm collabing with, found by itself): Twitch Shared Chat and the @names in the
 * title, without her own channel. The event shapes are the real ones from her 2026-12-12 stream. Fake pool, store and stream info.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const begin = { type: 'shared_chat.begin', metadata: JSON.stringify({ host: 'Fern_Ishikawa', channels: ['Fern_Ishikawa', 'mapletide18'], sessionId: 'e1c0' }) };
const P = (name, login = name) => ({ name, login });
const end = { type: 'shared_chat.end', metadata: JSON.stringify({ host: 'Fern_Ishikawa', channels: [], sessionId: 'e1c0' }) };

test('shared chat: a begin or update lists the channels; an end or nothing means none', () => {
    assert.deepEqual(sharedPartners(begin), [P('Fern_Ishikawa'), P('mapletide18')], 'stored before logins: a name that is a login stands in');
    assert.deepEqual(sharedPartners({ type: 'shared_chat.update', metadata: { channels: ['A_b', 'C'] } }), [P('A_b'), P('C', '')]);
    assert.deepEqual(sharedPartners({ type: 'shared_chat.update', metadata: { channels: ['悠', 'Bo_b'], logins: ['yuu_jp', ''] } }), [P('悠', 'yuu_jp'), P('Bo_b')]);
    assert.deepEqual(sharedPartners(end), []);
    assert.deepEqual(sharedPartners(null), []);
    assert.deepEqual(sharedPartners({ type: 'shared_chat.begin', metadata: '{bad json' }), []);
});

test('title @names: whole names only, not e-mails or links, in order', () => {
    assert.deepEqual(titleMentions('A V-mon and Bunny play REPO w/ @Fern_Ishikawa & @hazelwren!! | [18+] #MapleFam !lurk'), ['Fern_Ishikawa', 'hazelwren']);
    assert.deepEqual(titleMentions('mail me@example.com, twitter.com/@someone, @ab (too short), @@x'), []);
    assert.deepEqual(titleMentions("It's Super V-mon Sunshine!! | Super Mario Sunshine Live"), []);
});

test('partners: both lists, her own channels left out, each name once', () => {
    const p = collabPartners({ shared: ['Fern_Ishikawa', 'mapletide18'], mentioned: ['fern_ishikawa', 'Hazelwren', 'mapletide18'], own: ['mapletide18', 'mapletide18'] });
    assert.deepEqual(p, [P('Fern_Ishikawa'), P('Hazelwren')]);
    assert.deepEqual(collabValues(p, { streamer: 'mapletide18' }), {
        'collab.names': 'Fern_Ishikawa and Hazelwren', 'collab.links': 'https://twitch.tv/fern_ishikawa https://twitch.tv/hazelwren', 'collab.count': '2',
        'collab.channels': 'Fern_Ishikawa: https://twitch.tv/fern_ishikawa and Hazelwren: https://twitch.tv/hazelwren',
        'collab.text': 'mapletide18 is playing with Fern_Ishikawa: https://twitch.tv/fern_ishikawa and Hazelwren: https://twitch.tv/hazelwren',
    });
    // Her real 2026-12-19 Shared Chat: each streamer's name with their own link.
    assert.equal(collabValues([P('Otterglen'), P('DJ_Bramble')], { streamer: 'mapletide18' })['collab.text'],
        'mapletide18 is playing with Otterglen: https://twitch.tv/otterglen and DJ_Bramble: https://twitch.tv/dj_bramble');
    // Her own channel under another display name is still left out, by its login; a display name and its login count once.
    assert.deepEqual(collabPartners({ shared: [P('悠', 'mapletide18'), P('悠', 'yuu_jp')], mentioned: ['YUU_JP'], own: ['mapletide18'] }), [P('悠', 'yuu_jp')]);
    assert.equal(collabValues([], { streamer: 'mapletide18' })['collab.text'], "mapletide18 isn't in a collab right now.");
    assert.equal(collabValues(['A', 'B', 'C'])['collab.names'], 'A, B and C');
    assert.equal(collabValues(['悠'])['collab.links'], '', 'no link for a display name that is not a login');
    assert.equal(collabValues(['悠'])['collab.text'], 'The streamer is playing with 悠', 'the name alone when there is no login');
    assert.equal(collabValues([P('悠', 'yuu_jp'), 'Bo_b'])['collab.channels'], '悠: https://twitch.tv/yuu_jp and Bo_b: https://twitch.tv/bo_b');
});

test('in an automation text: {collab.text} from the stored shared chat and the live title; offline means nobody', async () => {
    let last = begin;
    let info = { live: true, title: 'REPO with @Hazelwren' };
    const queries = [];
    const pool = { async query(sql, params) { queries.push(params); return [[last].filter(Boolean)]; } };
    const box = { pool, store: { listChannels: async () => [{ platform: 'twitch', login: 'mapletide18', display_name: 'mapletide18' }] }, io: { streamInfo: async () => info } };
    const { valuesFor } = await attachCollab(box, { pool });
    assert.equal((await valuesFor(1637, {}))['collab.text'], 'mapletide18 is playing with Fern_Ishikawa: https://twitch.tv/fern_ishikawa and Hazelwren: https://twitch.tv/hazelwren');
    assert.deepEqual(queries[0], [1637, 'shared_chat.begin', 'shared_chat.update', 'shared_chat.end']);
    last = end;
    assert.equal((await valuesFor(1637, {}))['collab.names'], 'Hazelwren', 'the shared chat ended; the title still names one');
    info = { live: false, title: 'REPO with @Hazelwren' };
    assert.equal((await valuesFor(1637, {}))['collab.count'], '0', 'offline: nobody');
    // Through the real template engine: the provider answers only when a text uses {collab.*}.
    info = { live: true, title: 'REPO with @Hazelwren' };
    const render = createRenderer({ variableStore: {} });
    const r = await render('!collab → {collab.text}', { ev: { platform: 'twitch', type: 'chat', user: { name: 'Viewer' } }, profileId: 1637 });
    assert.match(String(r), /mapletide18 is playing with Hazelwren: https:\/\/twitch\.tv\/hazelwren/);
    const r2 = await render('{collab.channels}', { ev: { platform: 'twitch', type: 'chat', user: { name: 'Viewer' } }, profileId: 1637 });
    assert.equal(String(r2), 'Hazelwren: https://twitch.tv/hazelwren');
});

test('a Shared Chat event keeps each channel login beside its name', () => {
    const ev = normaliseExtraTwitch('channel.shared_chat.begin', { broadcaster_user_id: '42', host_broadcaster_user_name: 'Otterglen', session_id: 's1',
        participants: [{ broadcaster_user_name: 'Otterglen', broadcaster_user_login: 'otterglen' }, { broadcaster_user_name: '悠', broadcaster_user_login: 'yuu_jp' }, { broadcaster_user_login: 'dj_bramble' }, {}] });
    assert.deepEqual(ev.metadata.channels, ['Otterglen', '悠', 'dj_bramble']);
    assert.deepEqual(ev.metadata.logins, ['otterglen', 'yuu_jp', 'dj_bramble']);
    assert.deepEqual(sharedPartners(ev), [P('Otterglen', 'otterglen'), P('悠', 'yuu_jp'), P('dj_bramble')]);
});

test('wired: attached in the stream bot after io exists', () => {
    const sb = fs.readFileSync(path.join(root, 'core/stream-bot/index.js'), 'utf8');
    assert.match(sb, /box\.collab = await attachCollab\(box\);/);
    assert.ok(sb.indexOf('box.collab = await attachCollab') > sb.indexOf('Object.assign(box, { io,'), 'after io and streamInfo are on the box');
});
