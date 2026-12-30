import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encryptPayload, vapidAuthorization, generateVapidKeys, allowedEndpoint, deviceKind, b64u } from '../core/web-push/crypto.js';
import { createPushService, normalisePrefs, safeUrl, CATEGORIES } from '../core/web-push/service.js';
import { phoneOffer, verifyGuildAccess } from '../core/web-push/index.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { manageableGuilds } from '../dashboard/routes/push.js';
import { DELETE_PLAN, redactRow } from '../core/privacy-tables.js';

/*
 * Web Push (core/web-push): the RFC 8291 example message byte for byte, a VAPID JWT that verifies, the push-service allow-list,
 * and the service with a fake store and fetch: settings, owner-only server alerts, per-server alerts re-checked at send time,
 * payloads that never carry message content, removal on 404/410, rate limits. No database, no network.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OWNER = '111111111111111111';
const MOD = '333333333333333333';
const GUILD = '444444444444444444';

test('RFC 8291 example: the exact message body', () => {
    const out = encryptPayload('When I grow up, I want to be a watermelon', {
        p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    }, { salt: b64u.dec('DGv6ra1nlYgDCS1FRnbzlw'), senderPrivateKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw' });
    assert.equal(b64u.enc(out), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
    assert.throws(() => encryptPayload('x', { p256dh: 'AAAA', auth: 'BTBZMqHH6r4Tts7J_aSIgg' }));
    assert.throws(() => encryptPayload('x'.repeat(4000), { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' }));
});

test('VAPID: an ES256 JWT for the push service origin that verifies with the public key', () => {
    const k = generateVapidKeys();
    assert.equal(b64u.dec(k.publicKey).length, 65);
    assert.equal(b64u.dec(k.privateKey).length, 32);
    const now = Date.UTC(2026, 10, 21);
    const h = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', { ...k, subject: 'https://certifriedmultitool.com' }, { now });
    const m = h.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/);
    assert.ok(m);
    assert.equal(m[4], k.publicKey);
    const claims = JSON.parse(b64u.dec(m[2]).toString());
    assert.equal(claims.aud, 'https://fcm.googleapis.com');
    assert.equal(claims.sub, 'https://certifriedmultitool.com');
    assert.ok(claims.exp - now / 1000 <= 24 * 3600);
    const pub = b64u.dec(k.publicKey);
    const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u.enc(pub.subarray(1, 33)), y: b64u.enc(pub.subarray(33)) }, format: 'jwk' });
    assert.ok(crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, b64u.dec(m[3])));
});

test('endpoints: only https push services; device kinds', () => {
    for (const ok of ['https://fcm.googleapis.com/fcm/send/x', 'https://web.push.apple.com/QH8', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) assert.ok(allowedEndpoint(ok), ok);
    for (const bad of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://evil.example/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.example/x', 'https://u:p@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'not a url']) assert.ok(!allowedEndpoint(bad), bad);
    assert.equal(deviceKind('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile'), 'ios');
    assert.equal(deviceKind('Mozilla/5.0 (Linux; Android 15) Chrome'), 'android');
    assert.equal(deviceKind('Mozilla/5.0 (Windows NT 10.0)'), 'desktop');
});

test('prefs: defaults, owner-only server alerts, servers limited to the known categories; safe links', () => {
    const p = normalisePrefs(null);
    assert.equal(p.categories.mod_alerts, true);
    assert.equal(p.categories.go_live, false);
    assert.ok(!('server_alerts' in p.categories));
    assert.equal(normalisePrefs(null, { isOwner: true }).categories.server_alerts, true);
    const g = normalisePrefs({ guilds: { [GUILD]: { mod_alerts: true, evil: true }, 'x': { mod_alerts: true } } });
    assert.deepEqual(g.guilds, { [GUILD]: { mod_alerts: true } });
    assert.equal(safeUrl('/manage/1'), '/manage/1');
    assert.equal(safeUrl('https://evil.example'), '/');
    assert.equal(safeUrl('//evil.example'), '/');
    assert.equal(safeUrl('/x"onload'), '/');
    assert.ok(CATEGORIES.find((c) => c.key === 'server_alerts').ownerOnly);
});

function setup({ status = 201, verify = async () => true } = {}) {
    const devices = new Map();   // id -> { userId, endpoint, p256dh, auth }
    const prefs = new Map();
    let next = 1;
    const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
    const sub = (n) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`, keys: { p256dh: b64u.enc(ua.getPublicKey()), auth: b64u.enc(crypto.randomBytes(16)) } });
    const store = {
        async upsert(userId, d) { for (const [id, v] of devices) if (v.endpoint === d.endpoint) { devices.set(id, { ...v, ...d, userId }); return id; } devices.set(next, { ...d, userId }); return next++; },
        async devices(userId) { return [...devices].filter(([, v]) => v.userId === userId).map(([id, v]) => ({ id, label: v.label, kind: v.kind })); },
        async hasEndpoint(userId, e) { for (const [id, v] of devices) if (v.userId === userId && v.endpoint === e) return id; return null; },
        async removeDevice(userId, id) { const v = devices.get(id); if (v && v.userId === userId) { devices.delete(id); return 1; } return 0; },
        async removeEndpoint(userId, e) { for (const [id, v] of devices) if (v.userId === userId && v.endpoint === e) { devices.delete(id); return 1; } return 0; },
        async targets(userId) { return [...devices].filter(([, v]) => v.userId === userId).map(([id, v]) => ({ id, endpoint: v.endpoint, p256dh: v.p256dh, auth: v.auth })); },
        async markSuccess() {}, async markFailure() {}, async removeById(id) { devices.delete(id); },
        async getPrefs(u) { return prefs.get(u) || null; }, async setPrefs(u, p) { prefs.set(u, p); },
        async guildSubscribers(g, cat) { return [...prefs].filter(([, p]) => p.guilds?.[g]?.[cat]).map(([u]) => u).filter((u) => [...devices.values()].some((d) => d.userId === u)); },
    };
    const sent = [];
    const fetchImpl = async (url, init) => { sent.push({ url, headers: init.headers, body: init.body }); return { status: typeof status === 'function' ? status(url) : status }; };
    const keys = { ...generateVapidKeys(), subject: 'https://certifriedmultitool.com' };
    const svc = createPushService({ store, keys, fetchImpl, verifyGuild: verify, guildName: () => 'Maple Hollow', ownerId: OWNER, now: () => Date.now() });
    return { svc, store, sent, sub, devices, ua };
}

/** Decrypt what was sent, as the browser would (RFC 8291), to read the payload. */
function open(body, ua, auth) {
    const salt = body.subarray(0, 16); const idlen = body[20]; const asPub = body.subarray(21, 21 + idlen); const ct = body.subarray(21 + idlen);
    const shared = ua.computeSecret(asPub);
    const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, b64u.dec(auth), Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPub]), 32));
    const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce); d.setAuthTag(ct.subarray(ct.length - 16));
    const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
    return JSON.parse(pt.subarray(0, pt.lastIndexOf(2)).toString());
}

