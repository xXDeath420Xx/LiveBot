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
const { ownerLog } = await import('../core/owner-log.js');
const { isLogAction } = await import('../core/log-actions.js');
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
    return { id, fullText: `post ${id}`, createdAt: '2026-11-20T10:00:00.000Z', url: `https://x.com/hazelwren/status/${id}`,
        tweetBy: { userName: 'hazelwren', fullName: 'Hazelwren', profileImage: 'https://pbs.twimg.com/a.jpg' },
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
    const log = capLog(), told = [];
    const waits = [];
    const clock = { t: now };
    xf._configureForTests({ store, clientFactory: client.factory, now: () => clock.t, wait: async (ms) => { waits.push(ms); },
        rand: () => 0.5, env, log, tellOwner: async (cls) => { told.push(cls); } });
    const ready = (async () => {
        if (withCookie) await xf.saveCookie({ authToken: AUTH, ct0: CT0, twid: TWID });
        if (enabled) await xf.setEnabled(true);
    })();
    return { store, log, waits, clock, client, ready, told };
}

// ---------------------------------------------------------------- the owner's log
test('X refusing the spare account is an entry in the owner\'s own server log, and only there', async () => {
    const before = [process.env.SERVER_ALERTS_CHANNEL_ID, global.botManager], said = [], where = new Map();
    const log = { logFeatureEvent: async (guild, key, entry) => { said.push([guild().id, key, entry().title]); } };
    process.env.SERVER_ALERTS_CHANNEL_ID = '100000000000000077';
    global.botManager = { getDefaultClient: () => ({ channels: { cache: where } }) };
    try {
        const say = () => ownerLog('system.xSessionStopped', () => xf.stoppedEntry(ERR.LOCKED), log);
        assert.equal(await say(), false, 'the bot is not in that server: a copy of the code elsewhere');
        where.set('100000000000000077', { guild: { id: '100000000000000001' } });
        assert.equal(await say(), true);
        assert.deepEqual(said, [['100000000000000001', 'system.xSessionStopped', 'X refused the spare account']]);
        assert.equal(await ownerLog('system.xSessionStopped', () => ({}), { logFeatureEvent: async () => { throw new Error('no log'); } }), false, 'never stops what called it');
    } finally {
        if (before[0] === undefined) delete process.env.SERVER_ALERTS_CHANNEL_ID; else process.env.SERVER_ALERTS_CHANNEL_ID = before[0];
        global.botManager = before[1];
    }
    for (const cls of [ERR.SESSION, ERR.LOCKED, ERR.UNREADABLE]) assert.match(xf.stoppedEntry(cls).description, /^(X|The saved) .*spare X account.* Until a new sign-in is saved/);
    assert.ok(isLogAction('system.xSessionStopped'));
});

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

test('fair share: spacing stays 3 minutes while the day budget covers everyone, and stretches evenly when it cannot', () => {
    const now = 10_000_000_000;
    const H = 3600_000;
    assert.equal(xf.fairSpacingMs([], 'a', now), LIMITS.perAccountMs, 'one account: 540/day allows every 2.7 min, so the 3-min floor holds');
    // n calls spread over the last 2 hours (the rate window): n x 12 per day
    const busy = (h, n) => Array.from({ length: n }, (_, i) => ({ handle: h, at: now - 2 * H + 1000 + i * Math.floor((2 * H - 2000) / n) }));
    // 2 other feeds every 5 min (288/day each) + a 30-min watcher (48/day): the watcher keeps its 48, the 3 feeds split 492
    const calls = [...busy('ace', 24), ...busy('wolf', 24), ...busy('fort', 4)];
    const s = xf.fairSpacingMs(calls, 'maple', now);
    assert.equal(s, Math.ceil(24 * H / ((540 - 48) / 3)));
    assert.ok(s > 8 * 60_000 && s < 9 * 60_000, `about 8.8 minutes, got ${s}`);
    // a one-off lookup (1 call = 12/day) does not take a full share from the busy accounts
    const withOneOff = [...calls, { handle: 'someone', at: now - H }];
    assert.equal(xf.fairSpacingMs(withOneOff, 'maple', now), Math.ceil(24 * H / ((540 - 12 - 48) / 3)));
    // only the current rate counts: a busy morning 3 hours ago does not slow anyone now
    assert.equal(xf.fairSpacingMs(busy('ace', 500).map(c => ({ ...c, at: c.at - 3 * H })), 'maple', now), LIMITS.perAccountMs);

    const cd = xf.checkBudget([...calls, { handle: 'maple', at: now - 5 * 60_000 }], 'maple', now);
    assert.equal(cd.reason, ERR.COOLDOWN, '5 min is inside the stretched spacing');
    assert.equal(cd.retryAt, now - 5 * 60_000 + s);
});

