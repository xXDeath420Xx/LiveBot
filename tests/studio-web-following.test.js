import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import logger from '../utils/logger.js';
import { GrantError } from '../core/stream-bot/twitch-auth.js';
import { createFollowing, compareFollows, toCsv, CACHE_MS } from '../core/stream-bot/following.js';
import { createFollowingRouter, RECONNECT_TWITCH } from '../dashboard/routes/studio-web-following.js';

/*
 * Following list and follow-back check (gaps #73, #74): core/stream-bot/following.js and dashboard/routes/studio-web-following.js
 * against a fake Twitch (fetch) and a fake Stream bot grant. No database, no network, no chat.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const ME = '900000001';
const OWNER = '100000000000000888';

const fol = (i) => ({ broadcaster_id: String(5000 + i), broadcaster_login: `followed_${i}`, broadcaster_name: `Followed_${i}`, followed_at: new Date(Date.UTC(2025, 0, 1) + i * 86400000).toISOString() });
const fan = (i) => ({ user_id: String(5000 + i), user_login: `followed_${i}`, user_name: `Followed_${i}`, followed_at: new Date(Date.UTC(2024, 0, 1) + i * 86400000).toISOString() });

/** A fake Helix. followed / followers: rows; live: ids live now. Records every call; `script` can override one response. */
function fakeTwitch({ followed = [], followers = [], live = [], pageSize = 100, script = [], remaining = 700, reset = null } = {}) {
    const calls = [];
    const res = (status, body, h = {}) => ({
        status, ok: status >= 200 && status < 300, json: async () => body,
        headers: { get: (k) => ({ 'ratelimit-remaining': String(h.remaining ?? remaining), 'ratelimit-reset': String(h.reset ?? reset ?? Math.floor(Date.now() / 1000) + 30) })[k.toLowerCase()] ?? null },
    });
    const page = (list, qs) => {
        const from = Number(qs.get('after') || 0);
        const n = Math.min(Number(qs.get('first') || 20), pageSize);
        const slice = list.slice(from, from + n);
        const next = from + n < list.length ? String(from + n) : null;
        return { data: slice, total: list.length, pagination: next ? { cursor: next } : {} };
    };
    async function fetchImpl(url, opts) {
        const u = new URL(url);
        calls.push({ path: u.pathname.replace('/helix', ''), qs: u.searchParams, auth: opts?.headers?.Authorization });
        const s = script.shift();
        if (s) return res(s.status, s.body || {}, s.headers || {});
        if (u.pathname === '/helix/channels/followed') {
            assert.equal(u.searchParams.get('user_id'), ME);
            return res(200, page(followed, u.searchParams));
        }
        if (u.pathname === '/helix/channels/followers') {
            assert.equal(u.searchParams.get('broadcaster_id'), ME);
            const one = u.searchParams.get('user_id');
            if (one) return res(200, { data: followers.filter((f) => f.user_id === one), total: followers.length });
            return res(200, page(followers, u.searchParams));
        }
        if (u.pathname === '/helix/streams') {
            const ids = u.searchParams.getAll('user_id');
            assert.ok(ids.length <= 100, 'at most 100 ids a call');
            return res(200, { data: ids.filter((id) => live.includes(id)).map((id) => ({ user_id: id, viewer_count: 42, game_name: 'Stardew Valley', started_at: '2026-11-23T01:00:00Z' })) });
        }
        return res(404, {});
    }
    return { fetchImpl, calls };
}

/** A fake Stream bot grant (twitch-auth.js token()). */
function fakeAuth(scopes = ['user:read:follows', 'moderator:read:followers']) {
    const seen = [];
    return {
        seen,
        token: async (pid, { need = [], force = false } = {}) => {
            seen.push({ pid, need, force });
            const missing = need.filter((s) => !scopes.includes(s));
            if (missing.length) throw new GrantError('missing_scope', `The Stream bot grant does not include ${missing.join(', ')}.`, { missing });
            return { token: force ? 'tok-2' : 'tok-1', userId: ME, login: 'maplehollow_tv', scopes };
        },
    };
}

