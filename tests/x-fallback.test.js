/*
 * X cookie fallback (core/feeds/x-fallback.js, 2026-11-23): the chain order in getUserTweetsDetailed, the rate budget
 * (3 min per account, 20 / 15 min, 600 / day, jitter, 429 back-off), the stop on an expired / locked session (nothing
 * is sent until a new cookie is saved), the cookie never reaching a log line, an error or the status API, and the
 * converted tweets having FxTwitter's shape. DB-free and network-free: an in-memory store and a fake X client.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

if (!process.env.BOT_ENCRYPTION_KEY) process.env.BOT_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
const { EncryptionService } = await import('../utils/encryption.js');
const sf = await import('../utils/secret-field.js');
sf._setCipherForTests(new EncryptionService({ BOT_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex') }));
const xf = await import('../core/feeds/x-fallback.js');
const { getUserTweetsDetailed, fxStatusToTweet } = await import('../utils/platforms/twitter-api.js');
const { default: realLogger } = await import('../utils/logger.js');
const { ERR, STATUS, LIMITS } = xf;

// made up per run (random hex in the shape X uses), so no token-looking literal sits in the repository
const AUTH = crypto.randomBytes(20).toString('hex');
const AUTH2 = crypto.randomBytes(20).toString('hex');
const CT0 = crypto.randomBytes(48).toString('hex');
const TWID = 'u%3D1234567890123456789';
test.after(() => { sf._setCipherForTests(null); xf._configureForTests({}); });

// ---------------------------------------------------------------- fakes
function memStore() {
    const s = { row: { id: 1, enabled: 0, status: STATUS.NOT_CONFIGURED }, calls: [] };
    return {
        s,
        async load() { return { ...s.row }; },
        async patch(f) { Object.assign(s.row, f); },
        async calls(since) { return s.calls.filter(c => c.at >= since).map(c => ({ handle: c.handle, at: c.at })); },
        async addCall(handle, at) { s.calls.push({ handle, at, outcome: 'pending' }); return s.calls.length - 1; },
        async setOutcome(id, o) { if (s.calls[id]) s.calls[id].outcome = o; },
    };
}

/** A rettiwt-like Tweet. */
function xTweet(id, extra = {}) {
    return { id, fullText: `post ${id}`, createdAt: '2026-11-20T10:00:00.000Z', url: `https://x.com/wolfzgangz/status/${id}`,
        tweetBy: { userName: 'wolfzgangz', fullName: 'Wolfzgangz', profileImage: 'https://pbs.twimg.com/a.jpg' },
        likeCount: 3, retweetCount: 1, replyCount: 2, media: [], raw: { legacy: { entities: {} } }, ...extra };
}

function fakeClient({ timeline = async () => ({ tweets: [xTweet('300'), xTweet('200')], pinnedId: null, rate: null }), userId = async (h) => `id-${h}` } = {}) {
    const sent = [];
    const factory = async (creds) => {
        sent.push({ kind: 'client', creds });
        return {
            async userId(h) { sent.push({ kind: 'userId', h }); return userId(h); },
            async timeline(id, n) { sent.push({ kind: 'timeline', id, n }); return timeline(id, n); },
        };
    };
    return { sent, factory };
}

function capLog() {
    const lines = [];
    const rec = (lvl) => (...a) => lines.push(`${lvl} ${a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`);
    return { lines, debug: rec('debug'), info: rec('info'), warn: rec('warn'), error: rec('error') };
}

function setup({ enabled = true, client = fakeClient(), now = 1_800_000_000_000, env = {}, withCookie = true } = {}) {
    const store = memStore();
    const log = capLog();
    const waits = [];
    const clock = { t: now };
    xf._configureForTests({ store, clientFactory: client.factory, now: () => clock.t, wait: async (ms) => { waits.push(ms); },
        rand: () => 0.5, env, log });
    const ready = (async () => {
        if (withCookie) await xf.saveCookie({ authToken: AUTH, ct0: CT0, twid: TWID });
        if (enabled) await xf.setEnabled(true);
    })();
    return { store, log, waits, clock, client, ready };
}