test('service: subscribe validates; a mod alert says only the server name; re-checked with Discord; owner-only server alerts', async () => {
    let allowed = true;
    const { svc, sent, sub, ua, devices } = setup({ verify: async (g, u, cat) => allowed && g === GUILD && cat === 'mod_alerts' });
    await assert.rejects(svc.subscribe(MOD, { endpoint: 'https://evil.example/x', keys: sub(1).keys }), (e) => e.status === 400);
    await assert.rejects(svc.subscribe(MOD, { endpoint: sub(1).endpoint, keys: { p256dh: 'short', auth: 'x' } }), (e) => e.status === 400);
    const s1 = sub(1);
    await svc.subscribe(MOD, s1, { label: 'Phone', userAgent: 'Android' });
    await svc.savePrefs(MOD, { guilds: { [GUILD]: { mod_alerts: true }, '555555555555555555': { mod_alerts: true } } }, { manageableGuildIds: [GUILD] });
    assert.deepEqual(Object.keys((await svc.prefs(MOD)).guilds), [GUILD], 'only servers they manage');

    assert.equal((await svc.notifyGuild(GUILD, 'mod_alerts', { url: `/manage/${GUILD}` })).sent, 1);
    const p = open(sent[0].body, ua, s1.keys.auth);
    assert.deepEqual(Object.keys(p).sort(), ['b', 'g', 't', 'ts', 'u', 'urgency'].sort());
    assert.equal(p.b, 'New mod alert in Maple Hollow');
    assert.equal(p.u, `/manage/${GUILD}`);
    assert.equal(sent[0].headers['Content-Encoding'], 'aes128gcm');
    assert.match(sent[0].headers.Authorization, /^vapid t=.+, k=.+$/);
    assert.equal((await svc.notifyGuild(GUILD, 'mod_alerts', {})).sent, 0, 'the same tag within a minute is sent once');

    allowed = false;
    assert.equal((await svc.notifyGuild(GUILD, 'mod_alerts', { tag: 'other' })).sent, 0, 'no longer a moderator there: nothing');
    assert.equal((await svc.notifyOwner('server_alerts', { body: 'x', tag: 'a' })).sent, 0, 'owner has no device');
    assert.equal((await svc.notifyUser(MOD, 'server_alerts', { body: 'x' })).sent, 0, 'server alerts are owner-only');
    const so = sub(2);
    await svc.subscribe(OWNER, so, {});
    assert.equal((await svc.notifyOwner('server_alerts', { title: 'Server alert', body: 'New alert in #server-alerts', tag: 'srv-1' })).sent, 1);
    assert.equal(devices.size, 2);
});