function clock(start = Date.UTC(2026, 10, 23, 12)) {
    let t = start;
    return { now: () => t, sleep: async (ms) => { t += ms; clock.slept.push(ms); }, tick: (ms) => { t += ms; } };
}
clock.slept = [];

test('paging: every page of /channels/followed and /channels/followers is read, 100 at a time, newest follow first', async () => {
    const tw = fakeTwitch({ followed: Array.from({ length: 250 }, (_, i) => fol(i)), followers: Array.from({ length: 230 }, (_, i) => fan(i + 100)) });
    const f = createFollowing({ auth: fakeAuth(), fetchImpl: tw.fetchImpl, sleep: async () => {} });
    const r = await f.load(7);
    assert.equal(r.following.channels.length, 250);
    assert.equal(r.following.total, 250);
    assert.equal(r.following.truncated, false);
    assert.equal(r.following.channels[0].login, 'followed_249', 'newest followed first');
    const followedCalls = tw.calls.filter((c) => c.path === '/channels/followed');
    assert.equal(followedCalls.length, 3);
    assert.deepEqual(followedCalls.map((c) => c.qs.get('after')), [null, '100', '200']);
    assert.ok(followedCalls.every((c) => c.qs.get('first') === '100'));
    assert.equal(tw.calls.filter((c) => c.path === '/channels/followers').length, 3);
    assert.equal(r.followBack.ok, true);
    assert.equal(r.followBack.followersTotal, 230);
    assert.deepEqual(r.followBack.counts, { mutual: 150, youFollowOnly: 100, followYouOnly: 80, followers: 230 });   // followers: gap #71
    assert.equal(r.me.login, 'maplehollow_tv');
});

test('live now: /streams is asked in batches of at most 100 ids and marks the live channels', async () => {
    const tw = fakeTwitch({ followed: Array.from({ length: 250 }, (_, i) => fol(i)), live: ['5003', '5200'] });
    const f = createFollowing({ auth: fakeAuth(), fetchImpl: tw.fetchImpl, sleep: async () => {} });
    const r = await f.load(7);
    const streams = tw.calls.filter((c) => c.path === '/streams');
    assert.equal(streams.length, 3);
    assert.deepEqual(streams.map((c) => c.qs.getAll('user_id').length), [100, 100, 50]);
    assert.ok(streams.every((c) => c.qs.get('type') === 'live'));
    assert.equal(r.following.liveCount, 2);
    assert.deepEqual(r.following.channels.filter((c) => c.live).map((c) => c.id).sort(), ['5003', '5200']);
    assert.equal(r.following.channels.find((c) => c.id === '5003').live.game, 'Stardew Valley');
});

