/*
 * Push sources: Bluesky Jetstream (core/feeds/bluesky-jetstream.js) and YouTube WebSub (core/feeds/youtube-websub.js).
 * The Jetstream frames below have the exact shape Jetstream sends (recorded from jetstream2.us-east 2026-11-21);
 * the synthetic end-to-end test times a recorded post event through to the Discord send.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildJetstreamUrl, parseJetstreamEvent, createJetstream } from '../core/feeds/bluesky-jetstream.js';
import {
    topicFor, channelFromTopic, callbackUrl, verifySignature, parseNotification, createYouTubeWebSub, websubSecret,
} from '../core/feeds/youtube-websub.js';
import { _reset } from '../core/feeds/feed-health.js';

const DID = 'did:plc:km274ua7qe7znrx5k7wgox5y';
const frame = (over = {}) => JSON.stringify({
    did: DID, time_us: 1795262000000000, kind: 'commit',
    commit: { rev: '3n2x', operation: 'create', collection: 'app.bsky.feed.post', rkey: '3n2svrlpr4k2h',
        record: { $type: 'app.bsky.feed.post', text: 'Live now!', createdAt: '2026-11-21T10:44:30.000Z' }, cid: 'bafy' },
    ...over,
});

test('Jetstream URL: posts and reposts of our DIDs only, cursor 5 s back, stale cursors dropped', () => {
    const now = 1795262000000000;
    const u = new URL(buildJetstreamUrl('jetstream2.us-east.bsky.network', ['did:plc:b', 'did:plc:a', 'did:plc:a'], now - 60e6, now));
    assert.equal(u.host, 'jetstream2.us-east.bsky.network');
    assert.deepEqual(u.searchParams.getAll('wantedCollections'), ['app.bsky.feed.post', 'app.bsky.feed.repost']);
    assert.deepEqual(u.searchParams.getAll('wantedDids'), ['did:plc:a', 'did:plc:b']);
    assert.equal(Number(u.searchParams.get('cursor')), now - 65e6);
    const old = new URL(buildJetstreamUrl('h', ['did:plc:a'], now - 30 * 3600e6, now));
    assert.equal(old.searchParams.get('cursor'), null);
});

test('Jetstream frames: creates of followed accounts become events; everything else only moves the cursor', () => {
    const ev = parseJetstreamEvent(frame(), new Set([DID]));
    assert.equal(ev.uri, `at://${DID}/app.bsky.feed.post/3n2svrlpr4k2h`);
    assert.equal(ev.createdAt, '2026-11-21T10:44:30.000Z');
    assert.equal(ev.isReply, false);
    assert.equal(parseJetstreamEvent(frame(), new Set(['did:plc:other'])).uri, undefined);
    assert.equal(parseJetstreamEvent(frame({ commit: { operation: 'delete', collection: 'app.bsky.feed.post', rkey: 'x' } })).uri, undefined);
    assert.equal(parseJetstreamEvent(JSON.stringify({ kind: 'identity', did: DID, time_us: 5 })).timeUs, 5);
    assert.equal(parseJetstreamEvent('not json'), null);
    const reply = parseJetstreamEvent(frame({ commit: { operation: 'create', collection: 'app.bsky.feed.post', rkey: '3n2svrlpr4k2i', record: { reply: { root: {} } } } }));
    assert.equal(reply.isReply, true);
});

/** A WebSocket stand-in the test drives by hand. */
function fakeWS() {
    const made = [];
    class WS {
        constructor(url) { this.url = url; this.readyState = 0; made.push(this); }
        open() { this.readyState = 1; this.onopen?.(); }
        send() {}
        msg(data) { this.onmessage?.({ data }); }
        close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
        fail() { this.onerror?.({ message: 'refused' }); this.readyState = 3; this.onclose?.({ code: 1006 }); }
    }
    return { WS, made };
}

test('Jetstream client: resumes from the saved cursor, dispatches a post once per burst, saves the cursor on stop', async () => {
    _reset();
    const { WS, made } = fakeWS();
    const store = new Map([['bluesky:jetstream:cursor', '1795261990000000']]);
    const got = [];
    const js = createJetstream({
        // the clock is pinned to the fixture's time: a saved cursor older than 20 h is dropped (MAX_CURSOR_AGE_US), so
        // with the real clock this test broke 20 h after the fixture was written
        WS, log: {}, refreshMs: 3_600_000, now: () => 1795262000000,
        listDids: async () => [DID],
        onPost: async (ev) => { got.push(ev); },
        state: { get: async (k) => store.get(k) ?? null, set: async (k, v) => { store.set(k, v); } },
    });
    await js.start();
    assert.equal(made.length, 1);
    assert.ok(made[0].url.includes(`cursor=${1795261990000000 - 5_000_000}`), made[0].url);
    made[0].open();
    made[0].msg(frame());
    made[0].msg(frame({ time_us: 1795262000500000, commit: { operation: 'create', collection: 'app.bsky.feed.post', rkey: '3n2svrlpr4k2j', record: {} } }));
    await new Promise(r => setTimeout(r, 700)); // debounce window (500 ms)
    assert.equal(got.length, 1, 'two posts in one burst run the feed once');
    assert.equal(got[0].rkey, '3n2svrlpr4k2j', 'with the newest event');
    assert.ok(Number.isFinite(got[0].detectedAt));
    assert.equal(js.stats().cursorUs, 1795262000500000);
    await js.stop();
    assert.equal(store.get('bluesky:jetstream:cursor'), '1795262000500000');
    _reset();
});

