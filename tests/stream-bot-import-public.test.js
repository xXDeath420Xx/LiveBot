import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchPublicLists, PUBLIC_SOURCES } from '../core/stream-bot/import/public-lists.js';

/* Public command lists (Nightbot, StreamElements, Moobot) read without sign-in. Every request goes through a fake fetch. */

const NB_CH = 'https://api.nightbot.tv/1/channels/t/somestreamer';
const NB_CMD = 'https://api.nightbot.tv/1/commands';
const SE_CH = 'https://api.streamelements.com/kappa/v2/channels/somestreamer';
const SE_CMD = 'https://api.streamelements.com/kappa/v2/bot/commands/se1/public';
const MB = 'https://api.moo.bot/1/channel/public/commands/list?channel=123';

const CANNED = {
    [NB_CH]: { channel: { _id: 'nb1', providerId: '123' } },
    [NB_CMD]: { _total: 1, commands: [{ _id: 'c1', name: '!hi', message: 'hello', coolDown: 5, userLevel: 'everyone', count: 0 }] },
    [SE_CH]: { _id: 'se1' },
    [SE_CMD]: [{ _id: 'e1', command: 'hi', reply: 'hello', enabled: true }],
    [MB]: { _total: 1, list: [{ type: 'custom', identifier: '!hi', response: 'hello' }] },
};

function res(status, body, headers = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return { ok: status >= 200 && status < 300, status, headers: { get: (k) => headers[String(k).toLowerCase()] ?? null }, text: async () => text };
}

/** fake fetch: records url + headers, answers from `table` (value: body, a response, or a function). */
function fakeFetch(calls, table) {
    return async (url, opts = {}) => {
        calls.push({ url: String(url), headers: opts.headers || {} });
        const v = table[String(url)];
        if (typeof v === 'function') return v(opts);
        if (v && typeof v === 'object' && 'status' in v && 'text' in v) return v;
        if (v === undefined) return res(404, { message: 'nope' });
        return res(200, v);
    };
}

const urls = (calls) => calls.map((c) => c.url);

test('public lists: the exact URLs and the Nightbot-Channel header', async () => {
    const calls = [];
    const r = await fetchPublicLists({ login: 'somestreamer', twitchUserId: '123' }, { fetchImpl: fakeFetch(calls, CANNED) });
    const u = urls(calls);
    // the bots run in parallel: check the order inside each bot, and the full set
    assert.deepEqual([...u].sort(), [NB_CH, NB_CMD, SE_CH, SE_CMD, MB].sort());
    assert.ok(u.indexOf(NB_CH) < u.indexOf(NB_CMD));
    assert.ok(u.indexOf(SE_CH) < u.indexOf(SE_CMD));
    assert.equal(calls.find((c) => c.url === NB_CMD).headers['Nightbot-Channel'], 'nb1');
    for (const c of calls) assert.match(c.headers['User-Agent'], /^CertiFried command import/);
    assert.deepEqual(r.status, { nightbot: 'found', streamelements: 'found', moobot: 'found' });
    assert.equal(r.nightbot.commands[0].name, '!hi');
    assert.equal(r.streamelements[0].command, 'hi');
    assert.equal(r.moobot.list[0].identifier, '!hi');
    assert.deepEqual(PUBLIC_SOURCES, ['nightbot', 'streamelements', 'moobot']);
});

test('public lists: not found and unreachable are per bot', async () => {
    const calls = [];
    const table = { ...CANNED, [NB_CH]: res(404, { message: 'not found' }), [SE_CH]: () => new Promise(() => {}), [MB]: { _error: 'Could not find channel' } };
    const t0 = Date.now();
    const r = await fetchPublicLists({ login: 'somestreamer', twitchUserId: '123' }, { fetchImpl: fakeFetch(calls, table), timeoutMs: 50 });
    assert.ok(Date.now() - t0 < 2000, 'a hanging bot does not hold the others up');
    assert.deepEqual(r.status, { nightbot: 'not_found', streamelements: 'unreachable', moobot: 'not_found' });
    assert.equal(r.nightbot, null);
    assert.equal(r.streamelements, null);
    assert.equal(r.moobot, null);
});