// ---------------------------------------------------------------- the rate budget (pure)
test('budget: one fetch per account every 3 minutes, 20 per 15 minutes, 600 per day', () => {
    const now = 10_000_000_000;
    assert.equal(xf.checkBudget([], 'a', now).ok, true);
    const cd = xf.checkBudget([{ handle: 'a', at: now - 60_000 }], 'a', now);
    assert.equal(cd.reason, ERR.COOLDOWN);
    assert.equal(cd.retryAt, now - 60_000 + LIMITS.perAccountMs);
    assert.equal(xf.checkBudget([{ handle: 'a', at: now - LIMITS.perAccountMs }], 'a', now).ok, true, 'exactly 3 min later is allowed');
    assert.equal(xf.checkBudget([{ handle: 'b', at: now - 1000 }], 'a', now).ok, true, 'another account is not cooling down');

    const window = Array.from({ length: 20 }, (_, i) => ({ handle: `h${i}`, at: now - 14 * 60_000 + i }));
    assert.equal(xf.checkBudget(window, 'a', now).reason, ERR.BUDGET);
    assert.equal(xf.checkBudget(window.slice(1), 'a', now).ok, true, '19 in the window leaves room for one');
    assert.equal(xf.checkBudget(window.slice(1), 'a', now, LIMITS, 2).reason, ERR.BUDGET, 'a lookup + timeline needs two');

    const day = Array.from({ length: 600 }, (_, i) => ({ handle: `d${i}`, at: now - 20 * 3600_000 + i }));
    assert.equal(xf.checkBudget(day, 'a', now).reason, ERR.BUDGET);
    assert.equal(xf.checkBudget(day.slice(1), 'a', now).ok, true);
});

// ---------------------------------------------------------------- error classes
test('X errors reduce to a class: auth, lock, rate limit, not found, upstream', () => {
    assert.equal(xf.classifyX(401), ERR.SESSION);
    assert.equal(xf.classifyX(403), ERR.SESSION);
    assert.equal(xf.classifyX(200, [353]), ERR.SESSION, 'csrf mismatch');
    assert.equal(xf.classifyX(403, [326]), ERR.LOCKED);
    assert.equal(xf.classifyX(403, [64]), ERR.LOCKED);
    assert.equal(xf.classifyX(429), ERR.RATE_LIMITED);
    assert.equal(xf.classifyX(200, [88]), ERR.RATE_LIMITED);
    assert.equal(xf.classifyX(200, [50]), ERR.NOT_FOUND);
    assert.equal(xf.classifyX(500), ERR.UPSTREAM);
    assert.equal(xf.classifyX(null), ERR.UPSTREAM);

    const axiosLike = { message: `Request failed auth_token=${AUTH}`, config: { headers: { cookie: `auth_token=${AUTH}; ct0=${CT0}`, 'x-csrf-token': CT0 } },
        response: { status: 429, headers: { 'x-rate-limit-reset': '1800000900' }, data: { errors: [{ code: 88, message: 'Rate limit exceeded' }] } } };
    const e = xf.toXError(axiosLike);
    assert.equal(e.cls, ERR.RATE_LIMITED);
    assert.equal(e.resetMs, 1_800_000_900_000);
    assert.equal(e.message, ERR.RATE_LIMITED);
    const dump = JSON.stringify({ ...e, message: e.message, stack: e.stack });
    assert.ok(!dump.includes(AUTH) && !dump.includes(CT0), 'the reduced error carries no cookie');
    assert.equal(xf.toXError({ name: 'TWITTER_ERROR', status: 200, details: [{ code: 326 }] }).cls, ERR.LOCKED, "rettiwt's TwitterError");
    assert.equal(xf.toXError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })).cls, ERR.UPSTREAM);
});