// The X feed cron: every 5 minutes the 3 feeds ask in this order (ace first, as live), the watcher every 30 minutes.
// Every ask is recorded (as fetchViaXFallback does), served or not. Gaps are measured from `start` for the feeds.
function simulateFeeds({ start, hours, calls = [] }) {
    const asks = [];
    const feeds = ['pine_quill', 'mapletide18', 'hazelwren'];
    const lastOk = new Map(feeds.map(h => [h, start]));
    let maxGap = 0; let budgetRefusals = 0; let maxDay = 0;
    const served = new Map();
    for (let t = start; t < start + hours * 3600_000; t += 5 * 60_000) {
        const due = [...feeds];
        if ((t - start) % (30 * 60_000) === 0) due.push('fortnitestatus');
        for (const h of due) {
            const now = t + due.indexOf(h) * 3000;   // they ask a few seconds apart, as the cron's loop does
            asks.push({ handle: h, at: now });
            const recent = asks.filter(a => now - a.at < LIMITS.rateWindowMs);
            const b = xf.checkBudget(calls.filter(c => now - c.at < LIMITS.dayMs), h, now, LIMITS, 1, recent);
            if (b.reason === ERR.BUDGET) budgetRefusals++;
            if (!b.ok) continue;
            calls.push({ handle: h, at: now });
            served.set(h, (served.get(h) || 0) + 1);
            if (h !== 'fortnitestatus') { maxGap = Math.max(maxGap, now - lastOk.get(h)); lastOk.set(h, now); }
            maxDay = Math.max(maxDay, calls.filter(c => now - c.at < LIMITS.dayMs).length);
        }
    }
    const end = start + hours * 3600_000;
    for (const h of feeds) maxGap = Math.max(maxGap, end - lastOk.get(h));   // still unread at the end counts too
    return { maxGap, budgetRefusals, maxDay, served };
}

test('fair share, 2026-12-11 load: FxTwitter down, 3 feeds every 5 min + a 30-min watcher -> no account unread 20 min, cap never hit', () => {
    const r = simulateFeeds({ start: 10_000_000_000, hours: 48 });
    assert.equal(r.budgetRefusals, 0, 'the hard caps are never what stops a fetch');
    assert.ok(r.maxDay <= LIMITS.perDay, `at most ${LIMITS.perDay} in any day, saw ${r.maxDay}`);
    assert.ok(r.maxGap < 20 * 60_000, `every feed account is read within FeedHealth's 20 minutes, worst gap ${r.maxGap / 60_000} min`);
});

