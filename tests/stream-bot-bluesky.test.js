/*
 * Bluesky (MKT-39): the sign-in with an app password, kept encrypted and never shown; the live badge through a stream with a lost connection, a
 * missed end, a restart and somebody else's change; one post for each stream with its title and picture; the two steps and the Connections page.
 * The Bluesky servers here are made up and behave as the AT Protocol documentation says (read 2026-12-29).
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBlueskyClient, richText } from '../core/stream-bot/bluesky/client.js';
import { createBlueskyService, accountName } from '../core/stream-bot/bluesky/service.js';
import { blueskySteps, shrinkPicture } from '../core/stream-bot/bluesky/index.js';
import { registerActionType, validateActions } from '../core/stream-bot/actions.js';
import { publicPost } from '../utils/safe-fetch.js';
import { studioPage } from './fixtures/studio-page.js';

process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);
const { default: encryption } = await import('../utils/encryption.js');
const MIN = 60_000;
const APP = ['abcd', 'efgh', 'ijkl', 'mnop'].join('-');   // the shape of an app password
const PDS = 'https://morel.us-east.host.bsky.network';
const T0 = Date.parse('2026-12-01T20:00:00Z');

/** Bluesky with one account: maple.bsky.social. Access tokens hold for two hours. */
function bluesky(w, { server = PDS } = {}) {
    const b = { calls: [], record: null, posts: [], blobs: 0, access: null, refresh: null, password: APP, down: false, n: 0 };
    const answer = (status, body) => ({ ok: status < 300, status, text: typeof body === 'string' ? body : JSON.stringify(body) });
    const issue = () => { b.access = { token: `a${++b.n}`, until: w.t + 120 * MIN }; b.refresh = `r${b.n}`; return answer(200, { did: 'did:plc:maple', handle: 'maple.bsky.social', accessJwt: b.access.token, refreshJwt: b.refresh }); };
    b.get = async (url) => {
        const json = (o) => ({ ok: !!o, status: o ? 200 : 400, text: async () => JSON.stringify(o || {}) });
        if (url.startsWith('https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=')) return json(url.endsWith('=maple.bsky.social') ? { did: 'did:plc:maple' } : null);
        if (url === 'https://plc.directory/did:plc:maple') return json({ service: [{ id: '#atproto_pds', serviceEndpoint: server }] });
        throw new Error(`unexpected ${url}`);
    };
    b.post = async (url, { headers, body }) => {
        if (b.down) throw new Error('no answer');
        const u = new URL(url); const method = u.pathname.slice(6); const token = String(headers.Authorization || '').replace('Bearer ', '');
        const data = headers['Content-Type'] === 'application/json' ? JSON.parse(body) : body;
        b.calls.push([u.origin, method, data]);
        if (method === 'com.atproto.server.createSession') return data.password === b.password && data.identifier === 'did:plc:maple' ? issue() : answer(401, { error: 'AuthenticationRequired', message: 'Invalid identifier or password' });
        if (method === 'com.atproto.server.refreshSession') return token === b.refresh ? issue() : answer(400, { error: 'ExpiredToken' });
        if (method === 'com.atproto.server.deleteSession') { b.refresh = null; return answer(200, ''); }
        if (token !== b.access?.token || w.t > b.access.until) return answer(400, { error: 'ExpiredToken', message: 'Token has expired' });
        if (method === 'com.atproto.repo.uploadBlob') return answer(200, { blob: { $type: 'blob', ref: { $link: `pic${++b.blobs}` }, mimeType: headers['Content-Type'], size: body.length } });
        if (method === 'com.atproto.repo.createRecord') { b.posts.push(data.record); return answer(200, { uri: 'at://x', cid: 'c' }); }
        if ('swapRecord' in data && data.swapRecord !== b.record?.cid) return answer(400, { error: 'InvalidSwap', message: 'Record was at …' });
        b.record = method === 'com.atproto.repo.putRecord' ? { ...data, cid: `cid${++b.n}` } : null;
        return answer(200, { uri: 'at://x', cid: b.record?.cid });
    };
    return b;
}