test('pasted cookies are cleaned and checked; bad input is refused without echoing it', () => {
    const ok = xf.parseCookieInput({ authToken: ` auth_token=${AUTH}; `, ct0: `"${CT0}"` });
    assert.deepEqual(ok, { ok: true, authToken: AUTH, ct0: CT0, twid: null });
    assert.equal(xf.parseCookieInput({ authToken: AUTH, ct0: CT0, twid: '"u=99"' }).twid, 'u%3D99');
    assert.equal(xf.parseCookieInput({ authToken: AUTH, ct0: CT0, twid: 'nope' }).ok, false);
    const bad = xf.parseCookieInput({ authToken: 'has spaces in it and more', ct0: CT0 });
    assert.equal(bad.ok, false);
    assert.ok(!bad.error.includes('has spaces'));
    assert.equal(xf.parseCookieInput({ authToken: AUTH, ct0: 'x' }).ok, false);
});

// ---------------------------------------------------------------- chain order
const fxOk = (tweets) => async () => ({ tweets, ok: true, status: 200 });
const fxFail = (status = 404) => async () => ({ tweets: [], ok: false, status });
const one = (id) => [{ id, text: 't', author: { username: 'u' } }];

test('chain: FxTwitter answers -> the fallback is never asked', async () => {
    let asked = 0;
    const r = await getUserTweetsDetailed('chain_fx_ok', 20, { chain: { fx: fxOk(one('1')), fallback: async () => { asked++; return { ok: true, tweets: one('9') }; } } });
    assert.equal(r.source, 'fxtwitter');
    assert.equal(asked, 0);
    const again = await getUserTweetsDetailed('chain_fx_ok', 20, { chain: { fx: fxFail(), fallback: async () => { asked++; return { ok: false, tweets: [] }; } } });
    assert.equal(again.source, 'cache', 'a cached answer comes first');
});

test('chain: an empty FxTwitter answer is not a failure (no fallback request)', async () => {
    let asked = 0;
    const r = await getUserTweetsDetailed('chain_fx_empty', 20, { chain: { fx: fxOk([]), fallback: async () => { asked++; return { ok: true, tweets: [] }; } } });
    assert.deepEqual([r.ok, r.source, asked], [true, 'fxtwitter', 0]);
});

test('chain: FxTwitter fails -> fallback serves (source x-web), and the mirrors are not asked', async () => {
    const order = [];
    const r = await getUserTweetsDetailed('chain_fb', 20, { chain: {
        fx: async () => { order.push('fx'); return { tweets: [], ok: false, status: 404 }; },
        fallback: async () => { order.push('fallback'); return { ok: true, tweets: one('7') }; },
        rss: async () => { order.push('rss'); return one('8'); },
    } });
    assert.deepEqual(order, ['fx', 'fallback']);
    assert.deepEqual([r.ok, r.source, r.tweets[0].id], [true, 'x-web', '7']);
});

test('chain: fallback cannot serve -> mirrors -> skip with a clear reason', async () => {
    const order = [];
    const r = await getUserTweetsDetailed('chain_rss', 20, { chain: {
        fx: async () => { order.push('fx'); return { tweets: [], ok: false, status: 503 }; },
        fallback: async () => { order.push('fallback'); return { ok: false, tweets: [], reason: ERR.BUDGET }; },
        rss: async () => { order.push('rss'); return one('5'); },
    } });
    assert.deepEqual(order, ['fx', 'fallback', 'rss']);
    assert.equal(r.source, 'rss');

    const skip = await getUserTweetsDetailed('chain_skip', 20, { chain: { fx: fxFail(404), fallback: async () => ({ ok: false, tweets: [], reason: ERR.SESSION }), rss: async () => null } });
    assert.equal(skip.ok, false);
    assert.equal(skip.source, 'none');
    assert.equal(skip.fallback, ERR.SESSION);
    assert.equal(skip.soft, true, 'an FxTwitter 404 run stays a quiet failure');
    assert.match(skip.error, /FxTwitter 404; fallback_session_invalid/);

    const thrown = await getUserTweetsDetailed('chain_throw', 20, { chain: { fx: fxFail(500), fallback: async () => { throw new Error('boom'); }, rss: async () => null } });
    assert.equal(thrown.fallback, ERR.UPSTREAM, 'a throwing fallback is a skip, not a crash');
});

