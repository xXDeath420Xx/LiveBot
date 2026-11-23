/*
 * Integration fixes from the 2026-11-22 audit (Documents/CertiFried/audit-2026-11-22/integrations-features.md).
 * DB-free: every database touch is a fake or a mock.method on the pool.
 */
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

import { providerPlan, DEFAULT_LOCAL_CHAIN } from '../core/twitch-ai.js';
import { isChannelGone } from '../utils/announcer.js';
import { goLivePosted, isLateRepost, LATE_REPOST_MS } from '../core/feeds/latency-ledger.js';
import { restFetchMany, installRestMemberFetch, REST_LIST_PAGE } from '../core/bot-bridge/raw.js';
import { findProblems } from '../core/perm-drift-logic.js';
import { fallbackExecutables } from '../core/game-patch-watcher-manager.js';
import { installDaveGuard } from '../cinema/dave-guard.js';
import { rssSourcesFrom } from '../utils/platforms/twitter-api.js';
import { checkKnownLiveVideo } from '../utils/platforms/youtube.js';
import { throneHookStatus } from '../dashboard/services/stream-bot-view.js';
import { trackedForRole, effectiveLiveRole, leftoverAction } from '../utils/live-role-logic.js';
import pool from '../utils/db.js';
import GiveawayManager from '../core/giveaway-manager.js';

// ── B-2: Gemini only with the broadcaster's consent ────────────────────────────────────────────────────────────
test('Twitch AI: no consent means local models only, whatever the preference', () => {
    for (const pref of ['gemini', 'fallback_chain', 'ollama', null, 'junk']) {
        assert.deepEqual(providerPlan({ ai_provider_preference: pref, ai_cloud_consent: 0 }), { local: true, cloud: false, cloudFirst: false }, String(pref));
        assert.deepEqual(providerPlan({ ai_provider_preference: pref }), { local: true, cloud: false, cloudFirst: false }, `${pref} with no column`);
    }
});

test('Twitch AI: with consent, Gemini first or as the fallback; the default preference is local', () => {
    assert.deepEqual(providerPlan({ ai_provider_preference: 'gemini', ai_cloud_consent: 1 }), { local: false, cloud: true, cloudFirst: true });
    assert.deepEqual(providerPlan({ ai_provider_preference: 'fallback_chain', ai_cloud_consent: 1 }), { local: true, cloud: true, cloudFirst: false });
    assert.deepEqual(providerPlan({ ai_provider_preference: 'ollama', ai_cloud_consent: 1 }), { local: true, cloud: false, cloudFirst: false });
    assert.deepEqual(providerPlan({ ai_cloud_consent: 1 }), { local: true, cloud: false, cloudFirst: false }, 'no stored preference = ollama');
    assert.match(DEFAULT_LOCAL_CHAIN, /^http:\/\/127\.0\.0\.1:11434/);
    assert.doesNotMatch(DEFAULT_LOCAL_CHAIN, /localhost|googleapis/);
});

// ── B-5 / D-4: only Unknown Channel is "deleted"; no late re-post of an announced broadcast ─────────────────────
test('announcer: only Discord 10003 counts as a deleted channel', () => {
    assert.equal(isChannelGone({ code: 10003 }), true);
    assert.equal(isChannelGone({ rawError: { code: 10003 } }), true);
    for (const e of [null, undefined, { code: 50001 }, { code: 10008 }, { status: 503 }, new Error('fetch failed')]) assert.equal(isChannelGone(e), false);
});