test('fair share, live 2026-12-11 11:32: a full day window, the last 2 h all @pine_quill -> the starved accounts get the freed slots', async () => {
    // the state the first fix was deployed into: 600 requests in the last day, the older half sparse (slots free again
    // at yesterday's rate, ~15 an hour, measured live), the newer half dense, and the last 2 hours all @pine_quill
    // because the cron asks for ace first and requests alone made ace look like the only busy account
    const start = 10_000_000_000;
    const older = Array.from({ length: 180 }, (_, i) => start - LIMITS.dayMs + 60_000 + i * 240_000);          // 12 h, 15/h
    const newer = Array.from({ length: 420 }, (_, i) => start - 12 * 3600_000 + 60_000 + i * Math.floor((12 * 3600_000 - 120_000) / 420));
    const calls = [...older, ...newer].map((at, i) => ({ at, handle: start - at < 2 * 3600_000 ? 'pine_quill' : ['pine_quill', 'mapletide18', 'hazelwren'][i % 3] }));
    assert.equal(calls.length, LIMITS.perDay);
    // the requests alone say maple and hazel are idle; their asks say they are not
    const asks = Array.from({ length: 24 }, (_, i) => ['mapletide18', 'hazelwren'].map(h => ({ handle: h, at: start - 2 * 3600_000 + 60_000 + i * 300_000 }))).flat();
    assert.equal(xf.fairSpacingMs(calls, 'pine_quill', start), LIMITS.perAccountMs, 'requests alone: ace looks like the only busy account');
    assert.equal(xf.fairSpacingMs(calls, 'pine_quill', start, LIMITS, asks), LIMITS.dayMs / 180, 'with the asks, ace gets a third of 540: every 8 minutes');

    const r = simulateFeeds({ start, hours: 12, calls });
    // ~15 slots an hour free up, 2 go to the watcher: ~13 for 3 feeds, so on a 5-minute cron some gaps are 20 minutes.
    // That is capacity, not unfairness; FeedHealth gives X 25 minutes so it does not call those accounts down.
    const { DOWN_AFTER_MS } = await import('../core/feeds/feed-health.js');
    assert.ok(r.maxGap <= 20 * 60_000, `no feed account goes over 20 minutes unread while the full window drains, worst gap ${r.maxGap / 60_000} min`);
    assert.ok(r.maxGap < DOWN_AFTER_MS.twitter, 'and never as long as FeedHealth waits before calling an X source down');
    assert.ok(r.maxDay <= LIMITS.perDay);
    const n = ['pine_quill', 'mapletide18', 'hazelwren'].map(h => r.served.get(h) || 0);
    assert.ok(Math.min(...n) >= 0.85 * Math.max(...n), `the three feeds are read about equally often: ${n.join(' / ')}`);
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
    assert.equal((await xf.fetchViaXFallback('hazelwren')).reason, ERR.NOT_CONFIGURED);
    t = setup({ enabled: false }); await t.ready;
    assert.equal((await xf.fetchViaXFallback('hazelwren')).reason, ERR.DISABLED);
    assert.equal(t.client.sent.length, 0);
    assert.equal(t.store.s.row.enabled, 0, 'saving a cookie does not switch it on');
    t = setup({ env: { CF_STAGING: '1' } }); await t.ready;
    assert.equal((await xf.fetchViaXFallback('hazelwren')).reason, ERR.STAGING);
    assert.equal(t.client.sent.length, 0);
});

test('a fallback read: jittered, recorded, converted, pinned post dropped, status OK', async () => {
    const client = fakeClient({ timeline: async () => ({ tweets: [xTweet('100'), xTweet('300'), xTweet('200')], pinnedId: '100', rate: { remaining: 40, resetMs: 0 } }) });
    const t = setup({ client }); await t.ready;
    const r = await xf.fetchViaXFallback('@Hazelwren', 20);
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
    assert.equal((await xf.fetchViaXFallback('hazelwren')).reason, ERR.COOLDOWN);
    assert.equal(client.sent.filter(s => s.kind === 'timeline').length, 1);
    assert.equal((await xf.fetchViaXFallback('pine_quill')).ok, true);
    t.clock.t += LIMITS.perAccountMs;
    assert.equal((await xf.fetchViaXFallback('hazelwren')).ok, true, 'after 3 minutes it may read again');
    assert.equal(client.sent.filter(s => s.kind === 'userId').length, 2, 'the user id is looked up once per account');
});

test('rate limit: a 429 pauses every request until X resets; a nearly spent window pauses too', async () => {
    let mode = '429';
    const client = fakeClient({ timeline: async () => {
        if (mode === '429') throw { response: { status: 429, headers: { 'x-rate-limit-reset': String((1_800_000_000_000 + 600_000) / 1000) }, data: {} } };
        return { tweets: [xTweet('1')], pinnedId: null, rate: { remaining: 1, resetMs: 1_800_000_000_000 + 3_000_000 } };
    } });
    const t = setup({ client }); await t.ready;
    const r = await xf.fetchViaXFallback('hazelwren');
    assert.equal(r.reason, ERR.RATE_LIMITED);
    assert.equal(t.store.s.row.status, STATUS.RATE_LIMITED);
    assert.equal(t.store.s.row.rate_limited_until, 1_800_000_000_000 + 600_000);
    const before = client.sent.length;
    t.clock.t += 5 * 60_000;
    assert.equal((await xf.fetchViaXFallback('pine_quill')).reason, ERR.RATE_LIMITED);
    assert.equal((await xf.testXFallback(['pine_quill'])).result, ERR.RATE_LIMITED, 'Test now waits for the reset too');
    assert.equal(client.sent.length, before, 'nothing sent while paused');
    assert.ok(t.log.lines.some(l => l.startsWith('warn') && l.includes('rate limit')));

    t.clock.t = 1_800_000_000_000 + 600_001;
    mode = 'ok';
    const ok = await xf.fetchViaXFallback('pine_quill');
    assert.equal(ok.ok, true);
    assert.equal(t.store.s.row.status, STATUS.OK);
    assert.equal(t.store.s.row.rate_limited_until, 1_800_000_000_000 + 3_000_000, 'remaining <= 1: pause until the window resets');
    assert.equal((await xf.fetchViaXFallback('mapletide18')).reason, ERR.RATE_LIMITED);
});