// ---------------------------------------------------------------- the fallback itself
test('shipped off: no cookie / switch off / staging -> nothing is sent to X', async () => {
    let t = setup({ withCookie: false, enabled: false }); await t.ready;
    assert.equal((await xf.fetchViaXFallback('wolfzgangz')).reason, ERR.NOT_CONFIGURED);
    t = setup({ enabled: false }); await t.ready;
    assert.equal((await xf.fetchViaXFallback('wolfzgangz')).reason, ERR.DISABLED);
    assert.equal(t.client.sent.length, 0);
    assert.equal(t.store.s.row.enabled, 0, 'saving a cookie does not switch it on');
    t = setup({ env: { CF_STAGING: '1' } }); await t.ready;
    assert.equal((await xf.fetchViaXFallback('wolfzgangz')).reason, ERR.STAGING);
    assert.equal(t.client.sent.length, 0);
});

test('a fallback read: jittered, recorded, converted, pinned post dropped, status OK', async () => {
    const client = fakeClient({ timeline: async () => ({ tweets: [xTweet('100'), xTweet('300'), xTweet('200')], pinnedId: '100', rate: { remaining: 40, resetMs: 0 } }) });
    const t = setup({ client }); await t.ready;
    const r = await xf.fetchViaXFallback('@WolfzGangz', 20);
    assert.equal(r.ok, true);
    assert.deepEqual(r.tweets.map(x => x.id), ['300', '200'], 'the pinned post X lists first is dropped');
    assert.equal(r.tweets[0].source, 'x-web');
    assert.deepEqual(client.sent.map(s => s.kind), ['client', 'userId', 'timeline']);
    assert.equal(client.sent[0].creds.twid, TWID, 'the client signs in with the pasted twid');
    assert.equal(t.store.s.calls.length, 2, 'every request to X is counted');
    assert.ok(t.store.s.calls.every(c => c.outcome === 'ok'));
    assert.equal(t.waits.length, 2);
    assert.ok(t.waits.every(ms => ms >= LIMITS.jitterMinMs && ms <= LIMITS.jitterMaxMs), 'each request waits a random pause');
    assert.equal(t.store.s.row.status, STATUS.OK);

    // within 3 minutes the same account is refused without a request; another account is allowed
    t.clock.t += 60_000;
    assert.equal((await xf.fetchViaXFallback('wolfzgangz')).reason, ERR.COOLDOWN);
    assert.equal(client.sent.filter(s => s.kind === 'timeline').length, 1);
    assert.equal((await xf.fetchViaXFallback('ace_squall')).ok, true);
    t.clock.t += LIMITS.perAccountMs;
    assert.equal((await xf.fetchViaXFallback('wolfzgangz')).ok, true, 'after 3 minutes it may read again');
    assert.equal(client.sent.filter(s => s.kind === 'userId').length, 2, 'the user id is looked up once per account');
});