test('rate limits: a 429 waits for Ratelimit-Reset and retries; a low bucket waits before the next page; a 401 refreshes the token once', async () => {
    const c = clock();
    clock.slept = [];
    const resetAt = Math.floor(c.now() / 1000) + 5;
    const tw = fakeTwitch({
        followed: Array.from({ length: 150 }, (_, i) => fol(i)),
        script: [{ status: 429, headers: { reset: resetAt } }],   // first call refused
    });
    const auth = fakeAuth();
    const f = createFollowing({ auth, fetchImpl: tw.fetchImpl, sleep: c.sleep, now: c.now });
    const r = await f.load(7);
    assert.equal(r.following.channels.length, 150);
    assert.ok(clock.slept[0] >= 5000 && clock.slept[0] <= 5_500, `waited for the reset (${clock.slept[0]} ms)`);

    // Low bucket: Remaining at or under the reserve makes the next page wait.
    clock.slept = [];
    const low = fakeTwitch({ followed: Array.from({ length: 150 }, (_, i) => fol(i)), remaining: 2, reset: Math.floor(c.now() / 1000) + 3 });
    await createFollowing({ auth, fetchImpl: low.fetchImpl, sleep: c.sleep, now: c.now }).load(8);
    assert.ok(clock.slept.length >= 1 && clock.slept.every((ms) => ms > 0 && ms <= 60_000), 'paused for the bucket, never more than a minute');

    // 401 → one forced refresh, then the call is repeated with the new token.
    const a2 = fakeAuth();
    const t401 = fakeTwitch({ followed: [fol(1)], script: [{ status: 401 }] });
    const r2 = await createFollowing({ auth: a2, fetchImpl: t401.fetchImpl, sleep: async () => {} }).load(9);
    assert.equal(r2.following.channels.length, 1);
    assert.equal(a2.seen.filter((s) => s.force).length, 1);
    assert.equal(t401.calls[1].auth, 'Bearer tok-2');

    // Three 429s in a row: it gives up with plain words instead of looping.
    const always = fakeTwitch({ followed: [fol(1)], script: [{ status: 429 }, { status: 429 }, { status: 429 }, { status: 429 }] });
    await assert.rejects(createFollowing({ auth: fakeAuth(), fetchImpl: always.fetchImpl, sleep: async () => {} }).load(10), /limiting requests/);
});

test('a load stops at maxPages or its deadline and says the list is partial', async () => {
    const tw = fakeTwitch({ followed: Array.from({ length: 500 }, (_, i) => fol(i)) });
    const r = await createFollowing({ auth: fakeAuth(), fetchImpl: tw.fetchImpl, sleep: async () => {}, maxFollowedPages: 2 }).load(7);
    assert.equal(r.following.channels.length, 200);
    assert.equal(r.following.total, 500);
    assert.equal(r.following.truncated, true);

    // A huge follower list: read up to the cap, then each "you follow, they don't" channel is checked on its own.
    const big = fakeTwitch({ followed: [fol(1), fol(2), fol(3)], followers: [...Array.from({ length: 300 }, (_, i) => fan(1000 + i)), fan(3)] });
    const r2 = await createFollowing({ auth: fakeAuth(), fetchImpl: big.fetchImpl, sleep: async () => {}, maxFollowerPages: 1 }).load(7);
    assert.equal(r2.followBack.partial, true);
    assert.deepEqual(r2.followBack.lists.mutual.map((c) => c.id), ['5003'], 'found by the one-by-one check');
    assert.deepEqual(r2.followBack.lists.youFollowOnly.map((c) => c.id).sort(), ['5001', '5002']);
    assert.equal(big.calls.filter((c) => c.path === '/channels/followers' && c.qs.get('user_id')).length, 3);
});

test('set logic: follow you only, you follow only and mutual, each newest first', () => {
    const followers = [{ id: '1', login: 'a', followedAt: '2026-01-01T00:00:00Z' }, { id: '2', login: 'b', followedAt: '2026-03-01T00:00:00Z' }, { id: '3', login: 'c', followedAt: '2026-02-01T00:00:00Z' }, { id: '3', login: 'c' }];
    const following = [{ id: '2', login: 'b', followedAt: '2025-05-01T00:00:00Z' }, { id: '4', login: 'd', followedAt: '2025-01-01T00:00:00Z' }, { id: '5', login: 'e', followedAt: '2025-09-01T00:00:00Z' }];
    const s = compareFollows(followers, following);
    assert.deepEqual(s.followYouOnly.map((x) => x.id), ['3', '1']);
    assert.deepEqual(s.youFollowOnly.map((x) => x.id), ['5', '4']);
    assert.deepEqual(s.mutual.map((x) => [x.id, x.followedAt, x.theyFollowedAt]), [['2', '2025-05-01T00:00:00Z', '2026-03-01T00:00:00Z']]);
    assert.deepEqual(compareFollows([], []), { followYouOnly: [], youFollowOnly: [], mutual: [] });
    const every = compareFollows(followers, following);
    const ids = new Set([...every.followYouOnly, ...every.youFollowOnly, ...every.mutual].map((x) => x.id));
    assert.equal(ids.size, 5, 'every channel lands in exactly one list');
});

