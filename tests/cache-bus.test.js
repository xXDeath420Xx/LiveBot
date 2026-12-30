// core/cache-bus.js: an invalidate*() in one process drops the cached copy in every other process (reliability phase 2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createCacheBus, CHANNEL } from '../core/cache-bus.js';

/** One in-memory Redis: every subscriber connection gets every publish (like real pub/sub). */
function fakeRedisHub() {
    const subs = new Set();
    return {
        published: [],
        conn() {
            const c = new EventEmitter();
            c.publish = async (ch, msg) => { this.published.push([ch, msg]); for (const s of subs) if (s.channels.has(ch)) s.emit('message', ch, msg); return subs.size; };
            c.channels = new Set();
            c.subscribe = async (ch) => { c.channels.add(ch); subs.add(c); };
            c.quit = async () => { subs.delete(c); };
            return c;
        },
    };
}
const quiet = { info() {}, warn() {}, error() {} };
const tick = () => new Promise((r) => setImmediate(r));

test('an invalidation in process A runs the local invalidator in process B, not in A twice', async () => {
    const hub = fakeRedisHub();
    const a = createCacheBus({ origin: 'A', log: quiet });
    const b = createCacheBus({ origin: 'B', log: quiet });
    await a.attach({ pub: hub.conn(), sub: hub.conn() });
    await b.attach({ pub: hub.conn(), sub: hub.conn() });
    const cacheA = new Map([['g1', 1]]), cacheB = new Map([['g1', 1], ['g2', 2]]);
    let aCalls = 0;
    a.register('core/x.js#invalidate', (g) => { aCalls++; cacheA.delete(g); });
    b.register('core/x.js#invalidate', (g) => cacheB.delete(g));
    // what a wired module does: local first, then publish
    cacheA.delete('g1'); a.publish('core/x.js#invalidate', ['g1']);
    await tick(); await tick();
    assert.equal(cacheB.has('g1'), false, 'B dropped g1');
    assert.equal(cacheB.has('g2'), true, 'B kept the other guild');
    assert.equal(aCalls, 0, 'A ignores its own message');
    assert.equal(hub.published.length, 1);
    assert.equal(hub.published[0][0], CHANNEL);
    assert.equal(b.status().applied, 1);
});

test('after a restore every process drops all it cached for the server, and starts nothing', async () => {
    const hub = fakeRedisHub();
    const a = createCacheBus({ origin: 'A', log: quiet });
    const b = createCacheBus({ origin: 'B', log: quiet });
    await a.attach({ pub: hub.conn(), sub: hub.conn() });
    await b.attach({ pub: hub.conn(), sub: hub.conn() });
    const calls = [];
    a.register('core/x.js#invalidate', (g) => calls.push(`A x ${g}`));
    b.register('core/x.js#invalidate', (g) => calls.push(`B x ${g}`));
    b.register('core/y.js#_invalidateRules', () => { calls.push('B y'); throw new Error('one cache failing does not stop the rest'); });
    b.register('core/z.js#invalidateZ', async () => { calls.push('B z'); throw new Error('nor does a late one'); });
    b.register('core/bots.js#reload', () => calls.push('reload'));
    b.register('core/feeds.js#announceNow', () => calls.push('announce'));
    a.invalidateServer('g1');
    await tick(); await tick();
    assert.deepEqual(calls.sort(), ['A x g1', 'B x g1', 'B y', 'B z']);
    assert.equal(hub.published.length, 1);
    assert.equal(b.status().errors, 2);
});

test('the same invalidation asked for many times in one tick is published once', async () => {
    const hub = fakeRedisHub();
    const a = createCacheBus({ origin: 'A', log: quiet });
    await a.attach({ pub: hub.conn(), sub: null });
    for (let i = 0; i < 43; i++) a.publish('core/auto-response-manager.js#invalidateCache', ['g1']);
    a.publish('core/auto-response-manager.js#invalidateCache', ['g2']);
    await tick(); await tick();
    assert.equal(hub.published.length, 2);
});

test('unknown names, bad JSON and throwing invalidators never break the subscriber', () => {
    const b = createCacheBus({ origin: 'B', log: quiet });
    b.register('ok', () => {});
    b.register('boom', () => { throw new Error('x'); });
    assert.equal(b.receive('not json'), 'bad-json');
    assert.equal(b.receive(JSON.stringify({ o: 'A', n: 'nobody-registered', a: [] })), 'unknown');
    assert.equal(b.receive(JSON.stringify({ o: 'A', n: 'boom', a: [] })), 'applied');
    assert.equal(b.receive(JSON.stringify({ o: 'B', n: 'ok', a: [] })), 'own');
    assert.equal(b.status().errors, 2);
});