test('rate limit: a 429 pauses every request until X resets; a nearly spent window pauses too', async () => {
    let mode = '429';
    const client = fakeClient({ timeline: async () => {
        if (mode === '429') throw { response: { status: 429, headers: { 'x-rate-limit-reset': String((1_800_000_000_000 + 600_000) / 1000) }, data: {} } };
        return { tweets: [xTweet('1')], pinnedId: null, rate: { remaining: 1, resetMs: 1_800_000_000_000 + 3_000_000 } };
    } });
    const t = setup({ client }); await t.ready;
    const r = await xf.fetchViaXFallback('wolfzgangz');
    assert.equal(r.reason, ERR.RATE_LIMITED);
    assert.equal(t.store.s.row.status, STATUS.RATE_LIMITED);
    assert.equal(t.store.s.row.rate_limited_until, 1_800_000_000_000 + 600_000);
    const before = client.sent.length;
    t.clock.t += 5 * 60_000;
    assert.equal((await xf.fetchViaXFallback('ace_squall')).reason, ERR.RATE_LIMITED);
    assert.equal((await xf.testXFallback(['ace_squall'])).result, ERR.RATE_LIMITED, 'Test now waits for the reset too');
    assert.equal(client.sent.length, before, 'nothing sent while paused');
    assert.ok(t.log.lines.some(l => l.startsWith('warn') && l.includes('rate limit')));

    t.clock.t = 1_800_000_000_000 + 600_001;
    mode = 'ok';
    const ok = await xf.fetchViaXFallback('ace_squall');
    assert.equal(ok.ok, true);
    assert.equal(t.store.s.row.status, STATUS.OK);
    assert.equal(t.store.s.row.rate_limited_until, 1_800_000_000_000 + 3_000_000, 'remaining <= 1: pause until the window resets');
    assert.equal((await xf.fetchViaXFallback('crispy18live')).reason, ERR.RATE_LIMITED);
});

test('budget across the day: the 20-per-15-minutes cap refuses before any request is sent', async () => {
    const t = setup(); await t.ready;
    for (let i = 0; i < 20; i++) t.store.s.calls.push({ handle: `other${i}`, at: t.clock.t - 60_000, outcome: 'ok' });
    const r = await xf.fetchViaXFallback('wolfzgangz');
    assert.equal(r.reason, ERR.BUDGET);
    assert.ok(r.retryAt > t.clock.t);
    assert.equal(t.client.sent.length, 0);
});

for (const [name, err, cls] of [
    ['401 (expired session)', { response: { status: 401, data: { errors: [{ code: 32 }] } } }, ERR.SESSION],
    ['locked account', { response: { status: 403, data: { errors: [{ code: 326 }] } } }, ERR.LOCKED],
    ['suspended account', { response: { status: 403, data: { errors: [{ code: 64 }] } } }, ERR.LOCKED],
]) {
    test(`expiry: ${name} stops the session; nothing is retried until a new cookie is saved`, async () => {
        let calls = 0;
        const client = fakeClient({ timeline: async () => { calls++; throw err; } });
        const t = setup({ client }); await t.ready;
        const r = await xf.fetchViaXFallback('wolfzgangz');
        assert.equal(r.reason, cls);
        assert.equal(t.store.s.row.status, STATUS.NEEDS_NEW_COOKIE);
        assert.equal(t.store.s.row.last_error, cls);
        assert.ok(t.log.lines.some(l => l.startsWith('warn') && l.includes('paste a new cookie')));

        for (let i = 0; i < 5; i++) {
            t.clock.t += 60 * 60_000;
            assert.equal((await xf.fetchViaXFallback(i % 2 ? 'ace_squall' : 'wolfzgangz')).reason, cls);
        }
        assert.equal((await xf.testXFallback(['wolfzgangz'])).result, cls, 'Test now does not send either');
        assert.equal(calls, 1, 'one request, then none');

        await xf.saveCookie({ authToken: AUTH2, ct0: CT0, twid: TWID });
        assert.equal(t.store.s.row.status, STATUS.UNTESTED);
        await xf.fetchViaXFallback('crispy18live');
        assert.equal(calls, 2, 'a new cookie re-opens it');
    });
}

test('a cookie that no key opens stops the session instead of sending anything', async () => {
    const t = setup(); await t.ready;
    t.store.s.row.cookie_sealed = 'enc1:00:00:00';
    const r = await xf.fetchViaXFallback('wolfzgangz');
    assert.equal(r.reason, ERR.UNREADABLE);
    assert.equal(t.store.s.row.status, STATUS.NEEDS_NEW_COOKIE);
    assert.equal(t.client.sent.length, 0);
});