test('CSV: quoted, a formula is defused, links only for real logins', () => {
    const csv = toCsv([{ login: 'maple', name: '=HYPERLINK("x")', followedAt: '2026-01-01T00:00:00Z', live: { viewers: 3 } }, { login: 'bad login', name: 'Bad', followedAt: null }], 'following');
    const lines = csv.trim().split('\r\n');
    assert.equal(lines[0], '"Channel","Display name","You followed","Live now","Link"');
    assert.ok(lines[1].includes('"\'=HYPERLINK(""x"")"'), lines[1]);
    assert.ok(lines[1].endsWith('"yes","https://www.twitch.tv/maple"'));
    assert.ok(lines[2].endsWith('"",""'));
    assert.ok(toCsv([], 'mutual').startsWith('"Channel","Display name","You followed","They followed","Live now","Link"'));
});

test('cache: memory only, at most a few minutes, shared by concurrent callers; refresh reads Twitch again', async () => {
    const c = clock();
    const tw = fakeTwitch({ followed: [fol(1)], followers: [fan(1)] });
    const f = createFollowing({ auth: fakeAuth(), fetchImpl: tw.fetchImpl, sleep: async () => {}, now: c.now });
    assert.equal(f.cacheMs, CACHE_MS);
    assert.ok(CACHE_MS <= 5 * 60_000);
    const [a, b] = await Promise.all([f.load(7), f.load(7)]);
    assert.equal(a.following.count, 1);
    assert.equal(b.following.count, 1);
    const n = tw.calls.length;
    assert.equal(tw.calls.filter((x) => x.path === '/channels/followed').length, 1, 'two callers, one read');
    assert.equal((await f.load(7)).cached, true);
    assert.equal(tw.calls.length, n);
    await f.load(7, { refresh: true });
    assert.ok(tw.calls.length > n, 'refresh reads again');
    c.tick(CACHE_MS + 1);
    assert.equal(f.cacheSize(), 0, 'gone after three minutes');
    f.forget(7);
    // A longer cache cannot be asked for.
    assert.ok(createFollowing({ auth: fakeAuth(), cacheMs: 3_600_000 }).cacheMs <= 5 * 60_000);
});

// ── routes ──

function fakeSb({ scopes, profile = true } = {}) {
    const storeCalls = [];
    const auth = fakeAuth(scopes);
    // Only reads are allowed: any other store method is recorded and fails the test below.
    const store = new Proxy({
        getProfileByOwner: async (o) => (profile && o === OWNER ? { id: 7, ownerDiscordId: OWNER } : null),
    }, { get(t, k) { if (typeof k === 'string' && k !== 'then') storeCalls.push(k); return t[k] || (async () => { throw new Error(`unexpected store call ${String(k)}`); }); } });
    return { box: { store, auth }, storeCalls };
}
function appWith({ user = { id: OWNER, username: 'juniper' }, theme = 'dark', scopes, twitch, profile } = {}) {
    const { box, storeCalls } = fakeSb({ scopes, profile });
    const tw = twitch || fakeTwitch({ followed: Array.from({ length: 12 }, (_, i) => fol(i)), followers: Array.from({ length: 10 }, (_, i) => fan(i + 5)), live: ['5007'] });
    const a = express();
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; res.locals.uiTheme = theme; next(); });
    a.use('/', createFollowingRouter({ getSb: async () => box, makeFollowing: (o) => createFollowing({ ...o, fetchImpl: tw.fetchImpl, sleep: async () => {} }) }));
    return { a, tw, storeCalls };
}
function req(a, method, url) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url }, (res) => {
                let s = '';
                res.on('data', (c) => { s += c; });
                res.on('end', () => { srv.close(); let j = null; try { j = JSON.parse(s); } catch { /* HTML or CSV */ } resolve({ status: res.statusCode, body: j, text: s, headers: res.headers }); });
            });
            r.on('error', (e) => { srv.close(); reject(e); });
            r.end();
        });
    });
}