test('public lists: the abort signal is passed so a real fetch is cancelled', async () => {
    let signal = null;
    const f = async (url, opts) => { signal = opts.signal; return new Promise(() => {}); };
    const r = await fetchPublicLists({ login: 'somestreamer', twitchUserId: '123' }, { fetchImpl: f, timeoutMs: 30 });
    assert.equal(signal.aborted, true);
    assert.deepEqual(r.status, { nightbot: 'unreachable', streamelements: 'unreachable', moobot: 'unreachable' });
});

test('public lists: empty lists, server errors, bad JSON and network errors', async () => {
    const calls = [];
    const table = {
        ...CANNED,
        [NB_CMD]: { _total: 0, commands: [] },
        [SE_CH]: res(500, 'oops'),
        [MB]: res(200, '<html>not json</html>'),
    };
    const r = await fetchPublicLists({ login: 'somestreamer', twitchUserId: '123' }, { fetchImpl: fakeFetch(calls, table) });
    assert.deepEqual(r.status, { nightbot: 'empty', streamelements: 'unreachable', moobot: 'unreachable' });
    const r2 = await fetchPublicLists({ login: 'somestreamer', twitchUserId: '123' }, { fetchImpl: async () => { throw new Error('ECONNRESET'); } });
    assert.deepEqual(r2.status, { nightbot: 'unreachable', streamelements: 'unreachable', moobot: 'unreachable' });
    const r3 = await fetchPublicLists({ login: 'somestreamer', twitchUserId: '123' }, { fetchImpl: fakeFetch([], { ...CANNED, [SE_CMD]: [], [MB]: { _total: 0, list: [] } }) });
    assert.equal(r3.status.streamelements, 'empty');
    assert.equal(r3.status.moobot, 'empty');
});

test('public lists: no Twitch user id skips Moobot without a request', async () => {
    const calls = [];
    const r = await fetchPublicLists({ login: 'somestreamer' }, { fetchImpl: fakeFetch(calls, CANNED) });
    assert.equal(r.status.moobot, 'not_found');
    assert.equal(r.moobot, null);
    assert.equal(calls.some((c) => c.url.includes('moo.bot')), false);
    assert.equal(r.status.nightbot, 'found');
});

test('public lists: a login that is not a Twitch login is refused before any request', async () => {
    const calls = [];
    const f = fakeFetch(calls, CANNED);
    await assert.rejects(fetchPublicLists({ login: 'bad name/..', twitchUserId: '1' }, { fetchImpl: f }), (e) => e.code === 'bad_login');
    await assert.rejects(fetchPublicLists({ login: 'Somestreamer', twitchUserId: '1' }, { fetchImpl: f }), (e) => e.code === 'bad_login');
    await assert.rejects(fetchPublicLists({ login: 'ok_name', twitchUserId: '12ab' }, { fetchImpl: f }), (e) => e.code === 'bad_login');
    assert.equal(calls.length, 0);
});

test('public lists: a body over 2 MB is unreachable, not parsed', async () => {
    const big = '[' + '1,'.repeat(1_100_000) + '1]';   // > 2,097,152 bytes
    assert.ok(big.length > 2_097_152);
    const calls = [];
    const table = { ...CANNED, [SE_CMD]: res(200, big), [NB_CMD]: res(200, '{}', { 'content-length': '5000000' }) };
    const r = await fetchPublicLists({ login: 'somestreamer', twitchUserId: '123' }, { fetchImpl: fakeFetch(calls, table) });
    assert.equal(r.status.streamelements, 'unreachable');
    assert.equal(r.streamelements, null);
    assert.equal(r.status.nightbot, 'unreachable', 'content-length over the cap is refused');
    assert.equal(r.status.moobot, 'found');
});

test('public lists: timeoutMs is one deadline per bot, not per request', async () => {
    const calls = [];
    const slowThenHang = () => new Promise((resolve) => { setTimeout(() => resolve(res(200, CANNED[NB_CH])), 120); });
    const table = { ...CANNED, [NB_CH]: slowThenHang, [NB_CMD]: () => new Promise(() => {}) };
    const t0 = Date.now();
    const r = await fetchPublicLists({ login: 'somestreamer', twitchUserId: '123' }, { fetchImpl: fakeFetch(calls, table), timeoutMs: 200 });
    const took = Date.now() - t0;
    assert.equal(r.status.nightbot, 'unreachable');
    assert.ok(calls.some((c) => c.url === NB_CMD), 'the second call was made');
    assert.ok(took < 300, `whole sequence ended at the single deadline (${took} ms)`);
    assert.deepEqual([r.status.streamelements, r.status.moobot], ['found', 'found']);
});