test('budget across the day: the 20-per-15-minutes cap refuses before any request is sent', async () => {
    const t = setup(); await t.ready;
    for (let i = 0; i < 20; i++) t.store.s.calls.push({ handle: `other${i}`, at: t.clock.t - 60_000, outcome: 'ok' });
    const r = await xf.fetchViaXFallback('hazelwren');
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
        const r = await xf.fetchViaXFallback('hazelwren');
        assert.equal(r.reason, cls);
        assert.equal(t.store.s.row.status, STATUS.NEEDS_NEW_COOKIE);
        assert.equal(t.store.s.row.last_error, cls);
        assert.ok(t.log.lines.some(l => l.startsWith('warn') && l.includes('paste a new cookie')));

        for (let i = 0; i < 5; i++) {
            t.clock.t += 60 * 60_000;
            assert.equal((await xf.fetchViaXFallback(i % 2 ? 'pine_quill' : 'hazelwren')).reason, cls);
        }
        assert.deepEqual(t.told, [cls], 'the owner hears it once');
        assert.equal((await xf.testXFallback(['hazelwren'])).result, cls, 'Test now does not send either');
        assert.equal(calls, 1, 'one request, then none');

        await xf.saveCookie({ authToken: AUTH2, ct0: CT0, twid: TWID });
        assert.equal(t.store.s.row.status, STATUS.UNTESTED);
        await xf.fetchViaXFallback('mapletide18');
        assert.equal(calls, 2, 'a new cookie re-opens it');
    });
}

test('a cookie that no key opens stops the session instead of sending anything', async () => {
    const t = setup(); await t.ready;
    t.store.s.row.cookie_sealed = 'enc1:00:00:00';
    const r = await xf.fetchViaXFallback('hazelwren');
    assert.equal(r.reason, ERR.UNREADABLE);
    assert.equal(t.store.s.row.status, STATUS.NEEDS_NEW_COOKIE);
    assert.equal(t.client.sent.length, 0);
});

test('Test now: works while switched off, skips accounts cooling down, records only the result class', async () => {
    const t = setup({ enabled: false }); await t.ready;
    t.store.s.calls.push({ handle: 'hazelwren', at: t.clock.t - 1000, outcome: 'ok' });
    const r = await xf.testXFallback(['@Hazelwren', 'pine_quill']);
    assert.deepEqual([r.ok, r.result, r.handle], [true, 'ok', 'pine_quill']);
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
        const r1 = await xf.fetchViaXFallback('hazelwren');
        t.clock.t += 10 * 60_000; mode = 'ok';
        const r2 = await xf.fetchViaXFallback('hazelwren');
        t.clock.t += 10 * 60_000; mode = 'auth';
        const r3 = await xf.fetchViaXFallback('hazelwren');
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
        id: '2107216803294495034', url: 'https://x.com/hazelwren/status/2107216803294495034', text: 'Fortnitemares glitch? https://example.com/a & more',
        author: { screen_name: 'hazelwren', name: 'Hazelwren', avatar_url: 'https://pbs.twimg.com/a.jpg' },
        created_timestamp: 1791234610, likes: 3, reposts: 1, replies: 2, replying_to: null, reposted_by: null,
        media: { photos: [{ url: 'https://pbs.twimg.com/media/x.jpg' }], videos: [{ url: 'https://video.twimg.com/v.mp4', thumbnail_url: 'https://pbs.twimg.com/t.jpg' }] },
    }, 'hazelwren');
    const xw = xf.xTweetToTweet({
        id: '2107216803294495034', url: 'https://x.com/hazelwren/status/2107216803294495034',
        fullText: 'Fortnitemares glitch? https://t.co/abc &amp; more https://t.co/media1',
        createdAt: new Date(1791234610 * 1000).toISOString(),
        tweetBy: { userName: 'hazelwren', fullName: 'Hazelwren', profileImage: 'https://pbs.twimg.com/a.jpg' },
        likeCount: 3, retweetCount: 1, replyCount: 2,
        media: [{ type: 'PHOTO', url: 'https://pbs.twimg.com/media/x.jpg' }, { type: 'VIDEO', url: 'https://video.twimg.com/v.mp4', thumbnailUrl: 'https://pbs.twimg.com/t.jpg' }],
        raw: { legacy: { entities: { urls: [{ url: 'https://t.co/abc', expanded_url: 'https://example.com/a' }], media: [{ url: 'https://t.co/media1' }] } } },
    }, 'hazelwren');
    assert.deepEqual(Object.keys(xw).sort(), Object.keys(fx).sort());
    assert.deepEqual({ ...xw, source: 'fxtwitter' }, fx, 'identical apart from the source label');
    assert.equal(xw.source, 'x-web');
});