/** A streamer with Twitch, Kick and YouTube linked, and the service over the made-up Bluesky. */
function world(o = {}) {
    const w = { t: T0, settings: {}, live: {}, pictures: {}, start: T0, channels: [{ platform: 'twitch', platform_user_id: '9', login: 'maple' }, { platform: 'kick', platform_user_id: '8', login: 'maplek' }, { platform: 'youtube', platform_user_id: 'UCm', login: 'Maple' }] };
    w.sky = bluesky(w, o);
    w.boot = () => { w.svc = createBlueskyService({ now: () => w.t, encryption, client: createBlueskyClient(w.sky), numbers: () => ({ of: async () => ({ live: true, start: w.start }) }),
        store: { getSettingsKey: async (p, k) => JSON.parse(JSON.stringify(w.settings[k] ?? null)), setSettingsKey: async (p, k, v) => { w.settings[k] = JSON.parse(JSON.stringify(v)); }, listChannels: async () => w.channels },
        streamInfo: { forget() {}, get: async ({ platform }) => ({ live: false, title: 'Cozy farming', category: 'Stardew Valley', ...w.live[platform] }) }, media: async (p, name) => (name === 'Logo' ? Buffer.from('own') : null), broadcastOf: () => 'vid123',
        getPicture: async (url) => { const host = new URL(url).hostname; return w.pictures[host] ? { ok: true, url: w.pictures[host], buffer: Buffer.from(`from ${host}`) } : { ok: true, url: 'https://static-cdn.jtvnw.net/ttv-static/404_preview-1280x720.jpg', buffer: Buffer.from('grey') }; } }); };
    w.boot();
    w.connect = () => w.svc.connect(7, { name: '@Maple', password: ` ${APP} ` });
    w.minutes = async (n) => { for (let i = 0; i < n; i++) { w.t += MIN; await w.svc.tick(); } };
    w.online = (platform = 'twitch', id = { twitch: '9', kick: '8', youtube: 'UCm' }[platform]) => ({ type: 'stream.online', platform, channelId: id });
    w.event = (type, platform = 'twitch') => w.svc.onEvent(7, { ...w.online(platform), type });
    w.preview = () => { w.pictures['static-cdn.jtvnw.net'] = 'https://static-cdn.jtvnw.net/previews-ttv/live_user_maple-1280x720.jpg'; };
    return w;
}

test('connecting: at bsky.social for Bluesky\'s own servers, at the account\'s server otherwise; the password is stored encrypted and shown nowhere', async () => {
    const w = world();
    assert.deepEqual(await w.connect(), { ok: true, handle: 'maple.bsky.social' });
    assert.deepEqual(w.sky.calls.map((c) => [c[0], c[1]]), [['https://bsky.social', 'com.atproto.server.createSession']]);
    assert.doesNotMatch(JSON.stringify([w.settings, await w.svc.view(7)]), new RegExp(`${APP}|"a1"|"r1"`));
    assert.deepEqual(await w.svc.view(7), { connected: true, handle: 'maple.bsky.social', refused: false, lastError: null, badge: false });
    const own = world({ server: 'https://pds.maple.example' }); await own.connect();
    assert.equal(own.sky.calls[0][0], 'https://pds.maple.example');
});

test('connecting: the normal password is refused before it is sent anywhere; a wrong name or app password says so', async () => {
    const w = world();
    assert.match((await w.svc.connect(7, { name: 'maple', password: 'my real password' })).error, /not an app password. Do not use your normal password/);
    assert.equal(w.sky.calls.length, 0);
    assert.match((await w.svc.connect(7, { name: 'nobody', password: APP })).error, /does not know @nobody\.bsky\.social/);
    w.sky.password = 'x'; assert.match((await w.connect()).error, /did not accept the app password/);
    w.sky.down = true; assert.match((await w.connect()).error, /did not answer/);
    assert.deepEqual(w.settings, {});
    assert.deepEqual(['@maple', 'maple.bsky.social', 'https://bsky.app/profile/maple.example/post/1', 'did:plc:abc', 'Maple.Example', 'not a name', ''].map(accountName), ['maple.bsky.social', 'maple.bsky.social', 'maple.example', 'did:plc:abc', 'maple.example', null, null]);
});

test('the badge: written for an hour with a link, title and picture, renewed while live, gone when the stream ends', async () => {
    const w = world(); await w.connect(); w.live.twitch = { live: true }; w.preview();
    assert.deepEqual(await w.svc.badge(7, {}, w.online()), { status: 'ok', detail: 'the live badge leads to https://www.twitch.tv/maple' });
    const { cid, ...sent } = w.sky.record;
    assert.deepEqual(sent, { repo: 'did:plc:maple', collection: 'app.bsky.actor.status', rkey: 'self', record: { $type: 'app.bsky.actor.status', status: 'app.bsky.actor.status#live', createdAt: '2026-12-01T20:00:00.000Z', durationMinutes: 60,
        embed: { $type: 'app.bsky.embed.external', external: { uri: 'https://www.twitch.tv/maple', title: 'Cozy farming', description: 'Stardew Valley, Live on Twitch', thumb: { $type: 'blob', ref: { $link: 'pic1' }, mimeType: 'image/jpeg', size: 25 } } } } });
    assert.equal(w.sky.calls.at(-1)[0], PDS, 'the records are at the account\'s own server');
    await w.minutes(180);
    assert.equal(w.sky.record.record.createdAt.slice(11, 16), '23:00', 'renewed every 45 minutes, past the two hours a sign-in holds');
    assert.equal(w.sky.calls.filter((c) => c[1] === 'com.atproto.server.createSession').length, 1, 'refreshed, not signed in again: Bluesky counts sign-ins');
    await w.event('stream.offline'); assert.equal(w.sky.record, null);
    assert.equal((await w.svc.view(7)).badge, false);
});