test('late re-post guard: a broadcast already posted in the channel and older than 15 min is not posted again', async () => {
    const now = Date.parse('2026-11-22T04:30:00Z');
    const started = '2026-11-20T15:26:00Z';
    assert.equal(isLateRepost({ startedAt: started, alreadyPosted: true, now }), true);
    assert.equal(isLateRepost({ startedAt: started, alreadyPosted: false, now }), false, 'never posted: a new subscription still posts');
    assert.equal(isLateRepost({ startedAt: new Date(now - LATE_REPOST_MS + 1000).toISOString(), alreadyPosted: true, now }), false, 'a fresh retry still posts');
    assert.equal(isLateRepost({ startedAt: null, alreadyPosted: true, now }), false);

    const seen = [];
    const db = { execute: async (sql, p) => { seen.push(p); return [p[1] === '7043:1795188360' ? [{ 1: 1 }] : []]; } };
    assert.equal(await goLivePosted({ platform: 'twitch', streamerId: 7043, startedAt: '2026-11-20T15:26:00Z', channelId: 'c1' }, { db }), true);
    assert.deepEqual(seen[0], ['twitch', '7043:1795188360', 'c1'], 'same source id as recordGoLive');
    assert.equal(await goLivePosted({ platform: 'twitch', streamerId: 7043, startedAt: '2026-11-21T10:00:00Z', channelId: 'c1' }, { db }), false);
    assert.equal(await goLivePosted({ platform: 'twitch', streamerId: 7043, startedAt: null, channelId: 'c1' }, { db }), false);
    const broken = { execute: async () => { const e = new Error('gone'); e.code = 'ER_NO_SUCH_TABLE'; throw e; } };
    assert.equal(await goLivePosted({ platform: 'twitch', streamerId: 1, startedAt: started, channelId: 'c1' }, { db: broken }), false, 'fails open');
});

// ── B-6: bulk member fetches over REST on bridge clients ──────────────────────────────────────────────────────────
function fakeManager(memberIds) {
    const all = memberIds.map((id) => ({ id }));
    const calls = { list: [], single: [], search: [] };
    const col = (arr) => { const m = new Map(arr.map((x) => [x.id, x])); return m; };
    return {
        calls,
        list: async ({ limit, after }) => { calls.list.push(after); return col(all.filter((m) => BigInt(m.id) > BigInt(after)).slice(0, limit)); },
        _fetchSingle: async ({ user }) => {
            calls.single.push(user);
            const m = all.find((x) => x.id === user);
            if (!m) { const e = new Error('Unknown Member'); e.code = 10007; throw e; }
            return m;
        },
        search: async ({ query }) => { calls.search.push(query); return col(all.slice(0, 1)); },
    };
}

test('bridge clients: a full member fetch pages through REST', async () => {
    const ids = Array.from({ length: REST_LIST_PAGE + 5 }, (_, i) => String(100000000000000000n + BigInt(i)));
    const mgr = fakeManager(ids);
    const out = await restFetchMany(mgr, {});
    assert.equal(out.size, ids.length);
    assert.equal(mgr.calls.list.length, 2, 'two pages');
    assert.equal(mgr.calls.list[1], ids[REST_LIST_PAGE - 1], 'second page starts after the highest id');
});

test('bridge clients: a user list is fetched one by one and unknown members are left out', async () => {
    const mgr = fakeManager(['111111111111111111', '222222222222222222']);
    const out = await restFetchMany(mgr, { users: ['111111111111111111', '333333333333333333', '222222222222222222', '111111111111111111'] });
    assert.deepEqual([...out.keys()].sort(), ['111111111111111111', '222222222222222222']);
    assert.equal(mgr.calls.single.length, 3, 'duplicates fetched once');
    const q = await restFetchMany(mgr, { query: 'ab' });
    assert.equal(q.size, 1);
    assert.deepEqual(mgr.calls.search, ['ab']);
});

test('bridge clients: installRestMemberFetch replaces only the gateway path, once', async () => {
    const mgr = fakeManager(['111111111111111111']);
    mgr._fetchMany = () => { throw new TypeError("Cannot read properties of undefined (reading 'send')"); };
    installRestMemberFetch(mgr);
    const first = mgr._fetchMany;
    installRestMemberFetch(mgr);
    assert.equal(mgr._fetchMany, first);
    assert.equal((await mgr._fetchMany()).size, 1);
    const fails = fakeManager([]);
    fails._fetchSingle = async () => { const e = new Error('Missing Access'); e.code = 50001; throw e; };
    await assert.rejects(restFetchMany(fails, { users: ['1'] }), /Missing Access/, 'other errors still surface');
});