test('before attach (tests, scripts) publishing is a no-op and opens nothing', () => {
    const a = createCacheBus({ origin: 'A', log: quiet });
    assert.equal(a.publish('x', [1]), false);
});

test('a publish failure (Redis down) is counted, the local call already happened', async () => {
    const a = createCacheBus({ origin: 'A', log: quiet });
    await a.attach({ pub: { publish: async () => { throw new Error('ECONNREFUSED'); } }, sub: null });
    assert.equal(a.publish('x', ['g']), true);
    await tick(); await tick();
    assert.equal(a.status().dropped, 1);
    assert.match(a.status().lastError, /ECONNREFUSED/);
});

// Every module the dashboard invalidates is wired: the exported name publishes, the InProcess one is registered under
// "<file>#<name>", which is what the other processes look up. Static check so the test needs no DB or Redis.
const WIRED = {
    'core/link-filter.js': ['invalidate'], 'core/feature-config.js': ['invalidate', 'invalidateGuild'],
    'core/autoroles.js': ['invalidateAutoroleConfig'], 'core/automod.js': ['invalidateAutomodRules'],
    'core/commission-spam-filter.js': ['invalidate'], 'core/command-restrictions.js': ['invalidate'],
    'core/custom-command-handler.js': ['invalidateCommandCache'], 'core/prefix-command-manager.js': ['invalidateGuildCache'],
    'core/live-channel-routing.js': ['invalidateLiveRouting'], 'core/self-promo-handler.js': ['invalidateSelfPromoConfig'],
    'core/community-support-manager.js': ['invalidateConfig'], 'core/log-manager.js': ['invalidateLogActionColors', '_invalidateModlogV2Cache'],
    'core/twitch-kbd-defender.js': ['invalidateKbdMode'], 'utils/music_helpers.js': ['invalidateMusicConfigCache'],
    'events/globalBanReportWatcher.js': ['invalidateWatcherConfig'], 'events/presenceUpdate.js': ['invalidateAutoTrackConfig'],
    'services/certifried-bot/command-registry.js': ['invalidateChannelCache', 'invalidateGlobalCache'],
    'services/certifried-bot/defender/banlist.js': ['invalidateCache'],
};
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

for (const [rel, fns] of Object.entries(WIRED)) {
    test(`${rel} publishes and registers ${fns.join(', ')}`, () => {
        const src = fs.readFileSync(path.join(root, rel), 'utf8');
        assert.match(src, /import \{ registerInvalidator, publishInvalidate \} from '[./]+(core\/)?cache-bus\.js';/);
        for (const fn of fns) {
            const key = `${rel}#${fn}`;
            assert.ok(src.includes(`function ${fn}(...args) { const r = ${fn}InProcess(...args); publishInvalidate('${key}', args); return r; }`), `${fn} wrapper`);
            assert.ok(src.includes(`registerInvalidator('${key}', ${fn}InProcess);`), `${fn} registered`);
            assert.match(src, new RegExp(`function ${fn}InProcess\\(`), `${fn}InProcess declared`);
        }
    });
}

test('configCache, auto-response and anti-nuke managers publish and register their method invalidators', () => {
    const cc = fs.readFileSync(path.join(root, 'utils/configCache.js'), 'utf8');
    for (const m of ['invalidate', 'invalidateType', 'invalidateGuild']) {
        assert.ok(cc.includes(`publishInvalidate('utils/configCache.js#${m}'`), m);
        assert.ok(cc.includes(`registerInvalidator('utils/configCache.js#${m}'`), m);
    }
    const ar = fs.readFileSync(path.join(root, 'core/auto-response-manager.js'), 'utf8');
    assert.ok(ar.includes("registerInvalidator('core/auto-response-manager.js#invalidateCache'"));
    const an = fs.readFileSync(path.join(root, 'core/anti-nuke-manager.js'), 'utf8');
    assert.ok(an.includes("registerInvalidator('core/anti-nuke-manager.js#invalidateConfigCache'"));
});

test('a wired module still invalidates locally and synchronously (link-filter)', async () => {
    const mod = await import('../core/link-filter.js');
    assert.equal(typeof mod.invalidate, 'function');
    assert.doesNotThrow(() => mod.invalidate('123'));
});