test('what needs fixing reaches only people who ticked that server and can open its dashboard', async () => {
    const { svc, sent, sub, ua } = setup();
    const s1 = sub(1);
    await svc.subscribe(MOD, s1, {});
    assert.equal((await svc.notifyGuild(GUILD, 'needs_fixing', {})).sent, 0, 'a device alone is not enough: nobody gets this without asking');
    await svc.savePrefs(MOD, { guilds: { [GUILD]: { needs_fixing: true } } }, { manageableGuildIds: [GUILD] });
    assert.equal((await svc.notifyGuild(GUILD, 'needs_fixing', { url: `/manage/${GUILD}` })).sent, 1);
    const p = open(sent[0].body, ua, s1.keys.auth);
    assert.deepEqual([p.t, p.b, p.u], ['Needs fixing', 'Something stopped working in Maple Hollow', `/manage/${GUILD}`]);

    const member = (perms) => ({ permissions: { has: (x) => perms.includes(x) } });
    const before = globalThis.botManager;
    const as = (perms) => { globalThis.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[GUILD, { id: GUILD, members: { fetch: async () => member(perms) } }]]) } }) }; };
    try {
        as(['ManageGuild']);
        assert.equal(await verifyGuildAccess(GUILD, MOD, 'needs_fixing'), true);
        as(['ModerateMembers']);
        assert.equal(await verifyGuildAccess(GUILD, MOD, 'mod_alerts'), true, 'a moderator gets mod alerts');
    } finally { globalThis.botManager = before; }
});

test('the offer to get it on a phone: on the pages it is about, for people who do not have it yet', async () => {
    const push = (devices, enabled = true) => ({ enabled, devices: async () => devices });
    assert.equal(await phoneOffer(MOD, 'overview', push([])), 'when something here needs fixing');
    assert.equal(await phoneOffer(MOD, 'streamers', push([])), 'go-live posts');
    for (const none of [await phoneOffer(MOD, 'leveling', push([])), await phoneOffer(MOD, 'overview', push([{ id: 1 }])), await phoneOffer(MOD, 'overview', push([], false)), await phoneOffer(null, 'overview', push([])),
        await phoneOffer(MOD, 'constructor', push([])), await phoneOffer(MOD, 'overview', { enabled: true, devices: async () => { throw new Error('no table'); } })]) assert.equal(none, null);

    const views = path.join(root, 'dashboard/views');
    const render = (view, locals) => createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, view), locals);
    const drift = { guild: { id: GUILD }, permDrift: { problems: [{ key: 'x', text: 'The bot is missing **Ban Members**.', fix: 'Give it back.' }], total: 1, checkedAt: null } };
    const offer = /<a [^>]*href="\/settings\/notifications"[^>]*>Tell me on my phone<\/a>/;
    assert.match(render('partials/manage/_perm-drift-banner.ejs', { ...drift, phoneOffer: 'x' }), offer);
    assert.doesNotMatch(render('partials/manage/_perm-drift-banner.ejs', drift), offer, 'not for those who have it');
    const help = { page: 'streamers', help: 'Follows streamers.', recommended: null };
    assert.match(render('partials/kit/_help.ejs', { help, phoneOffer: 'go-live posts' }), /On your phone: <a href="\/settings\/notifications">get go-live posts as a notification<\/a>/);
    assert.doesNotMatch(render('partials/kit/_help.ejs', { help }), /On your phone/);
});

test('service: 404/410 removes the device; categories switched off are not sent; hourly cap', async () => {
    const { svc, sent, sub, devices } = setup({ status: (u) => (String(u).endsWith('device-9') ? 410 : 201) });
    await svc.subscribe(MOD, sub(9), {});
    await svc.subscribe(MOD, sub(8), {});
    assert.equal((await svc.notifyUser(MOD, 'highlights', { body: 'ready', tag: 'h1' })).sent, 1);
    assert.equal(devices.size, 1, 'the gone device was removed');
    await svc.savePrefs(MOD, { categories: { highlights: false } });
    assert.equal((await svc.notifyUser(MOD, 'highlights', { body: 'ready', tag: 'h2' })).sent, 0);
    let n = 0;
    for (let i = 0; i < 40; i++) n += (await svc.notifyUser(MOD, 'studio', { body: 'x', tag: `s${i}` })).sent;
    assert.ok(n <= 30, `capped (${n})`);
    assert.ok(sent.length <= 32);
});