// ── B-10: giveaways: only the owning bot, closed on Unknown Message ──────────────────────────────────────────────
test('giveaways: a client checks only the servers it serves and owns', () => {
    const me = { user: { id: 'bot-main' }, guilds: { cache: new Map([['g1', {}], ['g2', {}]]) } };
    const other = { user: { id: 'bot-custom' } };
    const prev = global.botManager;
    global.botManager = { getClientForGuild: (id) => (id === 'g2' ? other : me) };
    try {
        const gm = new GiveawayManager(me);
        assert.deepEqual(gm.ownedGuildIds(), ['g1']);
    } finally { global.botManager = prev; }
});

test('giveaways: a deleted giveaway message closes it with a reason; a temporary failure backs off', async () => {
    const updates = [];
    const ex = mock.method(pool, 'execute', async (sql, params) => { updates.push([sql, params]); return [{ affectedRows: 1 }]; });
    const prev = global.botManager;
    try {
        const gone = (code) => { const e = new Error('x'); e.code = code; return e; };
        let messageErr = gone(10008);
        const channel = { messages: { fetch: async () => { throw messageErr; } } };
        const guild = { channels: { fetch: async () => channel } };
        const client = { user: { id: 'b' }, guilds: { cache: new Map([['g1', guild]]) } };
        global.botManager = { getClientForGuild: () => client };
        const gm = new GiveawayManager(client);
        await gm.endGiveaway({ id: 20, guild_id: 'g1', channel_id: 'c', message_id: 'm' }, false);
        assert.ok(updates.some(([sql, p]) => /is_active = 0, end_reason = \?/.test(sql) && /message was deleted/.test(p[0]) && p[1] === 20));
        updates.length = 0;
        messageErr = gone(50001);
        await gm.endGiveaway({ id: 21, guild_id: 'g1', channel_id: 'c', message_id: 'm' }, false);
        assert.equal(updates.length, 0, 'Missing Access is not proof the message is gone');
        const r1 = gm.retryAt.get(21);
        assert.ok(r1 && r1.delayMs === 15_000);
        gm.deferRetry(21);
        assert.equal(gm.retryAt.get(21).delayMs, 30_000, 'backs off');
    } finally { ex.mock.restore(); global.botManager = prev; }
});

// ── B-11: setup warnings on the dashboard banner, never posted ───────────────────────────────────────────────────
test('perm drift: a setup need becomes a quiet problem', () => {
    const bot = { has: () => true, channel: () => ({ name: 'x', has: () => true }), role: () => null, botTop: 10 };
    const problems = findProblems([{ kind: 'setup', key: 'setup:logging:no-channel', feature: 'Logging', text: 'Logging is on with no channel.', fix: 'Pick one.' }], bot);
    assert.equal(problems.length, 1);
    assert.equal(problems[0].key, 'setup:logging:no-channel');
    assert.equal(problems[0].quiet, true);
    const deleted = findProblems([{ kind: 'channel', id: '1564366448447463424', feature: 'Stream announcements' }], { ...bot, channel: () => null });
    assert.equal(deleted[0].key, 'channel:1564366448447463424:missing');
    assert.ok(!deleted[0].quiet, 'a permission or deleted-channel problem is still announced as before');
});

// ── B-4: Playwright browser from the shared cache ──────────────────────────────────────────────────────────────────
test('fortnite watcher: the missing browser path is re-rooted onto the fallback caches', () => {
    const msg = "browserType.launch: Executable doesn't exist at /var/lib/certifried/.cache/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-linux64/chrome-headless-shell\n╔══";
    assert.deepEqual(fallbackExecutables(msg, ['/home/death/.cache/ms-playwright/']),
        ['/home/death/.cache/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-linux64/chrome-headless-shell']);
    assert.deepEqual(fallbackExecutables('some other launch error', ['/x']), []);
});