test('signed out: the API answers 401 and the page sends the visitor to sign in', async () => {
    const { a } = appWith({ user: null });
    assert.equal((await req(a, 'GET', '/stream/bot/api/following')).status, 401);
    assert.equal((await req(a, 'GET', '/stream/bot/api/following.csv')).status, 401);
    const p = await req(a, 'GET', '/studio/web/following');
    assert.equal(p.status, 302);
    assert.equal(p.headers.location, `/auth/discord?returnTo=${encodeURIComponent('/studio/web/following')}`);
});

test('API: the list, counts, live badge and the three follow-back tabs', async () => {
    const { a } = appWith();
    const r = await req(a, 'GET', '/stream/bot/api/following');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.body.following.total, 12);
    assert.equal(r.body.following.liveCount, 1);
    assert.equal(r.body.following.channels.find((c) => c.id === '5007').live.viewers, 42);
    assert.deepEqual(r.body.followBack.counts, { followYouOnly: 3, youFollowOnly: 5, mutual: 7, followers: 10 });   // followers: gap #71
    assert.equal(r.body.followBack.lists.mutual.length, 7);
    const csv = await req(a, 'GET', '/stream/bot/api/following.csv?list=youFollowOnly');
    assert.equal(csv.status, 200);
    assert.match(csv.headers['content-type'], /text\/csv/);
    assert.match(csv.headers['content-disposition'], /^attachment; filename="twitch-you-follow-not-following-you-\d{4}-\d{2}-\d{2}\.csv"$/);
    assert.equal(csv.text.trim().split('\r\n').length, 6, 'header + 5 rows');
    const all = await req(a, 'GET', '/stream/bot/api/following.csv?list=nonsense');
    assert.equal(all.text.trim().split('\r\n').length, 13, 'an unknown list falls back to the following list');
});