test('Test now: works while switched off, skips accounts cooling down, records only the result class', async () => {
    const t = setup({ enabled: false }); await t.ready;
    t.store.s.calls.push({ handle: 'wolfzgangz', at: t.clock.t - 1000, outcome: 'ok' });
    const r = await xf.testXFallback(['@WolfzGangz', 'ace_squall']);
    assert.deepEqual([r.ok, r.result, r.handle], [true, 'ok', 'ace_squall']);
    assert.equal(t.store.s.row.last_test_result, 'ok');
    assert.equal((await xf.testXFallback([])).result, 'no_tracked_account');
});

// ---------------------------------------------------------------- the cookie stays secret
test('the cookie is never logged, never in an error, never in the status API, and stored sealed', async () => {
    const real = [];
    const saved = {};
    for (const lvl of ['debug', 'info', 'warn', 'error']) {
        saved[lvl] = realLogger[lvl];
        realLogger[lvl] = (...a) => { real.push(a.map(x => { try { return typeof x === 'string' ? x : JSON.stringify(x); } catch { return String(x); } }).join(' ')); };
    }
    try {
        const leaky = { message: `bad auth_token=${AUTH}`, config: { headers: { cookie: `auth_token=${AUTH}; ct0=${CT0}`, 'x-csrf-token': CT0 } },
            response: { status: 500, headers: {}, data: { errors: [{ code: 131, message: `ct0=${CT0}` }] } } };
        let mode = 'upstream';
        const client = fakeClient({ timeline: async () => {
            if (mode === 'upstream') throw leaky;
            if (mode === 'ok') return { tweets: [xTweet('1')], pinnedId: null, rate: null };
            throw { ...leaky, response: { ...leaky.response, status: 401 } };
        } });
        const t = setup({ client }); await t.ready;
        const r1 = await xf.fetchViaXFallback('wolfzgangz');
        t.clock.t += 10 * 60_000; mode = 'ok';
        const r2 = await xf.fetchViaXFallback('wolfzgangz');
        t.clock.t += 10 * 60_000; mode = 'auth';
        const r3 = await xf.fetchViaXFallback('wolfzgangz');
        const status = await xf.publicStatus();
        // the chain's own logs, with the real logger
        await getUserTweetsDetailed('secret_chain', 20, { chain: { fx: fxFail(500), fallback: (u, n) => xf.fetchViaXFallback(u, n), rss: async () => null } });

        const everything = [...t.log.lines, ...real, JSON.stringify([r1, r2, r3, status]), String(t.store.s.row.status), JSON.stringify(t.store.s.calls)].join('\n');
        assert.ok(t.log.lines.length > 3, 'the fallback did log');
        assert.ok(!everything.includes(AUTH), 'auth_token appears nowhere');
        assert.ok(!everything.includes(CT0), 'ct0 appears nowhere');
        assert.ok(String(t.store.s.row.cookie_sealed).startsWith('enc1:'), 'stored sealed');
        assert.ok(!String(t.store.s.row.cookie_sealed).includes(AUTH));
        assert.equal('cookie_sealed' in status, false);
        assert.deepEqual(Object.keys(status).sort(), ['budget', 'configured', 'enabled', 'lastError', 'lastErrorAt', 'lastOkAt', 'lastTestAt', 'lastTestResult', 'pausedUntil', 'savedAt', 'staging', 'status'].sort());
        assert.equal(r3.reason, ERR.SESSION);
    } finally {
        for (const lvl of Object.keys(saved)) realLogger[lvl] = saved[lvl];
    }
});

