import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sharedPartners, titleMentions, collabPartners, collabValues } from '../core/stream-bot/collab/logic.js';
import { attachCollab } from '../core/stream-bot/collab/index.js';
import { createRenderer } from '../core/stream-bot/render.js';

/*
 * Collab partners (2026-12-14, Member72: tell chat who I'm collabing with, found by itself): Twitch Shared Chat and the @names in the
 * title, without her own channel. The event shapes are the real ones from her 2026-12-12 stream. Fake pool, store and stream info.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const begin = { type: 'shared_chat.begin', metadata: JSON.stringify({ host: 'member36', channels: ['member36', 'member20'], sessionId: 'e1c0' }) };
const end = { type: 'shared_chat.end', metadata: JSON.stringify({ host: 'member36', channels: [], sessionId: 'e1c0' }) };

test('shared chat: a begin or update lists the channels; an end or nothing means none', () => {
    assert.deepEqual(sharedPartners(begin), ['member36', 'member20']);
    assert.deepEqual(sharedPartners({ type: 'shared_chat.update', metadata: { channels: ['A_b', 'C'] } }), ['A_b', 'C']);
    assert.deepEqual(sharedPartners(end), []);
    assert.deepEqual(sharedPartners(null), []);
    assert.deepEqual(sharedPartners({ type: 'shared_chat.begin', metadata: '{bad json' }), []);
});

test('title @names: whole names only, not e-mails or links, in order', () => {
    assert.deepEqual(titleMentions('A V-mon and Bunny play REPO w/ @member36 & @member48!! | [18+] #BearFam !lurk'), ['member36', 'member48']);
    assert.deepEqual(titleMentions('mail me@example.com, twitter.com/@someone, @ab (too short), @@x'), []);
    assert.deepEqual(titleMentions("It's Super V-mon Sunshine!! | Super Mario Sunshine Live"), []);
});

test('partners: both lists, her own channels left out, each name once', () => {
    const p = collabPartners({ shared: ['member36', 'member20'], mentioned: ['member36', 'member48', 'member20'], own: ['member20', 'member20'] });
    assert.deepEqual(p, ['member36', 'member48']);
    assert.deepEqual(collabValues(p, { streamer: 'member20' }), {
        'collab.names': 'member36 and member48', 'collab.links': 'twitch.tv/member36 twitch.tv/member48', 'collab.count': '2',
        'collab.text': 'member20 is playing with member36 and member48 · twitch.tv/member36 twitch.tv/member48',
    });
    assert.equal(collabValues([], { streamer: 'member20' })['collab.text'], "member20 isn't in a collab right now.");
    assert.equal(collabValues(['A', 'B', 'C'])['collab.names'], 'A, B and C');
    assert.equal(collabValues(['悠'])['collab.links'], '', 'no link for a display name that is not a login');
});

test('in an automation text: {collab.text} from the stored shared chat and the live title; offline means nobody', async () => {
    let last = begin;
    let info = { live: true, title: 'REPO with @member48' };
    const queries = [];
    const pool = { async query(sql, params) { queries.push(params); return [[last].filter(Boolean)]; } };
    const box = { pool, store: { listChannels: async () => [{ platform: 'twitch', login: 'member20', display_name: 'member20' }] }, io: { streamInfo: async () => info } };
    const { valuesFor } = await attachCollab(box, { pool });
    assert.equal((await valuesFor(1637, {}))['collab.text'], 'member20 is playing with member36 and member48 · twitch.tv/member36 twitch.tv/member48');
    assert.deepEqual(queries[0], [1637, 'shared_chat.begin', 'shared_chat.update', 'shared_chat.end']);
    last = end;
    assert.equal((await valuesFor(1637, {}))['collab.names'], 'member48', 'the shared chat ended; the title still names one');
    info = { live: false, title: 'REPO with @member48' };
    assert.equal((await valuesFor(1637, {}))['collab.count'], '0', 'offline: nobody');
    // Through the real template engine: the provider answers only when a text uses {collab.*}.
    info = { live: true, title: 'REPO with @member48' };
    const render = createRenderer({ variableStore: {} });
    const r = await render('!collab → {collab.text}', { ev: { platform: 'twitch', type: 'chat', user: { name: 'Viewer' } }, profileId: 1637 });
    assert.match(String(r), /member20 is playing with member48 · twitch\.tv\/member48/);
});

test('wired: attached in the stream bot after io exists', () => {
    const sb = fs.readFileSync(path.join(root, 'core/stream-bot/index.js'), 'utf8');
    assert.match(sb, /box\.collab = await attachCollab\(box\);/);
    assert.ok(sb.indexOf('box.collab = await attachCollab') > sb.indexOf('Object.assign(box, { io,'), 'after io and streamInfo are on the box');
});