test('Jetstream client: a host that refuses is left for the next one', async () => {
    _reset();
    const { WS, made } = fakeWS();
    const js = createJetstream({ WS, log: {}, refreshMs: 3_600_000, hosts: ['a.example', 'b.example'],
        listDids: async () => [DID], onPost: async () => {}, state: { get: async () => null, set: async () => {} } });
    await js.start();
    assert.ok(made[0].url.startsWith('wss://a.example/'));
    made[0].fail();
    await new Promise(r => setTimeout(r, 1100)); // first backoff is 1 s
    assert.ok(made[1]?.url.startsWith('wss://b.example/'), made[1]?.url);
    await js.stop();
    _reset();
});

test('synthetic end to end: a recorded Jetstream post event reaches channel.send in well under 5 s', async () => {
    // The real chain: socket frame -> parseJetstreamEvent -> debounce (0.5 s) -> onPost -> (AppView fetch) -> send.
    // The AppView fetch is replaced by a 170 ms stand-in (measured from the server 2026-11-21: a new post is in the author feed
    // 110-230 ms after its Jetstream event, and the event arrives 80-90 ms after the commit).
    _reset();
    const { WS, made } = fakeWS();
    let sentAt = null;
    const channel = { send: async () => { sentAt = Date.now(); return { id: '1' }; } };
    const js = createJetstream({ WS, log: {}, refreshMs: 3_600_000, listDids: async () => [DID],
        state: { get: async () => null, set: async () => {} },
        onPost: async () => { await new Promise(r => setTimeout(r, 170)); await channel.send({}); } });
    await js.start();
    made[0].open();
    const received = Date.now();
    made[0].msg(frame());
    while (!sentAt) await new Promise(r => setTimeout(r, 20));
    const ms = sentAt - received;
    console.log(`[synthetic] Jetstream frame -> channel.send: ${ms} ms`);
    assert.ok(ms < 5000, `${ms} ms`);
    assert.ok(ms >= 500, 'the debounce window is part of it');
    await js.stop();
    _reset();
});

test('WebSub: topic, callback, signature', () => {
    const id = 'UCyD5wbT9B9S0lk8TNxldmuA';
    assert.equal(channelFromTopic(topicFor(id)), id);
    assert.equal(channelFromTopic('https://evil.example/xml/feeds/videos.xml?channel_id=' + id), null);
    assert.equal(callbackUrl('https://certifriedmultitool.com/'), 'https://certifriedmultitool.com/webhooks/youtube/websub');
    const body = Buffer.from('<feed/>');
    const sig = 'sha1=' + crypto.createHmac('sha1', 's3cret').update(body).digest('hex');
    assert.equal(verifySignature(body, sig, 's3cret'), true);
    assert.equal(verifySignature(body, sig, 'other'), false);
    assert.equal(verifySignature(body, 'sha1=zz', 's3cret'), false);
    assert.equal(verifySignature(body, '', 's3cret'), false);
    assert.equal(websubSecret({ YOUTUBE_WEBSUB_SECRET: 'x' }), 'x');
});

const ATOM = `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
 <link rel="hub" href="https://pubsubhubbub.appspot.com"/>
 <title>YouTube video feed</title>
 <entry>
  <id>yt:video:dQw4w9WgXcQ</id>
  <yt:videoId>dQw4w9WgXcQ</yt:videoId>
  <yt:channelId>UCyD5wbT9B9S0lk8TNxldmuA</yt:channelId>
  <title>Ranked &amp; chill</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=dQw4w9WgXcQ"/>
  <author><name>AceSquall</name></author>
  <published>2026-11-21T10:00:00+00:00</published>
  <updated>2026-11-21T10:00:05+00:00</updated>
 </entry>
</feed>`;