test('the badge: back after a lost connection, off when the end was missed, on after a restart', async () => {
    const w = world(); await w.connect(); w.live.twitch = { live: true };
    await w.svc.badge(7, {}, w.online());
    await w.event('stream.offline'); await w.minutes(2); assert.equal(w.sky.record, null);
    await w.event('stream.online'); assert.ok(w.sky.record, 'two minutes later the connection is back');
    await w.event('stream.offline', 'kick'); assert.ok(w.sky.record, 'Kick ended, the badge leads to Twitch');
    w.boot(); await w.svc.start([7]); w.svc.stop(); await w.minutes(50); assert.equal(w.sky.record.record.createdAt.slice(11, 16), '20:47', 'the restarted bot renews it');
    w.live.twitch = { live: false }; await w.minutes(2); assert.ok(w.sky.record); await w.minutes(3); assert.equal(w.sky.record, null);
    await w.event('stream.online'); assert.equal(w.sky.record, null, 'a new stream is the automation\'s business');
});

test('the badge: what the streamer changed on Bluesky stays; Kick alone has none; it can be taken off by hand', async () => {
    const w = world(); await w.connect(); w.live.twitch = { live: true };
    await w.svc.badge(7, {}, w.online()); w.sky.record = null;   // taken off in the Bluesky app
    await w.minutes(60); assert.equal(w.sky.record, null, 'not put back');
    await w.svc.badge(7, {}, w.online()); const other = { cid: 'theirs' }; w.sky.record = other;
    await w.event('stream.offline'); assert.equal(w.sky.record, other);
    const k = world(); await k.connect(); k.live.kick = { live: true };
    assert.equal((await k.svc.badge(7, {}, k.online('kick'))).detail, 'you are not live on Twitch');
    assert.equal((await k.svc.badge(7, {}, { type: 'chat', platform: 'twitch', channelId: '9' })).detail, 'you are not live on Twitch', 'a command while offline');
    k.channels = [k.channels[1]]; assert.match((await k.svc.badge(7, {}, k.online('kick'))).detail, /Twitch and YouTube only/);
    w.live.youtube = { live: true }; w.live.twitch = null; await w.svc.badge(7, { platform: 'youtube' }, null);
    assert.equal(w.sky.record.record.embed.external.uri, 'https://www.youtube.com/watch?v=vid123');
    assert.equal((await w.svc.endBadge(7)).detail, 'the live badge is gone'); assert.equal(w.sky.record, null);
});

test('a post: waits for the stream\'s picture, goes out once for each stream, also with three channels and a lost connection', async () => {
    const w = world(); await w.connect(); w.live.twitch = { live: true };
    const say = (platform, more) => w.svc.post(7, { text: 'I am live: Cozy farming #stardew', ...more }, w.online(platform));
    assert.match((await say('twitch')).detail, /goes out when Twitch has a picture of the stream, in five minutes at the latest/);
    assert.equal((await say('kick')).detail, 'there is a post about this stream already');
    await w.minutes(2); assert.equal(w.sky.posts.length, 0);
    w.preview(); await w.minutes(1);
    assert.deepEqual([w.sky.posts.length, w.sky.posts[0].text, w.sky.posts[0].embed.external.uri, w.sky.posts[0].embed.external.thumb.ref.$link], [1, 'I am live: Cozy farming #stardew', 'https://www.twitch.tv/maple', 'pic1']);
    assert.deepEqual(w.sky.posts[0].facets, [{ index: { byteStart: 24, byteEnd: 32 }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'stardew' }] }]);
    await w.minutes(10); assert.equal((await say('twitch')).status, 'skipped');
    w.start += 86_400_000; assert.equal((await say('twitch')).status, 'ok'); assert.equal(w.sky.posts.length, 2);
    await say('twitch', { once: false }); assert.equal(w.sky.posts.length, 3);
});