// ── B-8: Cinema's DAVE guard survives npm install ───────────────────────────────────────────────────────────────────
test('cinema: the DAVE guard drops the no-session crash and keeps everything else', () => {
    class Conn {
        handleBinaryMessages(msg) { if (msg === 'proposal') return this._daveSession.processProposals(); if (msg === 'boom') throw new RangeError('real'); return 'handled'; }
    }
    const warns = [];
    assert.equal(installDaveGuard(Conn, { warn: (m) => warns.push(m) }), true);
    assert.equal(installDaveGuard(Conn), true, 'idempotent');
    const c = new Conn();
    assert.equal(c.handleBinaryMessages('proposal'), undefined);
    assert.equal(warns.length, 1);
    assert.equal(c.handleBinaryMessages('other'), 'handled');
    assert.throws(() => c.handleBinaryMessages('boom'), RangeError);
    c._daveSession = { processProposals: () => 'ok' };
    assert.equal(c.handleBinaryMessages('proposal'), 'ok');
    assert.equal(installDaveGuard(class {}), false);
});

// ── D-1: no dead Nitter mirrors by default ──────────────────────────────────────────────────────────────────────────
test('X: RSS mirrors only when configured', () => {
    assert.deepEqual(rssSourcesFrom(''), []);
    assert.deepEqual(rssSourcesFrom('https://n.example/{username}/rss, http://insecure/{username}, junk'), [{ type: 'nitter', url: 'https://n.example/{username}/rss' }]);
});

// ── D-2: YouTube live posts update over the Data API for a known live video ──────────────────────────────────────
test('YouTube: a known live video is checked with one Data API call; an ended one falls back', async () => {
    const known = new Map([['TeddGaming1', { videoId: 'AAAAAAAAAAA', at: Date.now() }]]);
    const live = { items: [{ snippet: { liveBroadcastContent: 'live', title: 'Live now', thumbnails: { high: { url: 'https://i.ytimg.com/x.jpg' } } }, liveStreamingDetails: { actualStartTime: '2026-11-22T10:00:00Z', concurrentViewers: '42' } }] };
    let urls = [];
    const fetchImpl = async (u) => { urls.push(u); return { ok: true, json: async () => live }; };
    const r = await checkKnownLiveVideo('TeddGaming1', { key: 'k', fetchImpl, known });
    assert.equal(r.isLive, true);
    assert.equal(r.viewers, 42);
    assert.equal(r.title, 'Live now');
    assert.equal(r.startedAt, '2026-11-22T10:00:00Z');
    assert.match(urls[0], /videos\?part=snippet,liveStreamingDetails&id=AAAAAAAAAAA/);
    const ended = { items: [{ snippet: { liveBroadcastContent: 'none' }, liveStreamingDetails: { actualEndTime: '2026-11-22T11:00:00Z' } }] };
    assert.equal(await checkKnownLiveVideo('TeddGaming1', { key: 'k', known, fetchImpl: async () => ({ ok: true, json: async () => ended }) }), null);
    assert.equal(known.has('TeddGaming1'), false, 'forgotten once it ended');
    assert.equal(await checkKnownLiveVideo('Nobody', { key: 'k', known, fetchImpl }), null, 'no known video: the browser check decides');
    assert.equal(await checkKnownLiveVideo('TeddGaming1', { key: '', known: new Map([['TeddGaming1', { videoId: 'A', at: Date.now() }]]), fetchImpl }), null, 'no key');
});

// ── D-5: Throne tip source state ───────────────────────────────────────────────────────────────────────────────────
test('Throne tip source: connected when a production webhook exists, setup step otherwise', async () => {
    const db = (rows) => ({ query: async (sql, p) => { assert.deepEqual(p, ['death420']); return [rows]; } });
    assert.deepEqual(await throneHookStatus(db([{ id: 1 }]), 'Death420'), { status: 'listening', error: null });
    const none = await throneHookStatus(db([]), 'death420');
    assert.equal(none.status, 'setup');
    assert.match(none.error, /webhook/i);
});