// ---------------------------------------------------------------- output parity with FxTwitter
test('parity: a fallback tweet has exactly the FxTwitter shape and values', () => {
    const fx = fxStatusToTweet({
        id: '2107216803294495034', url: 'https://x.com/wolfzgangz/status/2107216803294495034', text: 'Fortnitemares glitch? https://example.com/a & more',
        author: { screen_name: 'wolfzgangz', name: 'Wolfzgangz', avatar_url: 'https://pbs.twimg.com/a.jpg' },
        created_timestamp: 1791234610, likes: 3, reposts: 1, replies: 2, replying_to: null, reposted_by: null,
        media: { photos: [{ url: 'https://pbs.twimg.com/media/x.jpg' }], videos: [{ url: 'https://video.twimg.com/v.mp4', thumbnail_url: 'https://pbs.twimg.com/t.jpg' }] },
    }, 'wolfzgangz');
    const xw = xf.xTweetToTweet({
        id: '2107216803294495034', url: 'https://x.com/wolfzgangz/status/2107216803294495034',
        fullText: 'Fortnitemares glitch? https://t.co/abc &amp; more https://t.co/media1',
        createdAt: new Date(1791234610 * 1000).toISOString(),
        tweetBy: { userName: 'wolfzgangz', fullName: 'Wolfzgangz', profileImage: 'https://pbs.twimg.com/a.jpg' },
        likeCount: 3, retweetCount: 1, replyCount: 2,
        media: [{ type: 'PHOTO', url: 'https://pbs.twimg.com/media/x.jpg' }, { type: 'VIDEO', url: 'https://video.twimg.com/v.mp4', thumbnailUrl: 'https://pbs.twimg.com/t.jpg' }],
        raw: { legacy: { entities: { urls: [{ url: 'https://t.co/abc', expanded_url: 'https://example.com/a' }], media: [{ url: 'https://t.co/media1' }] } } },
    }, 'wolfzgangz');
    assert.deepEqual(Object.keys(xw).sort(), Object.keys(fx).sort());
    assert.deepEqual({ ...xw, source: 'fxtwitter' }, fx, 'identical apart from the source label');
    assert.equal(xw.source, 'x-web');
});

test('parity: a repost keeps the original author and id; a reply is marked; GIFs are videos', () => {
    const rt = xf.xTweetToTweet({ id: '99', fullText: 'RT @HYPEX: leak', tweetBy: { userName: 'wolfzgangz' },
        retweetedTweet: { id: '1', fullText: 'leak', createdAt: '2026-01-01T00:00:00.000Z', tweetBy: { userName: 'HYPEX', fullName: 'HYPEX' },
            media: [{ type: 'GIF', url: 'https://video.twimg.com/g.mp4' }] } }, 'wolfzgangz');
    const fx = fxStatusToTweet({ id: '1', text: 'leak', author: { screen_name: 'HYPEX', name: 'HYPEX' }, created_timestamp: Date.parse('2026-01-01') / 1000,
        reposted_by: { screen_name: 'wolfzgangz' } }, 'wolfzgangz');
    assert.deepEqual([rt.id, rt.author.username, rt.url, rt.is_retweet, rt.text], [fx.id, fx.author.username, fx.url, fx.is_retweet, fx.text]);
    assert.deepEqual(rt.media, [{ type: 'video', url: 'https://video.twimg.com/g.mp4', thumbnail: null }]);
    const reply = xf.xTweetToTweet({ id: '2', fullText: '@x hi', replyTo: '1', tweetBy: { userName: 'wolfzgangz' } }, 'wolfzgangz');
    assert.deepEqual([reply.is_reply, reply.media], [true, []]);
});

test('pinned post: found in a raw UserTweets answer; only its first appearance is dropped', () => {
    const raw = { data: { user: { result: { timeline: { timeline: { instructions: [
        { type: 'TimelineClearCache' },
        { type: 'TimelinePinEntry', entry: { content: { itemContent: { tweet_results: { result: { rest_id: '42' } } } } } },
        { type: 'TimelineAddEntries', entries: [] },
    ] } } } } } };
    assert.equal(xf.pinnedIdFrom(raw), '42');
    assert.equal(xf.pinnedIdFrom({}), null);
    assert.deepEqual(xf.withoutPinned([{ id: '42' }, { id: '50' }, { id: '42' }], '42').map(t => t.id), ['50', '42']);
    assert.deepEqual(xf.withoutPinned([{ id: '50' }], null).map(t => t.id), ['50']);
});