test('parity: a repost keeps the original author and id; a reply is marked; GIFs are videos', () => {
    const rt = xf.xTweetToTweet({ id: '99', fullText: 'RT @HYPEX: leak', tweetBy: { userName: 'hazelwren' },
        retweetedTweet: { id: '1', fullText: 'leak', createdAt: '2026-01-01T00:00:00.000Z', tweetBy: { userName: 'HYPEX', fullName: 'HYPEX' },
            media: [{ type: 'GIF', url: 'https://video.twimg.com/g.mp4' }] } }, 'hazelwren');
    const fx = fxStatusToTweet({ id: '1', text: 'leak', author: { screen_name: 'HYPEX', name: 'HYPEX' }, created_timestamp: Date.parse('2026-01-01') / 1000,
        reposted_by: { screen_name: 'hazelwren' } }, 'hazelwren');
    assert.deepEqual([rt.id, rt.author.username, rt.url, rt.is_retweet, rt.text], [fx.id, fx.author.username, fx.url, fx.is_retweet, fx.text]);
    assert.deepEqual(rt.media, [{ type: 'video', url: 'https://video.twimg.com/g.mp4', thumbnail: null }]);
    const reply = xf.xTweetToTweet({ id: '2', fullText: '@x hi', replyTo: '1', tweetBy: { userName: 'hazelwren' } }, 'hazelwren');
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
    const r = await xf.fetchViaXFallback('hazelwren');
    assert.equal(r.reason, ERR.NEEDS_TWID);
    assert.equal(t.client.sent.length, 0, 'nothing sent to X');
    assert.equal(t.store.s.calls.length, 0, 'no budget used');
    assert.equal(t.store.s.row.last_error, ERR.NEEDS_TWID);
    assert.notEqual(t.store.s.row.status, STATUS.NEEDS_NEW_COOKIE, 'auth_token and ct0 are still good');
    assert.equal((await xf.testXFallback(['hazelwren'])).result, ERR.NEEDS_TWID);

    // pasting only twid completes the saved cookie
    const saved = await xf.saveCookie({ authToken: '', ct0: '', twid: 'u%3D777' });
    assert.equal(saved.ok, true);
    const opened = JSON.parse(await sf.openSecret(t.store.s.row.cookie_sealed));
    assert.deepEqual([opened.a === AUTH, opened.c === CT0, opened.t], [true, true, 'u%3D777']);
    assert.equal((await xf.fetchViaXFallback('hazelwren')).ok, true);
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
    const r = await xf.fetchViaXFallback('hazelwren');
    assert.equal(r.reason, ERR.ENDPOINT_GONE);
    assert.notEqual(t.store.s.row.status, STATUS.NEEDS_NEW_COOKIE, 'not a cookie problem');
    assert.equal(t.store.s.calls.at(-1).outcome, 'fallback_x_endpoint_gone@timeline');
    const line = t.log.lines.find(l => l.includes('fallback_x_endpoint_gone at timeline'));
    assert.ok(line, 'the warn names the step');
    assert.ok(line.includes('(graphql request), HTTP 404, X codes 34'), line);
    assert.ok(!t.log.lines.join('\n').includes(AUTH));
});