// ── stuck live role: the role no subscription gives any more ────────────────────────────────────────────────────────
test('live roles: a recorded role that no subscription gives any more is taken back', () => {
    const subs = [{ subRoleId: null, teamRoleId: '1555194873718767616', guildRoleId: '1415371559966609552' }];
    assert.equal(effectiveLiveRole(subs[0]), '1555194873718767616');
    assert.equal(trackedForRole('1415371559966609552', subs), false, 'Team Aura 2026-10-13 grant: the team role took over');
    assert.equal(leftoverAction({ inServer: true, hasRole: true, tracked: trackedForRole('1415371559966609552', subs) }), 'remove');
    assert.equal(trackedForRole('1555194873718767616', subs), true);
    assert.equal(trackedForRole('1415371559966609552', [{ subRoleId: null, teamRoleId: null, guildRoleId: '1415371559966609552' }]), true);
    assert.equal(trackedForRole('1', undefined), false);
});

// ── item 11: command smoke findings ──────────────────────────────────────────────────────────────────────────────────
test('/media book: Google Books 429 falls back to Open Library, shaped like Google volumes', async () => {
    const { getBooks, openLibraryUrl } = await import('../commands/info/media/books.js');
    assert.equal(openLibraryUrl('https://www.googleapis.com/books/v1/volumes?q=dune&maxResults=5&orderBy=relevance'), 'https://openlibrary.org/search.json?q=dune&limit=5');
    assert.equal(openLibraryUrl('https://www.googleapis.com/books/v1/volumes?q=subject:fiction&orderBy=newest&maxResults=10'), 'https://openlibrary.org/search.json?subject=fiction&limit=10&sort=new');
    const calls = [];
    const get = async (url) => {
        calls.push(url);
        if (url.startsWith('https://www.googleapis.com/')) { const e = new Error('429'); e.response = { status: 429 }; throw e; }
        return { data: { docs: [{ title: 'Dune', author_name: ['Frank Herbert'], first_publish_year: 1965, cover_i: 42, key: '/works/OL1W', ratings_average: 4.27 }] } };
    };
    const r = await getBooks('https://www.googleapis.com/books/v1/volumes?q=dune&maxResults=5&orderBy=relevance', { get, key: '' });
    assert.equal(calls.length, 2);
    const v = r.data.items[0].volumeInfo;
    assert.equal(v.title, 'Dune');
    assert.deepEqual(v.authors, ['Frank Herbert']);
    assert.equal(v.publishedDate, '1965');
    assert.equal(v.imageLinks.thumbnail, 'https://covers.openlibrary.org/b/id/42-M.jpg');
    assert.equal(v.averageRating, 4.3);
    const bad = async () => { const e = new Error('400'); e.response = { status: 400 }; throw e; };
    await assert.rejects(getBooks('https://www.googleapis.com/books/v1/volumes?q=x', { get: bad, key: '' }), /400/, 'a bad request is not retried elsewhere');
});

test('/tools code run: the free Judge0 CE instance needs no RapidAPI headers', async () => {
    const { judge0Headers } = await import('../commands/tools/tools-code-handler.js');
    assert.deepEqual(judge0Headers('https://ce.judge0.com', 'k'), {});
    assert.deepEqual(judge0Headers('https://judge0-ce.p.rapidapi.com', 'k'), { 'X-RapidAPI-Key': 'k', 'X-RapidAPI-Host': 'judge0-ce.p.rapidapi.com' });
    assert.deepEqual(judge0Headers('https://judge0-ce.p.rapidapi.com', ''), {});
});

test('/ai-reply drafts on the local models first', async () => {
    const { draftLocally } = await import('../commands/admin/ai-reply.js');
    const seen = [];
    const fetchImpl = async (url, opts) => {
        seen.push(url);
        if (url.startsWith('http://127.0.0.1:11434')) throw new Error('ECONNREFUSED');
        return { ok: true, json: async () => ({ response: ' Thanks, we are on it. ' }) };
    };
    assert.equal(await draftLocally('p', { chain: 'http://127.0.0.1:11434#a,http://127.0.0.1:11435#b', fetchImpl }), 'Thanks, we are on it.');
    assert.deepEqual(seen, ['http://127.0.0.1:11434/api/generate', 'http://127.0.0.1:11435/api/generate']);
    assert.equal(await draftLocally('p', { chain: 'http://127.0.0.1:11434#a', fetchImpl }), null, 'nothing local: null (the command then asks for consent, never Gemini by default)');
});