test('a post: after five minutes without a picture, not when the stream ended before, with an own picture at once', async () => {
    const w = world(); await w.connect(); w.live.twitch = { live: true };
    await w.svc.post(7, { text: 'Hi' }, w.online()); await w.minutes(5);
    assert.deepEqual([w.sky.posts.length, 'thumb' in w.sky.posts[0].embed.external], [1, false]);
    w.start++; await w.svc.post(7, { text: 'Hi' }, w.online()); await w.event('stream.offline'); await w.minutes(6); assert.equal(w.sky.posts.length, 1);
    w.start++; await w.svc.post(7, { text: 'Hi', picture: 'media', media: 'Logo' }, w.online()); assert.equal(w.sky.posts.length, 2); assert.ok(w.sky.posts[1].embed.external.thumb);
    w.start++; assert.match((await w.svc.post(7, { text: 'Hi', picture: 'media', media: 'Gone' }, w.online())).detail, /without a picture \(there is none with that name/);
    w.start++; w.live.kick = { live: true, thumbnail: 'https://images.kick.example/x.webp' }; w.pictures['images.kick.example'] = 'https://images.kick.example/x.webp';
    await w.svc.post(7, { text: 'Hi' }, w.online('kick')); assert.deepEqual([w.sky.posts[3].embed.external.uri, !!w.sky.posts[3].embed.external.thumb], ['https://kick.com/maplek', true]);
    w.start++; assert.equal((await w.svc.post(7, { text: 'Hi', platform: 'twitch' }, w.online('kick'))).status, 'ok', 'Twitch is live as well');
    w.live.twitch = null; w.start++; assert.match((await w.svc.post(7, { text: 'Hi', platform: 'twitch' }, w.online('kick'))).detail, /not live on Twitch yet/);
});

test('an app password that was withdrawn: one try, then a plain reason until it is connected again; disconnecting forgets everything', async () => {
    const w = world(); await w.connect(); w.live.twitch = { live: true };
    await w.svc.badge(7, {}, w.online());
    w.sky.password = 'other'; w.sky.refresh = null; w.t += 180 * MIN;
    for (let i = 0; i < 3; i++) assert.deepEqual(await w.svc.badge(7, {}, null), { status: 'failed', detail: 'Bluesky did not accept the app password. Make a new one on Bluesky and connect again.' });
    assert.equal(w.sky.calls.filter((c) => c[1] === 'com.atproto.server.createSession').length, 2);
    assert.equal((await w.svc.view(7)).refused, true);
    w.live.twitch = { live: false }; await w.minutes(5); assert.equal(w.settings.blueskyState.badge, null, 'nothing left to try again');
    w.live.twitch = { live: true }; w.sky.password = APP; await w.connect(); await w.svc.badge(7, {}, null); assert.ok(w.sky.record);
    await w.svc.disconnect(7);
    assert.deepEqual([w.settings.bluesky, w.settings.blueskyState, w.sky.record, w.sky.refresh], [null, null, null, null]);
    assert.deepEqual(await w.svc.post(7, { text: 'Hi' }, null), { status: 'skipped', detail: 'Bluesky is not connected. Connect it under Connections.' });
});

test('the words of a post: 300 signs, links and hashtags by their bytes, a name notifies nobody', () => {
    const r = richText('Grüße 🌱 https://example.com/a?b=1, @maple.bsky.social #hof #1');
    assert.deepEqual(r.facets.map((f) => [Buffer.from(r.text).subarray(f.index.byteStart, f.index.byteEnd).toString(), f.features[0].$type.split('#')[1]]), [['https://example.com/a?b=1', 'link'], ['#hof', 'tag']]);
    const long = richText('👩‍🌾'.repeat(400)).text;
    assert.equal([...new Intl.Segmenter().segment(long)].length, 300); assert.ok(long.endsWith('…'));
});

test('a picture is made to fit: a JPEG, at most 1200 wide', async () => {
    const { default: sharp } = await import('sharp');
    const big = await sharp({ create: { width: 2400, height: 1350, channels: 4, background: { r: 10, g: 200, b: 90, alpha: 0.5 } } }).png().toBuffer();
    const meta = await sharp(await shrinkPicture(big, 1_000_000)).metadata();
    assert.deepEqual([meta.format, meta.width, meta.height], ['jpeg', 1200, 675]);
    assert.equal(await shrinkPicture(big, 100), null);
});

test('the safe POST: https and public addresses only, a refusal comes with its words', async () => {
    const seen = []; const transport = async (o) => { seen.push(o); return { status: 400, headers: {}, body: '{"error":"X"}' }; };
    const resolver = async (h) => [{ address: h === 'inside.example' ? '127.0.0.1' : '8.8.8.8', family: 4 }];
    assert.deepEqual(await publicPost('https://pds.example/xrpc/a', { body: '{}', headers: { Authorization: 'Bearer x' }, resolver, transport }), { ok: false, status: 400, text: '{"error":"X"}' });
    assert.deepEqual([seen[0].method, seen[0].address, seen[0].headers['Content-Length'], seen[0].body.toString()], ['POST', '8.8.8.8', '2', '{}']);
    for (const url of ['http://pds.example/', 'https://inside.example/', 'https://user:pw@pds.example/', 'https://127.0.0.1/', 'https://pds.example:8443/']) await assert.rejects(publicPost(url, { resolver, transport }), undefined, url);
    assert.equal(seen.length, 1);
});

test('the two steps: what they check, a dry run touches nothing', async () => {
    const did = []; const steps = blueskySteps({ badge: async (...a) => { did.push(['badge', ...a]); return { status: 'ok' }; }, endBadge: async (...a) => { did.push(['end', ...a]); return { status: 'ok' }; }, post: async (...a) => { did.push(['post', ...a]); return { status: 'ok' }; } });
    for (const s of steps) registerActionType(s);
    assert.deepEqual(validateActions([{ type: 'bluesky.badge' }, { type: 'bluesky.badge', mode: 'off', platform: 'kick' }, { type: 'bluesky.post', text: 'Hi', platform: 'x' }], {}).value,
        [{ type: 'bluesky.badge', mode: 'on', platform: 'event' }, { type: 'bluesky.badge', mode: 'off' }, { type: 'bluesky.post', text: 'Hi', platform: 'event', picture: 'stream', once: 'stream' }]);
    assert.deepEqual(validateActions([{ type: 'bluesky.post', text: ' ' }, { type: 'bluesky.post', text: 'x', picture: 'media' }], {}).errors, ['Post on Bluesky with title and picture: enter what to say.', 'Post on Bluesky with title and picture: pick a picture from your media.']);
    const ctx = { profile: { id: 7 }, ev: { type: 'stream.online' }, render: async (t) => t.replace('{x}', 'y') };
    const [badge, post] = steps;
    assert.deepEqual([await badge.execute({ mode: 'on' }, { ...ctx, dryRun: true }), await post.execute({ text: '{x}' }, { ...ctx, dryRun: true })], [{ status: 'dry', detail: 'would show your live badge' }, { status: 'dry', detail: 'would post on Bluesky: y' }]);
    assert.equal(did.length, 0);
    await badge.execute({ mode: 'off' }, ctx); await post.execute({ text: '{x}', once: 'always' }, ctx);
    assert.deepEqual([did[0], did[1][2].text, did[1][2].once], [['end', 7], 'y', false]);
});

test('the Connections page: connect with a label for each field, an error in words, disconnect after asking; never the password', async () => {
    const page = (bluesky, api = {}) => studioPage('stream-bot/connections', { scripts: ['stream-bot.js'], api, locals: { active: 'connections', pageTitle: 'Connections', profile: { id: 7 }, notice: null, channels: [], linkable: [], grant: null, scopes: [], reapprove: [], tipSources: [],
        tipOptions: { kofi: [], fourthwall: [], throne: null, bmac: null }, heart: { pulsoid: { configured: false }, source: null }, bluesky, botSettings: { storeChat: false, webhookAllowHosts: [] }, youtube: null } });
    const p = await page({ connected: false, handle: null, refused: false, lastError: null, badge: false }, { 'POST /stream/bot/api/bluesky': { status: 400, error: 'Bluesky did not accept the app password.' } });
    for (const id of ['sb-bsky-name', 'sb-bsky-password']) assert.ok(p.document.querySelector(`label[for="${id}"]`));
    assert.equal(p.$('sb-bsky-password').getAttribute('type'), 'password');
    await p.set('sb-bsky-name', 'maple'); await p.set('sb-bsky-password', APP); await p.submit('sb-bsky-form');
    assert.deepEqual(p.calls.at(-1), { method: 'POST', url: '/stream/bot/api/bluesky', body: { name: 'maple', password: APP } });
    assert.equal(p.text('sb-bsky-status'), 'Bluesky did not accept the app password.');
    const on = await page({ connected: true, handle: 'maple.bsky.social', refused: true, lastError: 'Make a new one.', badge: true });
    assert.match(on.document.body.textContent.replace(/\s+/g, ' '), /@maple\.bsky\.social Connect again Make a new one\. Your live badge is on\./);
    await on.click('sb-bsky-remove'); assert.equal(on.calls.at(0).method, 'DELETE');
    assert.equal((await page(null)).$('sb-bsky-form'), null, 'not shown where it is not loaded');
});