function streamed(chunks, state = {}, headers = {}) {
    let i = 0;
    state.reads = 0; state.cancelled = false;
    return {
        ok: true, status: 200, headers: { get: (k) => headers[String(k).toLowerCase()] ?? null },
        body: { getReader: () => ({
            read: async () => { state.reads++; return i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }; },
            cancel: async () => { state.cancelled = true; i = chunks.length; },
        }) },
        text: async () => { throw new Error('text() must not be used when a stream is available'); },
    };
}

test('public lists: the streaming body path caps at 2 MB (valid JSON, only the cap can reject it) and parses small bodies', async () => {
    const enc = new TextEncoder();
    const ones = enc.encode('1,'.repeat(256 * 1024));   // 512 KiB of valid JSON array items
    const chunks = [enc.encode('['), ones, ones, ones, ones, ones, enc.encode('1]')];   // ~2.5 MiB, a valid array, no content-length
    const seState = {};
    const table = {
        ...CANNED,
        [SE_CMD]: () => streamed(chunks, seState),
        [MB]: () => streamed([enc.encode('{"_total":1,"list":[{"type":"custom",'), enc.encode('"identifier":"!a","response":"b"}]}')]),
    };
    const r = await fetchPublicLists({ login: 'somestreamer', twitchUserId: '123' }, { fetchImpl: fakeFetch([], table) });
    assert.equal(r.status.streamelements, 'unreachable');
    assert.equal(r.streamelements, null);
    assert.ok(seState.reads < chunks.length + 1, `reader stopped early (${seState.reads} reads of ${chunks.length} chunks)`);
    assert.equal(seState.cancelled, true);
    assert.equal(r.status.moobot, 'found');
    assert.equal(r.moobot.list[0].identifier, '!a');
});

test('public lists: a request that would start after the bot deadline fails without calling fetch', async () => {
    const calls = [];
    const spin = () => { const end = Date.now() + 80; while (Date.now() < end) { /* hold the event loop past the deadline */ } return res(200, CANNED[NB_CH]); };
    const table = { ...CANNED, [NB_CH]: spin };
    const r = await fetchPublicLists({ login: 'somestreamer', twitchUserId: '123' }, { fetchImpl: fakeFetch(calls, table), timeoutMs: 40 });
    assert.equal(r.status.nightbot, 'unreachable');
    assert.equal(calls.filter((c) => c.url === NB_CH).length, 1);
    assert.equal(calls.filter((c) => c.url === NB_CMD).length, 0, 'second call never reached fetch');
});
/* Moobot public list parser */
import { parseMoobot, isMoobot } from '../core/stream-bot/import/moobot.js';
import { translateMoobot } from '../core/stream-bot/import/variables.js';

const MOO = { _total: 2, list: [{ type: 'custom', identifier: 'uptime2', response: 'Live for <uptime>' }, { type: 'builtin', identifier: 'watchtime', response: 'Watch time' }] };

test('moobot: a custom command becomes a command; <uptime> is translated', () => {
    assert.equal(isMoobot(MOO), true);
    const b = parseMoobot(MOO);
    assert.equal(b.source, 'moobot');
    assert.equal(b.format, 'public-json');
    assert.deepEqual(b.commands.map((c) => c.name), ['!uptime2']);
    assert.equal(b.commands[0].actions[0].text, 'Live for {stream.uptime}');
    assert.deepEqual(b.commands[0].roles, []);
    assert.match(b.commands[0].notes.join(' '), /no cooldown or permissions/);
});