// ---------------------------------------------------------------- 2026-11-23: twid, retired endpoints, step diagnostics
test('twid: DevTools forms are accepted; anything else is refused', () => {
    for (const v of ['u%3D123', 'u=123', '"u=123"', 'twid=u%3D123;', ' 123 ']) assert.equal(xf.parseTwid(v), 'u%3D123', v);
    for (const v of ['', 'abc', 'u%3Dx', null]) assert.equal(xf.parseTwid(v), null, String(v));
});

test('cause of the 2026-11-23 failure: a cookie without twid sends nothing and says fallback_needs_twid', async () => {
    const t = setup(); await t.ready;
    // a cookie saved by the first release (auth_token + ct0 only)
    t.store.s.row.cookie_sealed = await sf.sealSecret(JSON.stringify({ a: AUTH, c: CT0 }));
    const r = await xf.fetchViaXFallback('wolfzgangz');
    assert.equal(r.reason, ERR.NEEDS_TWID);
    assert.equal(t.client.sent.length, 0, 'nothing sent to X');
    assert.equal(t.store.s.calls.length, 0, 'no budget used');
    assert.equal(t.store.s.row.last_error, ERR.NEEDS_TWID);
    assert.notEqual(t.store.s.row.status, STATUS.NEEDS_NEW_COOKIE, 'auth_token and ct0 are still good');
    assert.equal((await xf.testXFallback(['wolfzgangz'])).result, ERR.NEEDS_TWID);

    // pasting only twid completes the saved cookie
    const saved = await xf.saveCookie({ authToken: '', ct0: '', twid: 'u%3D777' });
    assert.equal(saved.ok, true);
    const opened = JSON.parse(await sf.openSecret(t.store.s.row.cookie_sealed));
    assert.deepEqual([opened.a === AUTH, opened.c === CT0, opened.t], [true, true, 'u%3D777']);
    assert.equal((await xf.fetchViaXFallback('wolfzgangz')).ok, true);
    assert.equal(t.client.sent[0].creds.twid, 'u%3D777');
});

test('a full paste without twid is refused (it could never sign in)', async () => {
    const t = setup({ withCookie: false, enabled: false }); await t.ready;
    const r = await xf.saveCookie({ authToken: AUTH, ct0: CT0 });
    assert.equal(r.ok, false);
    assert.match(r.error, /twid/);
    assert.ok(!r.error.includes(AUTH));
    assert.equal(t.store.s.row.cookie_sealed, undefined);
});

test('X code 34 ("page does not exist") is fallback_x_endpoint_gone, logged with the failing step, no values', async () => {
    assert.equal(xf.classifyX(404, [34]), ERR.ENDPOINT_GONE);
    assert.equal(xf.requestKind('https://x.com/i/jf/'), 'homepage');
    assert.equal(xf.requestKind('https://x.com/i/api/graphql/abc/UserTweets?variables=1'), 'graphql');
    assert.equal(xf.requestKind('https://x.com/i/api/1.1/account/verify_credentials.json'), 'v1.1');
    const client = fakeClient({ timeline: async () => { throw { config: { url: 'https://x.com/i/api/graphql/q/UserTweets', headers: { cookie: `auth_token=${AUTH}` } },
        response: { status: 404, headers: {}, data: { errors: [{ code: 34, message: 'Sorry, that page does not exist' }] } } }; } });
    const t = setup({ client }); await t.ready;
    const r = await xf.fetchViaXFallback('wolfzgangz');
    assert.equal(r.reason, ERR.ENDPOINT_GONE);
    assert.notEqual(t.store.s.row.status, STATUS.NEEDS_NEW_COOKIE, 'not a cookie problem');
    assert.equal(t.store.s.calls.at(-1).outcome, 'fallback_x_endpoint_gone@timeline');
    const line = t.log.lines.find(l => l.includes('fallback_x_endpoint_gone at timeline'));
    assert.ok(line, 'the warn names the step');
    assert.ok(line.includes('(graphql request), HTTP 404, X codes 34'), line);
    assert.ok(!t.log.lines.join('\n').includes(AUTH));
});