test('nothing is persisted: no database, no store writes, no channel names in any log line', async () => {
    // The two files never reach the database (no pool import, no SQL) and never log a list.
    for (const f of ['core/stream-bot/following.js', 'dashboard/routes/studio-web-following.js']) {
        const src = read(f);
        assert.ok(!/utils\/db\.js|from ['"]mysql2|redis|localStorage|writeFile|appendFile/.test(src), `${f}: no database, Redis or file`);
        assert.ok(!/\b(INSERT|UPDATE|REPLACE)\s+(INTO\s+)?[a-z_`]|\bDELETE\s+FROM\b/i.test(src), `${f}: no SQL writes`);
    }
    assert.ok(!/localStorage|sessionStorage|indexedDB/.test(read('dashboard/public/js/studio-web/following.js')), 'the page keeps the lists in memory only');

    const lines = [];
    const orig = {};
    for (const lvl of ['error', 'warn', 'info', 'debug', 'verbose', 'log']) {
        orig[lvl] = logger[lvl];
        logger[lvl] = (...args) => { lines.push(JSON.stringify(args)); };
    }
    const origConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    for (const k of Object.keys(origConsole)) console[k] = (...args) => { lines.push(JSON.stringify(args)); };
    try {
        // A normal load, a refused page (so the warn path runs) and a CSV.
        const tw = fakeTwitch({ followed: Array.from({ length: 12 }, (_, i) => fol(i)), followers: Array.from({ length: 10 }, (_, i) => fan(i + 5)), script: [] });
        const { a, storeCalls } = appWith({ twitch: tw });
        assert.equal((await req(a, 'GET', '/stream/bot/api/following')).status, 200);
        assert.equal((await req(a, 'GET', '/stream/bot/api/following.csv?list=mutual')).status, 200);
        const bad = fakeTwitch({ followed: [fol(1)], script: [{ status: 500, body: { message: 'boom' } }] });
        const b = appWith({ twitch: bad });
        assert.equal((await req(b.a, 'GET', '/stream/bot/api/following')).status, 502);
        assert.deepEqual([...new Set([...storeCalls, ...b.storeCalls])], ['getProfileByOwner'], 'the store is only read');
    } finally {
        for (const [lvl, fn] of Object.entries(orig)) logger[lvl] = fn;
        Object.assign(console, origConsole);
    }
    const all = lines.join('\n');
    for (let i = 0; i < 20; i++) {
        assert.ok(!all.includes(`followed_${i}`), `no login in the logs (${i})`);
        assert.ok(!all.includes(`"${5000 + i}"`), `no channel id in the logs (${i})`);
    }
});

test('missing user:read:follows: 409 with the scope-plan reconnect prompt; no Twitch call is made', async () => {
    const { a, tw } = appWith({ scopes: ['moderator:read:followers'] });
    const r = await req(a, 'GET', '/stream/bot/api/following');
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'missing_scope');
    assert.equal(r.body.scope, 'user:read:follows');
    assert.equal(r.body.message, 'Reconnect Twitch to enable the following list and follow-back check.');
    assert.equal(r.body.reconnectHref, RECONNECT_TWITCH);
    assert.equal(tw.calls.length, 0);
    assert.equal((await req(a, 'GET', '/stream/bot/api/following.csv')).status, 409);
});

test('missing moderator:read:followers: the following list still shows; the follow-back check carries its own prompt', async () => {
    const { a, tw } = appWith({ scopes: ['user:read:follows'] });
    const r = await req(a, 'GET', '/stream/bot/api/following');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.following.total, 12);
    assert.equal(r.body.followBack.ok, false);
    assert.equal(r.body.followBack.error, 'missing_scope');
    assert.equal(r.body.followBack.message, 'Reconnect Twitch to enable the follow-back check.');
    assert.equal(r.body.followBack.reconnectHref, RECONNECT_TWITCH);
    assert.equal(tw.calls.filter((c) => c.path === '/channels/followers').length, 0);
    const csv = await req(a, 'GET', '/stream/bot/api/following.csv?list=mutual');
    assert.equal(csv.status, 409);
    assert.equal(csv.body.message, 'Reconnect Twitch to enable the follow-back check.');
});

test('no stream bot profile: a plain 409 pointing at Connections, and no profile is created', async () => {
    const { a, storeCalls } = appWith({ profile: false });
    const r = await req(a, 'GET', '/stream/bot/api/following');
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'no_profile');
    assert.equal(r.body.reconnectHref, '/stream/bot/connections');
    assert.deepEqual(storeCalls, ['getProfileByOwner']);
});

test('the page renders in Dark, Light and Sand with no inline script, and both menus link it', async () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const { a } = appWith({ theme });
        const r = await req(a, 'GET', '/studio/web/following');
        assert.equal(r.status, 200, r.text.slice(0, 300));
        assert.ok(r.text.includes(`data-theme="${theme}"`));
        assert.ok(r.text.includes('src="/js/studio-web/following.js"'));
        assert.ok(r.text.includes('aria-current="page"'), 'the menu marks this page');
    }
    assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(read('dashboard/views/studio-web-following.ejs')), 'no inline script in the view');
    assert.ok(!/\sstyle="/.test(read('dashboard/views/studio-web-following.ejs')), 'no inline colours');
    assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(read('dashboard/public/js/studio-web/following.js')), 'the script writes text only');
    assert.ok(read('dashboard/views/partials/studio-web-shell-open.ejs').includes("'/studio/web/following'"));
    assert.ok(read('dashboard/views/stream-bot/_tabs.ejs').includes("'/studio/web/following'"));
    assert.ok(!/follow(?:s)? (?:back )?automatically|auto-?follow|unfollow (?:for|them)/i.test(read('dashboard/views/studio-web-following.ejs')), 'no follow or unfollow actions');
});