test('moobot: built-ins are listed as dropped with a reason, never imported as replies', () => {
    const b = parseMoobot(MOO);
    assert.deepEqual(b.dropped.map((d) => [d.category, d.name]), [['commands', '!watchtime']]);
    assert.match(b.dropped[0].reason, /Moobot's built-in !watchtime/);
});

test('moobot: an unknown <tag> is kept as written and reported', () => {
    const t = translateMoobot('Hi <user>, <nonsense>');
    assert.equal(t.text, 'Hi {user.name}, <nonsense>');
    assert.deepEqual(t.unsupported, ['<nonsense>']);
});

test('moobot: a leading ! in the identifier is not doubled; non-list JSON is not Moobot', () => {
    const b = parseMoobot({ list: [{ type: 'builtin', identifier: '!hi', response: 'x' }, { type: 'custom', identifier: '!yo', response: 'y' }] });
    assert.equal(b.dropped[0].name, '!hi');
    assert.equal(b.commands[0].name, '!yo');
    assert.equal(isMoobot({ _error: 'Could not find channel' }), false);
});

import { dedupeCommands } from '../core/stream-bot/import/dedupe.js';
import { emptyBundle, commandEntry } from '../core/stream-bot/import/bot-common.js';
import { createImportService, createPreviewCache } from '../core/stream-bot/import/index.js';

const ident = (t) => ({ text: t, changes: [], unsupported: [] });
function cmd(name, reply, updatedAt, extra = {}) {
    return commandEntry({ sourceId: `${name}:${reply}`, name, reply, updatedAt, translate: ident, ...extra }).entry;
}
function mk(source, commands) { const b = emptyBundle(source); b.commands = commands; return b; }
const nb = (c) => mk('nightbot', c);
const se = (c) => mk('streamelements', c);

test('dedupe: same reply in two bots → one command, noted', () => {
    const r = dedupeCommands([nb([cmd('!hug', 'hugs {touser}', '2025-01-01')]), se([cmd('!hug', 'hugs {touser}', '2024-01-01')])], {});
    assert.equal(r.bundles.flatMap((b) => b.commands).filter((c) => c.name === '!hug').length, 1);
    assert.deepEqual(r.duplicates, [{ name: '!hug', kept: 'nightbot', others: ['streamelements'], same: true, why: 'newer', othersSame: ['streamelements'] }]);
    assert.match(r.bundles[1].dropped[0].reason, /Same command as in Nightbot/);
});
test('dedupe: different replies → newest updatedAt wins; prefer overrides', () => {
    const input = [nb([cmd('!donate', 'old', '2024-01-01')]), se([cmd('!donate', 'new', '2025-06-01')])];
    const before = JSON.stringify(input);
    assert.equal(dedupeCommands(input, {}).duplicates[0].kept, 'streamelements');
    assert.equal(dedupeCommands(input, { '!donate': 'nightbot' }).duplicates[0].kept, 'nightbot');
    assert.match(dedupeCommands(input, {}).bundles[0].dropped[0].reason, /StreamElements version was kept/);
    assert.equal(JSON.stringify(input), before, 'input bundles are not changed');
});
test('dedupe: a missing updatedAt loses; a tie keeps SOURCES order', () => {
    assert.equal(dedupeCommands([nb([cmd('!a', 'x', null)]), se([cmd('!a', 'y', '2020-01-01')])], {}).duplicates[0].kept, 'streamelements');
    assert.equal(dedupeCommands([nb([cmd('!a', 'x', null)]), se([cmd('!a', 'y', null)])], {}).duplicates[0].kept, 'nightbot');
});
test('dedupe: an alias of one command clashes with the name of another', () => {
    const r = dedupeCommands([nb([cmd('!dc', 'discord a', '2024-01-01')]), se([cmd('!discord', 'discord b', '2025-01-01', { aliases: ['dc'] })])], {});
    assert.equal(r.bundles.flatMap((b) => b.commands).length, 1);
    assert.deepEqual(r.duplicates, [{ name: '!dc', kept: 'streamelements', others: ['nightbot'], same: false, why: 'newer', othersSame: [] }]);
});
test('dedupe: switched-off commands stay switched off', () => {
    const r = dedupeCommands([se([{ ...cmd('!frost', 'x', '2025-01-01'), enabled: false }])], {});
    assert.equal(r.bundles[0].commands[0].enabled, false);
    const both = dedupeCommands([nb([cmd('!frost', 'x', '2024-01-01')]), se([{ ...cmd('!frost', 'x', '2025-01-01'), enabled: false }])], {});
    assert.equal(both.bundles[1].commands[0].enabled, false);
});
test('dedupe: no clash leaves everything, duplicates empty', () => {
    const r = dedupeCommands([nb([cmd('!a', 'x')]), se([cmd('!b', 'y')])], {});
    assert.deepEqual(r.duplicates, []);
    assert.equal(r.bundles.flatMap((b) => b.commands).length, 2);
});

test('svc: preview lists duplicates; prefer re-decides; invalid prefer is null', async () => {
    const cache = createPreviewCache();
    const store = { listChannels: async () => [] };
    const importStore = { channelBotsFor: async () => [] };
    const svc = createImportService({ store, importStore, db: { query: async () => [[]] }, cache });
    assert.equal(await svc.prefer('p1', '!donate', 'nightbot'), null, 'no preview yet');
    const p = cache.add('p1', { bundle: nb([cmd('!donate', 'old', '2024-01-01')]), fileName: 'a', kind: 'nightbot' });
    cache.add('p1', { bundle: se([cmd('!donate', 'new', '2025-06-01')]), fileName: 'b', kind: 'streamelements' });
    assert.equal(p.prefer && typeof p.prefer, 'object');
    const first = await svc.preview('p1');
    assert.equal(first.duplicates[0].kept, 'streamelements');
    assert.equal(await svc.prefer('p1', '!nope', 'nightbot'), null);
    assert.equal(await svc.prefer('p1', '!donate', 'bogus'), null);
    assert.equal(await svc.prefer('p1', '!donate', 'moobot'), null);
    const after = await svc.prefer('p1', '!donate', 'nightbot');
    assert.equal(after.duplicates[0].kept, 'nightbot');
});

const mb = (c) => mk('moobot', c);
test('dedupe: 3-way group: per-member reasons; name stable when prefer flips', () => {
    const input = [
        nb([cmd('!hug', 'same text', '2025-03-01')]),
        se([cmd('!hug', 'same text', '2024-01-01')]),
        mb([cmd('!hug', 'other text', null)]),
    ];
    const r = dedupeCommands(input, {});
    assert.deepEqual(r.duplicates, [{ name: '!hug', kept: 'nightbot', others: ['streamelements', 'moobot'], same: false, why: 'newer', othersSame: ['streamelements'] }]);
    assert.match(r.bundles[1].dropped[0].reason, /Same command as in Nightbot; kept once/);
    assert.match(r.bundles[2].dropped[0].reason, /Nightbot version was kept/);
    for (const src of ['nightbot', 'streamelements', 'moobot']) {
        const f = dedupeCommands(input, { '!hug': src });
        assert.equal(f.duplicates.length, 1);
        assert.equal(f.duplicates[0].name, '!hug');
        assert.equal(f.duplicates[0].kept, src);
        assert.equal(f.bundles.flatMap((b) => b.commands).length, 1);
    }
    const all = dedupeCommands([nb([cmd('!x', 'a', '2025-01-01')]), se([cmd('!x', 'a')]), mb([cmd('!x', 'a')])], {});
    assert.equal(all.duplicates[0].same, true);
});
test('dedupe: name is the sorted-first shared trigger even when the winner lacks it', () => {
    const input = [
        nb([cmd('!dc', 'a', '2024-01-01', { aliases: ['discord'] })]),
        se([cmd('!discord', 'b', '2025-01-01', { aliases: ['dc'] })]),
        mb([cmd('!discord', 'c', null)]),
    ];
    for (const src of ['nightbot', 'streamelements', 'moobot']) {
        const d = dedupeCommands(input, { '!discord': src }).duplicates;
        assert.equal(d.length, 1);
        assert.equal(d[0].kept, src);
        assert.equal(d[0].name, '!dc', `name for ${src}`);
    }
    assert.equal(dedupeCommands(input, {}).duplicates[0].name, '!dc');
});
test('dedupe: replies differing only by surrounding whitespace are the same', () => {
    const r = dedupeCommands([nb([cmd('!w', '  hi there ', '2025-01-01')]), se([cmd('!W', 'hi there', '2024-01-01')])], {});
    assert.equal(r.duplicates[0].same, true);
    assert.equal(r.bundles.flatMap((b) => b.commands).length, 1);
});
test('dedupe: name is the same whichever alias clash the winner holds', () => {
    const input = [nb([cmd('!dc', 'a', '2024-01-01')]), se([cmd('!discord', 'b', '2025-01-01', { aliases: ['dc'] })])];
    const a = dedupeCommands(input, {}).duplicates[0].name;
    const b = dedupeCommands(input, { '!dc': 'nightbot' }).duplicates[0].name;
    assert.equal(a, b);
});
test('dedupe: timers, counters of kept commands and other categories pass through untouched', () => {
    const n = nb([cmd('!a', 'x', '2024-01-01')]);
    n.timers = [{ sourceId: 't1', name: 'T' }]; n.quotes = [{ text: 'q' }];
    const s = se([cmd('!a', 'y', '2025-01-01')]);
    const r = dedupeCommands([n, s], {});
    assert.deepEqual(r.bundles[0].timers, n.timers);
    assert.deepEqual(r.bundles[0].quotes, n.quotes);
    assert.equal(r.bundles[0].source, 'nightbot');
    assert.equal(r.bundles[0].commands.length, 0);
});
test('svc: preview after prefer shows the chosen version (run() uses the same dedupe call; run needs a DB, not covered here)', async () => {
    const cache = createPreviewCache();
    const svc = createImportService({ store: { listChannels: async () => [] }, importStore: { channelBotsFor: async () => [] }, db: { query: async () => [[]] }, cache });
    cache.add('p2', { bundle: nb([cmd('!donate', 'OLDTEXT', '2024-01-01')]), fileName: 'a', kind: 'nightbot' });
    cache.add('p2', { bundle: se([cmd('!donate', 'NEWTEXT', '2025-06-01')]), fileName: 'b', kind: 'streamelements' });
    const before = await svc.preview('p2');
    assert.equal(before.duplicates[0].kept, 'streamelements');
    assert.ok(JSON.stringify(before.report).includes('NEWTEXT'));
    const after = await svc.prefer('p2', '!donate', 'nightbot');
    assert.ok(after, 'prefer returns the new preview');
    assert.equal(after.duplicates[0].kept, 'nightbot');
    const json = JSON.stringify(after.report);
    assert.ok(json.includes('OLDTEXT'));
    assert.ok(!json.includes('NEWTEXT'));
});

// ── Task 4: service, routes, page ───────────────────────────────────────────────────────────
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(rootDir, p), 'utf8');
const twitchRow = { platform: 'twitch', login: 'SomeStreamer', platform_user_id: '123' };
const pubSvc = (rows, cache = createPreviewCache(), extra = {}) => createImportService({ ...extra,
    store: { listChannels: async () => rows }, importStore: { channelBotsFor: async () => [] }, db: { query: async () => [[]] }, cache,
});