test('dashboard: servers offered are the ones with Manage Server and a CertiFried bot', () => {
    const user = { guilds: [
        { id: '1', name: 'Zeta', permissions: String(0x20) }, { id: '2', name: 'Alpha', permissions: '0' }, { id: '3', name: 'Beta', owner: true, permissions: '0' }, { id: '4', name: 'NoBot', permissions: String(0x20) },
    ] };
    assert.deepEqual(manageableGuilds(user, (id) => id !== '4').map((g) => g.name), ['Beta', 'Zeta']);
});

test('privacy: push tables are deleted with the account and their secrets redacted in an export', () => {
    for (const t of ['push_subscriptions', 'push_preferences']) assert.ok(DELETE_PLAN.some((p) => p.table === t && p.column === 'discord_user_id'), t);
    const r = redactRow({ id: 1, discord_user_id: '1', endpoint_hash: 'h', endpoint_encrypted: '{}', keys_encrypted: '{}', device_label: 'Phone' });
    assert.equal(r.endpoint_hash, '[redacted]'); assert.equal(r.endpoint_encrypted, '[redacted]'); assert.equal(r.keys_encrypted, '[redacted]'); assert.equal(r.device_label, 'Phone');
});

test('PWA files: manifest, service worker never caches API or pages, offline page has no inline script', () => {
    const man = JSON.parse(fs.readFileSync(path.join(root, 'dashboard/public/manifest.webmanifest'), 'utf8'));
    assert.equal(man.display, 'standalone');
    assert.ok(man.icons.some((i) => i.sizes === '192x192') && man.icons.some((i) => i.sizes === '512x512') && man.icons.some((i) => i.purpose === 'maskable'));
    for (const i of man.icons) assert.ok(fs.existsSync(path.join(root, 'dashboard/public', i.src)), i.src);
    const sw = fs.readFileSync(path.join(root, 'dashboard/public/sw.js'), 'utf8');
    assert.ok(!/cache\.put|\.put\(/.test(sw), 'nothing is added to the cache at run time');
    assert.match(sw, /SHELL_FILES = \['\/offline\.html', '\/icons\/icon-192\.png'\]/);
    assert.match(sw, /req\.mode !== 'navigate'/);
    const off = fs.readFileSync(path.join(root, 'dashboard/public/offline.html'), 'utf8');
    assert.ok(!/<script|onclick=/i.test(off));
    const head = fs.readFileSync(path.join(root, 'dashboard/views/partials/site-head.ejs'), 'utf8');
    assert.ok(head.includes('/manifest.webmanifest') && head.includes('apple-touch-icon') && head.includes('/js/pwa.js'));
});

test('Studio hook: only an unexpected close of a Studio device, and only if it did not come back', async () => {
    const { studioDisconnectHook, UNEXPECTED } = await import('../core/web-push/studio-hook.js');
    assert.ok(UNEXPECTED.has(1006) && UNEXPECTED.has(4408) && !UNEXPECTED.has(1000) && !UNEXPECTED.has(4409));
    const timers = [];
    const sentTo = [];
    let online = [];
    const hook = studioDisconnectHook({
        store: { async getProfile(id) { return { id, ownerDiscordId: '999999999999999999' }; } },
        hub: { connected: () => online }, isLive: async () => true, notify: (u, o) => sentTo.push([u, o]), setTimer: (fn) => timers.push(fn),
    });
    hook({ kind: 'overlay', profileId: 1, deviceId: 5 }, 1006);
    hook({ kind: 'studio', profileId: 1, deviceId: 5 }, 1000);
    hook({ kind: 'studio', profileId: 1, deviceId: 5 }, 4409);
    assert.equal(timers.length, 0);
    hook({ kind: 'studio', profileId: 1, deviceId: 5 }, 1006);
    online = [{ deviceId: 5 }];
    await timers.shift()();
    assert.equal(sentTo.length, 0, 'it came back');
    hook({ kind: 'studio', profileId: 1, deviceId: 5 }, 4408);
    online = [];
    await timers.shift()();
    assert.deepEqual(sentTo, [['999999999999999999', { live: true }]]);
});