test('WebSub notification parsing', () => {
    const [e] = parseNotification(ATOM);
    assert.deepEqual(e, { videoId: 'dQw4w9WgXcQ', channelId: 'UCyD5wbT9B9S0lk8TNxldmuA', title: 'Ranked & chill',
        published: '2026-11-21T10:00:00+00:00', updated: '2026-11-21T10:00:05+00:00', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
    assert.deepEqual(parseNotification('<feed><at:deleted-entry ref="yt:video:x"/></feed>'), []);
});

function wsDb(followed) {
    const kv = new Map();
    return {
        kv,
        async execute(sql, a) {
            if (sql.includes('FROM youtube_feeds')) return [followed.map(id => ({ id }))];
            if (sql.startsWith('SELECT v FROM feed_push_state')) return [kv.has(a[0]) ? [{ v: kv.get(a[0]) }] : []];
            if (sql.startsWith('INSERT INTO feed_push_state')) { kv.set(a[0], a[1]); return [{}]; }
            throw new Error(sql);
        },
    };
}

test('WebSub verify: echoes the challenge only for followed channels and records the lease', async () => {
    _reset();
    const id = 'UCyD5wbT9B9S0lk8TNxldmuA';
    const db = wsDb([id]);
    const ws = createYouTubeWebSub({ db, onVideo: async () => 0, log: {}, now: () => 1_000_000 });
    const ok = await ws.verify({ 'hub.mode': 'subscribe', 'hub.topic': topicFor(id), 'hub.challenge': 'abc', 'hub.lease_seconds': '864000' });
    assert.deepEqual(ok, { status: 200, body: 'abc' });
    assert.equal(db.kv.get(`youtube:websub:${id}`), String(1_000_000 + 864000 * 1000));
    const no = await ws.verify({ 'hub.mode': 'subscribe', 'hub.topic': topicFor('UCaaaaaaaaaaaaaaaaaaaaaa'), 'hub.challenge': 'abc' });
    assert.equal(no.status, 404);
    _reset();
});

test('WebSub notify: a signed push for a followed channel runs its feeds; a bad signature does nothing', async () => {
    _reset();
    const prev = process.env.YOUTUBE_WEBSUB_SECRET;
    process.env.YOUTUBE_WEBSUB_SECRET = 'test-secret';
    try {
        const calls = [];
        const ws = createYouTubeWebSub({ db: wsDb(['UCyD5wbT9B9S0lk8TNxldmuA']), log: {}, onVideo: async (c, o) => { calls.push([c, o.pushed.videoId, o.path]); return 1; } });
        const body = Buffer.from(ATOM);
        const sig = 'sha1=' + crypto.createHmac('sha1', 'test-secret').update(body).digest('hex');
        assert.deepEqual(await ws.notify(body, sig), { ok: true, entries: 1 });
        assert.deepEqual(calls, [['UCyD5wbT9B9S0lk8TNxldmuA', 'dQw4w9WgXcQ', 'push']]);
        assert.equal((await ws.notify(body, 'sha1=00')).ok, false);
        assert.equal(calls.length, 1);
    } finally {
        if (prev === undefined) delete process.env.YOUTUBE_WEBSUB_SECRET; else process.env.YOUTUBE_WEBSUB_SECRET = prev;
        _reset();
    }
});

test('WebSub renew: subscribes channels whose lease is unknown or ending, skips fresh ones', async () => {
    _reset();
    const prevUrl = process.env.DASHBOARD_URL; const prevSecret = process.env.YOUTUBE_WEBSUB_SECRET;
    process.env.DASHBOARD_URL = 'https://certifriedmultitool.com/'; process.env.YOUTUBE_WEBSUB_SECRET = 'x';
    try {
        const db = wsDb(['UCyD5wbT9B9S0lk8TNxldmuA', 'UCGUXlIJlbuCG1siBndqg9og']);
        db.kv.set('youtube:websub:UCGUXlIJlbuCG1siBndqg9og', String(Date.now() + 9 * 86400_000));
        const posted = [];
        const fetchImpl = async (url, init) => { posted.push(Object.fromEntries(new URLSearchParams(String(init.body)))); return { status: 202, text: async () => '' }; };
        const ws = createYouTubeWebSub({ db, onVideo: async () => 0, log: {}, fetchImpl });
        const r = await ws.renewAll();
        assert.deepEqual(r, { renewed: 1, failed: 0, total: 2 });
        assert.equal(posted[0]['hub.topic'], topicFor('UCyD5wbT9B9S0lk8TNxldmuA'));
        assert.equal(posted[0]['hub.callback'], 'https://certifriedmultitool.com/webhooks/youtube/websub');
        assert.equal(posted[0]['hub.mode'], 'subscribe');
    } finally {
        if (prevUrl === undefined) delete process.env.DASHBOARD_URL; else process.env.DASHBOARD_URL = prevUrl;
        if (prevSecret === undefined) delete process.env.YOUTUBE_WEBSUB_SECRET; else process.env.YOUTUBE_WEBSUB_SECRET = prevSecret;
        _reset();
    }
});