test('fromPublic: no Twitch channel → no_twitch and no request', async () => {
    let calls = 0;
    const spy = async () => { calls++; return res(200, {}); };
    for (const rows of [[], [{ platform: 'kick', login: 'k', platform_user_id: '9' }]]) {
        assert.deepEqual(await pubSvc(rows).fromPublic(1, { fetchImpl: spy }), { error: 'no_twitch' });
    }
    assert.equal(calls, 0);
});

test('fromPublic: three bots → one preview with sources nightbot, streamelements, moobot; login is lower-cased', async () => {
    const calls = [];
    const cache = createPreviewCache();
    const r = await pubSvc([twitchRow], cache).fromPublic(1, { fetchImpl: fakeFetch(calls, CANNED) });
    assert.equal(r.login, 'somestreamer');
    assert.deepEqual(Object.keys(r.preview.files).sort(), ['moobot', 'nightbot', 'streamelements']);
    assert.equal(r.preview.files.nightbot.kind, 'nightbot-public');
    assert.equal(r.preview.files.moobot.kind, 'moobot-public');
    assert.equal(r.preview.files.nightbot.name, 'Nightbot public command list');
    assert.deepEqual(r.status, { nightbot: 'found', streamelements: 'found', moobot: 'found' });
    assert.ok(Array.isArray(r.preview.duplicates));
    assert.ok(r.preview.duplicates.some((d) => d.same === true), '!hi is the same reply in all three');
    assert.ok(calls.every((c) => /^https:\/\/api\.(nightbot\.tv|streamelements\.com|moo\.bot)\//.test(c.url)));
});

test('fromPublic: a missing bot still shows the others; a lookup replaces an earlier preview', async () => {
    const cache = createPreviewCache();
    const svc = pubSvc([twitchRow], cache);
    cache.add(1, { bundle: nb([cmd('!old', 'x', '2024-01-01')]), fileName: 'old.json', kind: 'nightbot-json' });
    const table = { ...CANNED }; delete table[SE_CH]; delete table[MB];
    const r = await svc.fromPublic(1, { fetchImpl: fakeFetch([], table) });
    assert.deepEqual(r.status, { nightbot: 'found', streamelements: 'not_found', moobot: 'not_found' });
    assert.deepEqual(Object.keys(r.preview.files), ['nightbot']);
    assert.equal(r.preview.files.nightbot.kind, 'nightbot-public');
    assert.ok(!JSON.stringify(r.preview.report).includes('!old'), 'the earlier upload was replaced');
});

test('fromPublic: nothing found leaves an existing upload preview alone', async () => {
    const cache = createPreviewCache();
    const svc = pubSvc([twitchRow], cache);
    cache.add(1, { bundle: nb([cmd('!keep', 'x', '2024-01-01')]), fileName: 'keep.json', kind: 'nightbot-json' });
    const r = await svc.fromPublic(1, { fetchImpl: fakeFetch([], {}) });
    assert.deepEqual(r.status, { nightbot: 'not_found', streamelements: 'not_found', moobot: 'not_found' });
    assert.equal(r.preview, null);
    assert.ok(cache.get(1), 'earlier preview kept');
});

test('fromPublic: a fetched list that still looks like it holds a credential is not kept', async () => {
    // stripSecrets already removes credential-looking fields, so the final scan is forced to flag the Nightbot bundle
    const svc = pubSvc([twitchRow], undefined, { scan: (b) => (b.source === 'nightbot' ? [{ path: 'x', why: 'test' }] : []) });
    const table = { ...CANNED, [NB_CMD]: { _total: 1, commands: [{ _id: 'c1', name: '!hi', message: 'hello', coolDown: 5, userLevel: 'everyone', count: 0, token: 'x'.repeat(40) }] } };
    const r = await svc.fromPublic(1, { fetchImpl: fakeFetch([], table) });
    assert.ok(!JSON.stringify(r.preview).includes('x'.repeat(40)));
    assert.equal(r.status.nightbot, 'withheld');
    assert.ok(![r.status.nightbot, r.status.streamelements, r.status.moobot].every((x) => x === 'unreachable'));
    assert.ok(!r.preview.files.nightbot);
    assert.equal(r.status.streamelements, 'found');
});

test('routes: public lookup and prefer are rate limited and use the signed-in profile only', () => {
    const src = read('dashboard/routes/stream-bot-import.js');
    assert.match(src, /router\.post\('\/stream\/bot\/api\/import\/public', needApi, publicLimiter/);
    assert.match(src, /router\.post\('\/stream\/bot\/api\/import\/prefer', needApi/);
    assert.match(src, /sbimppub:\$\{req\.user\?\.id \|\| req\.ip\}/);
    assert.ok(!/req\.(body|query)\.login/.test(src), 'never a typed login');
    assert.ok(src.includes('Connect your Twitch channel first'));
    assert.ok(src.includes('None of your other bots could be reached. Try again in a minute.'));
});

test('page: the "From your other bots" card, the overview banner and the privacy sentence', () => {
    const view = read('dashboard/views/stream-bot/import.ejs');
    assert.ok(view.includes('From your other bots'));
    assert.ok(view.includes('Look up my commands'));
    assert.ok(view.includes('Connect your Twitch channel first'));
    assert.ok(read('dashboard/views/stream-bot/overview.ejs').includes('/stream/bot/import?from=bots'));
    const js = read('dashboard/public/js/stream-bot-import.js');
    assert.ok(js.includes('/stream/bot/api/import/public') && js.includes('/stream/bot/api/import/prefer'));
    assert.ok(!/innerHTML\s*=/.test(js), 'DOM built with createElement and textContent only');
    assert.ok(read('dashboard/views/privacy-tailwind.ejs').includes('When you open Import or ask, the import also reads the public command lists that Nightbot, StreamElements and Moobot show for your connected Twitch channel; nothing from them is kept unless you import it.'));
});

test('page: lookup runs once per visit, withheld is not a 502, and failures are logged', () => {
    const js = read('dashboard/public/js/stream-bot-import.js');
    const at = js.indexOf('replaceState');
    assert.ok(at > 0 && at < js.indexOf('lookUpBots();', at), 'address cleaned before the auto-run');
    assert.ok(js.includes("s list was left out: it looked like it held a password or key"));
    const route = read('dashboard/routes/stream-bot-import.js');
    assert.match(route, /!preview && \(req\.query\.from === 'bots'/);
    assert.match(route, /logger\.warn\(`\$\{LOG\} public lookup: no bot reachable`/);
    assert.ok(route.includes("x === 'unreachable'"), 'withheld does not count as unreachable');
});

// ── final review fixes ──
import { buildPlan } from '../core/stream-bot/import/mapper.js';
const multi = (first, source = 'firebot') => {
    const b = mk(source, [{ sourceId: first, name: '!combo', triggers: ['!combo'], enabled: true, actions: [{ type: first }, { type: 'chat.send', text: 'hi' }], notes: [], gaps: [] }]);
    return b;
};
test('dedupe: multi-step commands with different first steps are not the same', () => {
    const r = dedupeCommands([multi('overlay.show', 'firebot'), multi('sound.play', 'streamerbot')]);
    assert.equal(r.duplicates[0].same, false);
    const reasons = r.bundles.flatMap((b) => b.dropped).map((d) => d.reason).join(' ');
    assert.match(reasons, /different reply/);
    assert.ok(!/Same command/.test(reasons));
});

test('dedupe: why is newer, order or choice; othersSame lists bots with the same steps as the kept one', () => {
    const mb2 = (c) => mk('moobot', c);
    const a = dedupeCommands([nb([cmd('!x', 'one', '2024-01-01')]), se([cmd('!x', 'two', '2025-01-01')])]).duplicates[0];
    assert.equal(a.why, 'newer');
    const b = dedupeCommands([nb([cmd('!x', 'one')]), se([cmd('!x', 'two')])]).duplicates[0];
    assert.equal(b.why, 'order');
    const c = dedupeCommands([nb([cmd('!x', 'one', '2024-01-01')]), se([cmd('!x', 'two', '2025-01-01')])], { '!x': 'nightbot' }).duplicates[0];
    assert.equal(c.why, 'choice');
    const d = dedupeCommands([nb([cmd('!x', 'same', '2024-01-01')]), se([cmd('!x', 'new', '2025-01-01')]), mb2([cmd('!x', 'new', '2023-01-01')])]).duplicates[0];
    assert.equal(d.kept, 'streamelements');
    assert.deepEqual(d.othersSame, ['moobot']);
    assert.deepEqual(d.others, ['nightbot', 'moobot']);
});

test('mapper: a command whose only reply was stripped is skipped, not created empty', () => {
    const blank = mk('nightbot', [{ sourceId: 'k', name: '!key', triggers: ['!key'], enabled: true, actions: [{ type: 'chat.send' }], notes: [], gaps: [] }]);
    const two = mk('streamelements', [{ sourceId: 'k2', name: '!two', triggers: ['!two'], enabled: true, actions: [{ type: 'chat.send' }, { type: 'chat.send', text: 'ok' }], notes: [], gaps: [] }]);
    const plan = buildPlan([blank, two], { channels: [], channelBots: [], builtins: new Set() });
    const k = plan.items.find((i) => i.name === '!key');
    assert.equal(k.status, 'skipped');
    assert.equal(k.target, null);
    assert.ok(k.why.includes('Its reply looked like it held a key or password, so it was left out'));
    const t = plan.items.find((i) => i.name === '!two');
    assert.notEqual(t.status, 'skipped');
    assert.ok(t.why.includes('Its reply looked like it held a key or password, so it was left out'));
    assert.deepEqual(t.target.draft.actions.map((a) => a.text), ['ok']);
});

test('page: replace notice, kept ticks, dedupe errors near the list, why labels', () => {
    const js = read('dashboard/public/js/stream-bot-import.js');
    assert.ok(read('dashboard/views/stream-bot/import.ejs').includes('This replaces the preview below.'));
    assert.ok(read('dashboard/views/stream-bot/import.ejs').includes('id="sbi-dups-status"'));
    assert.ok(js.includes('ticks[') && js.includes("sbi-dups-status") && js.includes('listed first') && js.includes('othersSame'));
});
