'use strict';
/*
 * Task 2.7: the all-in-one app's built-in CertiFried docks.
 *   obs-docks.js   DOCKS, checkDockUrls, and the app's saved dock addresses (secret 'dockUrls')
 *   engine-main.js createDockSync: docks.set {docks:[{id, title, url}]} to the bridge, at start and on change
 *   main.js        prepareDocks uses them (checked against its source, like the other main.js wiring tests)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DOCKS, DOCK_PATH, checkDockUrls, savedDockUrls, saveDockUrls, forgetDockUrls, DOCK_URLS_SECRET, dockKeyOf, pickImportedDockKey } = require('../src/main/obs-docks');
const { createConfig } = require('../src/main/config');
const { createDockSync, importAppDocks, noticeText } = require('../src/engine/engine-main');

const KEY = `sbk_${'A'.repeat(22)}`;
const SITE_CHECK = { origin: 'https://certifriedmultitool.com', siteHost: 'certifriedmultitool.com' };
const urlsFor = (base = 'https://certifriedmultitool.com', key = KEY) => ({
    activity: `${base}/stream/bot/dock/activity?key=${key}`,
    controls: `${base}/stream/bot/dock/controls?key=${key}`,
    chat: `${base}/stream/bot/dock/chat?key=${key}`,
});
const dpapi = () => ({
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(`DP:${Buffer.from(s).toString('hex')}`),
    decryptString: (b) => Buffer.from(b.toString().slice(3), 'hex').toString(),
});
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cfs-docks-'));

test('DOCKS: activity, controls, chat with their titles; main.js uses this list (no copy of its own)', () => {
    assert.deepEqual(DOCKS.map((d) => [d.key, d.title]), [['activity', 'CertiFried Activity'], ['controls', 'CertiFried Controls'], ['chat', 'CertiFried Chat']]);
    assert.ok(Object.isFrozen(DOCKS) && DOCKS.every((d) => Object.isFrozen(d)));
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
    assert.doesNotMatch(main, /const DOCKS = /, 'main.js has no DOCKS of its own');
    assert.match(main, /DOCKS, checkDockUrls, savedDockUrls, saveDockUrls, forgetDockUrls, dockKeyOf, pickImportedDockKey \} = require\('\.\/obs-docks'\)/);
});

test('checkDockUrls: only dock pages on Studio\'s own server or the CertiFried site; throws otherwise', () => {
    assert.deepEqual(checkDockUrls(urlsFor(), SITE_CHECK), urlsFor());
    // a self-hosted server (Studio's own origin)
    const local = { origin: 'http://127.0.0.1:3000', siteHost: 'certifriedmultitool.com' };
    assert.deepEqual(checkDockUrls(urlsFor('http://127.0.0.1:3000'), local), urlsFor('http://127.0.0.1:3000'));
    assert.throws(() => checkDockUrls(urlsFor('https://evil.test'), SITE_CHECK), /another site/);
    assert.throws(() => checkDockUrls(urlsFor('http://certifriedmultitool.com'), SITE_CHECK), /another site/);
    assert.throws(() => checkDockUrls({ ...urlsFor(), chat: 'https://certifriedmultitool.com/dashboard' }, SITE_CHECK), /unexpected dock address/);
    assert.throws(() => checkDockUrls({ activity: urlsFor().activity }, SITE_CHECK));
    assert.throws(() => checkDockUrls(null, SITE_CHECK));
    for (const u of Object.values(urlsFor())) assert.match(new URL(u).pathname, DOCK_PATH);
});

test('saved dock addresses (app only): DPAPI secret dockUrls, checked again on load, forgotten on unpair', () => {
    const dir = tmp();
    const cfg = createConfig({ dir, safeStorage: dpapi() });
    assert.equal(savedDockUrls(cfg, SITE_CHECK), null, 'nothing saved');
    assert.equal(saveDockUrls(cfg, urlsFor()), 'dpapi');
    const onDisk = fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8');
    assert.ok(!onDisk.includes(KEY) && !onDisk.includes('stream/bot/dock'), 'never in plain text');
    assert.equal(DOCK_URLS_SECRET, 'dockUrls');

    // a restart reads them back
    const again = createConfig({ dir, safeStorage: dpapi() });
    assert.deepEqual(savedDockUrls(again, SITE_CHECK), urlsFor());
    // for another server they are not used
    assert.equal(savedDockUrls(again, { origin: 'https://other.test', siteHost: 'other.test' }), null);
    // unreadable: not used
    again.setSecret('dockUrls', 'not json');
    assert.equal(savedDockUrls(again, SITE_CHECK), null);
    again.setSecret('dockUrls', JSON.stringify({ chat: urlsFor().chat }));
    assert.equal(savedDockUrls(again, SITE_CHECK), null);

    saveDockUrls(again, urlsFor());
    forgetDockUrls(again);
    assert.equal(again.hasSecret('dockUrls'), false);
    forgetDockUrls(again); // nothing saved: fine
    fs.rmSync(dir, { recursive: true, force: true });
});

test('main.js prepareDocks: a saved key is used in the app (no new key), a new one is saved; Electron never saves', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
    const fn = main.slice(main.indexOf('async function prepareDocks('), main.indexOf('\n}\n', main.indexOf('async function prepareDocks(')));
    assert.match(fn, /if \(!dockUrls && !regenerate && isApp\(\)\) dockUrls = savedDockUrls\(config, dockUrlCheck\(\)\);/);
    assert.ok(fn.indexOf('savedDockUrls') < fn.indexOf("engine.request('docks.key'"), 'the saved key comes before asking the server');
    assert.match(fn, /const urls = checkDockUrls\(r\?\.urls, dockUrlCheck\(\)\);/);
    assert.match(fn, /if \(isApp\(\) && saveDockUrls\(config, urls\)/);
    const unpair = main.slice(main.indexOf("handle('unpair'"), main.indexOf("handle('server:set'"));
    assert.match(unpair, /dockUrls = null;[\s\S]*forgetDockUrls\(config\);/);
});

function fakeRegistry(results) {
    const calls = [];
    const reg = {
        results,
        calls,
        async invoke(channel, payload) {
            calls.push([channel, payload]);
            const r = typeof reg.results[channel] === 'function' ? reg.results[channel](payload) : reg.results[channel];
            if (r instanceof Error) throw r;
            return r ?? { ok: false, error: 'unknown call' };
        },
    };
    return reg;
}
const TITLES = { activity: 'CertiFried Activity', controls: 'CertiFried Controls', chat: 'CertiFried Chat' };
const payloadFor = (urls, notice = '') => ({ docks: ['activity', 'controls', 'chat'].map((k) => ({ id: k, title: TITLES[k], url: urls?.[k] ?? '' })), notice });

test('createDockSync: sends the three docks with their addresses once; the same payload is not sent again', async () => {
    const registry = fakeRegistry({ 'docks:current': { ok: true, urls: urlsFor() } });
    const sent = [];
    const sync = createDockSync({ registry, send: async (p) => { sent.push(p); } });
    await sync.start();
    assert.deepEqual(registry.calls, [['docks:current', {}]], 'only the key in use: never docks:prepare (no new key)');
    assert.deepEqual(sent, [payloadFor(urlsFor())]);
    await sync.onState({ engine: { status: 'connected' }, docks: { ready: true } });
    assert.equal(sent.length, 1, 'unchanged: not sent again');
    // a key made in Studio (its own "Make new addresses"): the next state push carries it to the app
    registry.results['docks:current'] = { ok: true, urls: urlsFor(undefined, `sbk_${'B'.repeat(22)}`) };
    await sync.onState({});
    assert.equal(sent.length, 2);
    assert.match(sent[1].docks[2].url, /sbk_B{22}$/);
});

test('createDockSync: no key yet: the docks are sent without addresses (not set up); Studio never makes one on its own', async () => {
    const registry = fakeRegistry({ 'docks:current': { ok: true, urls: null } });
    const sent = [];
    const sync = createDockSync({ registry, send: async (p) => { sent.push(p); } });
    await sync.start();
    for (let i = 0; i < 5; i++) await sync.onState({ engine: { status: i % 2 ? 'connected' : 'connecting' }, docks: { ready: false } });
    assert.deepEqual(sent, [payloadFor(null)]);
    assert.ok(registry.calls.every(([c]) => c === 'docks:current'), 'connecting to CertiFried makes no dock key');
    // docks:current failing (a bad server address) is "no key"
    const failing = fakeRegistry({ 'docks:current': new Error('bad_server') });
    const sent2 = [];
    await createDockSync({ registry: failing, send: async (p) => { sent2.push(p); } }).start();
    assert.deepEqual(sent2, [payloadFor(null)]);
});

test('createDockSync.reconnect: the person asked: a key is made (regenerate when one exists); a failure comes back as the notice', async () => {
    let urls = null;
    const registry = fakeRegistry({
        'docks:current': () => ({ ok: true, urls }),
        'docks:prepare': () => ({ ok: false, error: 'Connect Studio to CertiFried first (and the server needs the dock update).' }),
    });
    const sent = [];
    const sync = createDockSync({ registry, send: async (p) => { sent.push(p); } });
    await sync.start();
    await sync.reconnect();
    assert.deepEqual(registry.calls.filter(([c]) => c === 'docks:prepare'), [['docks:prepare', { regenerate: false }]], 'no key yet: the first key');
    assert.deepEqual(sent.at(-1), payloadFor(null, 'Connect Studio to CertiFried first (and the server needs the dock update).'));
    await sync.reconnect(); // the same answer again: still sent (the bridge waits for one)
    assert.equal(sent.length, 3);

    urls = urlsFor();
    registry.results['docks:prepare'] = () => { urls = urlsFor(undefined, `sbk_${'N'.repeat(22)}`); return { ok: true, urls }; };
    await sync.reconnect();
    assert.deepEqual(registry.calls.filter(([c]) => c === 'docks:prepare').at(-1), ['docks:prepare', { regenerate: true }], 'a key exists (the server replaced it): a new one');
    assert.deepEqual(sent.at(-1), payloadFor(urls));
    // a notice never carries control characters (the bridge refuses them)
    registry.results['docks:prepare'] = () => ({ ok: false, error: 'line one\nline two' });
    await sync.reconnect();
    assert.equal(sent.at(-1).notice, 'line one line two');
    registry.results['docks:prepare'] = new Error('boom');
    await sync.reconnect();
    assert.equal(sent.at(-1).notice, 'CertiFried did not answer. Try again in a moment.');
});

test('createDockSync: a refused docks.set never escapes; a push during a run runs once more', async () => {
    const registry = fakeRegistry({ 'docks:current': { ok: true, urls: urlsFor() } });
    await createDockSync({ registry, send: async () => { throw Object.assign(new Error('unknown method docks.set'), { code: 'unknown_method' }); } }).start();

    let release;
    const gate = new Promise((r) => { release = r; });
    let n = 0;
    const slow = fakeRegistry({});
    slow.invoke = async (channel, payload) => { slow.calls.push([channel, payload]); n++; if (n === 1) await gate; return { ok: true, urls: urlsFor(undefined, n === 1 ? KEY : `sbk_${'C'.repeat(22)}`) }; };
    const sent = [];
    const s2 = createDockSync({ registry: slow, send: async (p) => { sent.push(p); } });
    const first = s2.start();
    const second = s2.onState({});
    release();
    await first; await second;
    assert.equal(slow.calls.length, 2, 'the push during the run made one more run, not two at once');
    assert.equal(sent.length, 2);
    assert.match(sent[1].docks[0].url, /sbk_C{22}$/);
});

test('pickImportedDockKey: one usable address is enough; the first key wins, entries with another key are left', () => {
    const k1 = `sbk_${crypto.randomBytes(16).toString('base64url')}`;
    const k2 = `sbk_${crypto.randomBytes(16).toString('base64url')}`;
    const u = (kind, key, base = 'https://certifriedmultitool.com') => `${base}/stream/bot/dock/${kind}?key=${key}`;
    // partial set: chat and activity only
    let r = pickImportedDockKey([{ id: 'chat', title: 'Chat', url: u('chat', k1) }, { id: 'activity', title: 'Act', url: u('activity', k1) }], SITE_CHECK);
    assert.deepEqual(r.urls, { activity: u('activity', k1), controls: u('controls', k1), chat: u('chat', k1) });
    assert.equal(r.key, k1);
    assert.deepEqual(r.taken, [{ title: 'Chat', url: u('chat', k1) }, { title: 'Act', url: u('activity', k1) }]);
    assert.equal(r.conflicts, 0);
    // a single dock
    r = pickImportedDockKey([{ id: 'controls', title: 'C', url: u('controls', k1) }], SITE_CHECK);
    assert.equal(r.urls.chat, u('chat', k1));
    assert.equal(r.taken.length, 1);
    // conflicting keys: the first usable one is kept; the other key's entry is not taken
    r = pickImportedDockKey([{ id: 'chat', title: 'A', url: 'https://evil.test/stream/bot/dock/chat?key=' + k2 }, { id: 'chat', title: 'B', url: u('chat', k1) }, { id: 'activity', title: 'C', url: u('activity', k2) }], SITE_CHECK);
    assert.equal(r.key, k1, 'another site never decides');
    assert.deepEqual(r.taken, [{ title: 'B', url: u('chat', k1) }]);
    assert.equal(r.conflicts, 1);
    // nothing usable
    assert.equal(pickImportedDockKey([{ url: u('chat', 'nokey') }, { url: 'https://certifriedmultitool.com/x?key=' + k1 }, null, { url: 5 }], SITE_CHECK), null);
    assert.equal(pickImportedDockKey(undefined, SITE_CHECK), null);
    assert.equal(dockKeyOf(u('chat', k1)), k1);
    assert.equal(dockKeyOf('not a url'), null);
});

test('importAppDocks: importDone names exactly the taken entries, only when Studio uses that key', async () => {
    const make = (imported, adopt) => {
        const requests = [];
        const link = { request: async (m, p) => { requests.push([m, p]); if (m === 'docks.imported') { if (imported instanceof Error) throw imported; return imported; } return {}; } };
        return { link, requests, registry: fakeRegistry({ 'docks:adopt': adopt }) };
    };
    const docks = Object.entries(urlsFor()).map(([id, url]) => ({ id, title: TITLES[id], url }));
    const taken = [{ title: 'CertiFried Chat', url: urlsFor().chat }];
    let t = make({ docks }, { ok: true, adopted: true, taken });
    assert.equal(await importAppDocks(t), 'adopted');
    assert.deepEqual(t.registry.calls, [['docks:adopt', { docks }]]);
    assert.deepEqual(t.requests, [['docks.imported', {}], ['docks.importDone', { docks: taken }]]);

    for (const [answer, how] of [[{ ok: true, adopted: false, taken: [] }, 'not-taken'], [{ ok: false, error: 'the dock addresses could not be saved' }, 'failed']]) {
        t = make({ docks }, answer);
        assert.equal(await importAppDocks(t), how);
        assert.deepEqual(t.requests.map(([m]) => m), ['docks.imported'], `${how}: nothing is taken out of user.ini`);
    }
    t = make({ docks: [] }, null);
    assert.equal(await importAppDocks(t), 'none');
    assert.deepEqual(t.registry.calls, []);
    t = make(Object.assign(new Error('unknown method docks.imported'), { code: 'unknown_method' }), null);
    assert.equal(await importAppDocks(t), 'unsupported');
    t = make({ docks: [{ id: 5 }, null, { id: 'chat', url: urlsFor().chat }] }, { ok: true, adopted: false, taken: [] });
    await importAppDocks(t);
    assert.deepEqual(t.registry.calls[0][1], { docks: [{ id: 'chat', title: '', url: urlsFor().chat }] });
});

test('noticeText: at most 200 Unicode code points (the bridge\'s cap), no control characters, never a split character', () => {
    const long = 'Ünïcödé 🎉 '.repeat(40);
    const n = noticeText(long);
    assert.equal(Array.from(n).length, 200);
    assert.ok(!/[\uD800-\uDBFF]$/.test(n), 'no half of a surrogate pair at the end');
    assert.equal(noticeText('a\nb\tc'), 'a b c');
});

test('createDockSync: a docks.set not delivered (refused, timed out, link dropped) is sent again; unknown_method is not', async () => {
    const registry = fakeRegistry({ 'docks:current': { ok: true, urls: urlsFor() } });
    let code = 'bad_params';
    const sent = [];
    const sync = createDockSync({ registry, send: async (p) => { sent.push(p); throw Object.assign(new Error('refused'), { code }); } });
    await sync.start();
    await sync.onState({});
    assert.equal(sent.length, 2, 'bad_params: sent again');
    code = 'timeout';
    await sync.onState({});
    assert.equal(sent.length, 3, 'timed out: sent again');
    code = 'closed';
    await sync.onState({});
    assert.equal(sent.length, 4, 'the link dropped: sent again');
    let ok = false;
    const sync2 = createDockSync({ registry, send: async (p) => { sent.push(p); if (!ok) throw new Error('no code at all'); } });
    await sync2.start();
    ok = true;
    await sync2.onState({});
    await sync2.onState({});
    assert.equal(sent.length, 6, 'a failure without a code: once more, then delivered and not again');
    code = 'unknown_method';
    const before = sent.length;
    await sync.onState({});
    await sync.onState({});
    assert.equal(sent.length, before + 1, 'an app without docks.set is asked once');
});

test('main.js docks:current never makes a key; docks:adopt keeps one only when Studio has none, app only; neither is a page call', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
    const block = (name) => { const at = main.indexOf(`handle('${name}'`); return main.slice(at, main.indexOf("handle('", at + 10)); };
    const current = block('docks:current');
    assert.doesNotMatch(current, /prepareDocks|docks\.key|engine\.request/);
    assert.match(current, /savedDockUrls\(config, dockUrlCheck\(\)\)/);
    const adopt = block('docks:adopt');
    assert.match(adopt, /if \(!isApp\(\)\) throw/);
    assert.match(adopt, /pickImportedDockKey\(docks, dockUrlCheck\(\)\)/);
    assert.match(adopt, /const same = dockKeyOf\(have\.chat\) === pick\.key;\s*return \{ adopted: same, taken: same \? pick\.taken : \[\] \};/);
    assert.match(adopt, /saveDockUrls\(config, pick\.urls\) === 'memory'\) throw/);
    const shim = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'studio-shim.js'), 'utf8');
    const preload = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload', 'preload.js'), 'utf8');
    for (const src of [shim, preload]) {
        assert.doesNotMatch(src, /'docks:current'|'docks:adopt'/, 'the page cannot reach them');
    }
});

test('engine-main wires the docks after engine.ready: import first, then docks.set through the host link, reconnect event', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'engine', 'engine-main.js'), 'utf8');
    const after = src.slice(src.indexOf('    announceReady(link, server.port);'));
    assert.match(after, /createDockSync\(\{ registry: shim\.registry, send: \(payload\) => link\.request\('docks\.set', payload\) \}\)/);
    assert.match(after, /link\.onEvent\('docks\.reconnect', \(\) => \{ dockSync\.reconnect\(\); \}\);/);
    assert.ok(after.indexOf('importAppDocks(') < after.indexOf('dockSync.start()'), 'the imported key first');
    assert.match(after, /if \(channel === 'state'\) dockSync\.onState\(\);/);
});

test('engine-main loads nothing from src/main at the top (host.js reads CF_STUDIO_HOST once, before engineEnv sets it)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'engine', 'engine-main.js'), 'utf8');
    const top = src.split('\n').filter((l) => /^const .*require\(/.test(l));
    assert.ok(top.length > 0);
    for (const line of top) assert.doesNotMatch(line, /\.\.\/main\//, line);
});
