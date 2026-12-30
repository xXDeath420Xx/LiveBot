import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createEffectsRouter } from '../dashboard/routes/studio-web-effects.js';
import { attachEffects } from '../core/stream-bot/effects/index.js';
import { createFeed } from '../core/stream-bot/feed.js';

/*
 * Studio Web Wave C routes (dashboard/routes/studio-web-effects.js) against a fake stream bot with the real effects module attached:
 * no database, no chat, no Twitch, Kick or YouTube. Nothing is created, deleted, redeemed or refunded anywhere real.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const OWNER = '100000000000000999';
const PAGE_KEY = 'AbCdEfGhIjKlMnOp';

async function fakeBox({ scopes = ['channel:manage:redemptions'] } = {}) {
    const calls = [];
    const profile = { id: 7, enabled: true, ownerDiscordId: OWNER, displayName: 'Maple Hollow', settings: { publicPage: { public: true, key: PAGE_KEY } } };
    const chans = [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv', display_name: 'MapleHollow_TV' }, { platform: 'youtube', platform_user_id: 'UCx', login: 'Maple' }];
    const automations = [{ id: 41, name: 'Confetti', enabled: true, trigger_type: 'manual', actions: [{ type: 'overlay.confetti' }] }];
    let handlers = {};
    const box = {
        store: {
            prefix: 'stream_bot_', ensureProfile: async () => profile, getProfile: async (id) => (Number(id) === 7 ? profile : null), listChannels: async () => chans,
            profilesForChannel: async (pl, id) => (chans.some((c) => c.platform === pl && c.platform_user_id === String(id)) ? [{ profileId: 7 }] : []),
            getTwitchGrant: async () => ({ twitch_user_id: '900000001', twitch_login: 'maplehollow_tv', status: 'active', scopes }),
            setSettingsKey: async (pid, k, v) => { profile.settings[k] = v == null ? null : JSON.parse(JSON.stringify(v)); },
            getAutomation: async (pid, id) => automations.find((a) => a.id === Number(id)) || null, listAutomations: async () => automations,
        },
        feed: createFeed(), logger: null, pool: { query: async () => [[]] },
        hub: { use: (h) => { handlers = { ...handlers, ...h }; }, handler: (n) => handlers[n] || null, hasDevice: () => false, onAck: () => () => {} },
        io: { channelsFor: async () => chans, sendChat: async (m) => { calls.push(['chat', m.platform, m.text]); return { ok: true }; }, streamInfo: async () => ({ live: true }) },
        ingest: { internal: async () => 1, allowInternal: () => {} },
        engine: { runAutomation: async () => { calls.push(['run']); return { runId: 1, status: 'ok', steps: [] }; } },
        viewers: null,
        control: {
            twitch: {
                allRewards: async () => [{ id: 'r1', title: 'Hydrate', cost: 100, enabled: true, manageable: true }, { id: 'r2', title: 'Old', cost: 5, enabled: true, manageable: false }],
                createReward: async (pid, body) => { calls.push(['create', body.title, body.cost]); return { id: 'new-1', title: body.title, cost: body.cost, manageable: true }; },
                deleteReward: async (pid, id) => { calls.push(['delete', id]); },
                updateReward: async (pid, id, body) => { calls.push(['update', id, body.is_enabled]); },
            },
            kick: null,
        },
        youtube: null,
    };
    box.effects = await attachEffects(box, { estore: { available: async () => false } });
    return { box, calls, profile };
}
const fakeDb = (profile) => ({ query: async (sql, p) => (/publicPage\.key/.test(sql) && p[0] === PAGE_KEY ? [[{ id: 7, display_name: 'Maple Hollow', settings: JSON.stringify(profile.settings) }]] : [[]]) });

async function app({ user = { id: OWNER, username: 'juniper' }, theme = 'dark', scopes } = {}) {
    const f = await fakeBox(scopes ? { scopes } : {});
    const a = express();
    a.use(express.json());
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; res.locals.uiTheme = theme; next(); });
    a.use('/', createEffectsRouter({ getSb: async () => f.box, db: fakeDb(f.profile) }));
    return { a, f };
}
function req(a, method, url, body) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const data = body === undefined ? null : JSON.stringify(body);
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
                let s = '';
                res.on('data', (c) => { s += c; });
                res.on('end', () => { srv.close(); let j = null; try { j = JSON.parse(s); } catch { /* HTML */ } resolve({ status: res.statusCode, body: j, text: s, headers: res.headers }); });
            });
            r.on('error', (e) => { srv.close(); reject(e); });
            if (data) r.write(data);
            r.end();
        });
    });
}
const PAGES = ['effects', 'rewards', 'votes', 'game-bridge'];

test('every API route needs a session; the pages send a signed-out visitor to sign in', async () => {
    const { a } = await app({ user: null });
    for (const [m, u] of [['GET', '/stream/bot/api/effects'], ['PUT', '/stream/bot/api/effects/board'], ['PUT', '/stream/bot/api/effects/list'], ['POST', '/stream/bot/api/effects/control'],
        ['POST', '/stream/bot/api/effects/test/abcdefabcdef'], ['GET', '/stream/bot/api/effects/log'], ['POST', '/stream/bot/api/effects/requests/1/refund'], ['POST', '/stream/bot/api/effects/requests/1/replay'],
        ['POST', '/stream/bot/api/effects/abcdefabcdef/reward/twitch'], ['GET', '/stream/bot/api/rewards'], ['POST', '/stream/bot/api/rewards/twitch'], ['PATCH', '/stream/bot/api/rewards/twitch/r1'],
        ['DELETE', '/stream/bot/api/rewards/twitch/r1'], ['POST', '/stream/bot/api/rewards/twitch/r2/copy'], ['PUT', '/stream/bot/api/rewards-rules'], ['POST', '/stream/bot/api/rewards-groups/boss'], ['GET', '/stream/bot/api/votes'],
        ['POST', '/stream/bot/api/votes/game'], ['POST', '/stream/bot/api/votes/game/end'], ['POST', '/stream/bot/api/votes/youtube'], ['POST', '/stream/bot/api/votes/youtube/end'], ['GET', '/stream/bot/api/game-bridge']]) {
        assert.equal((await req(a, m, u, ['GET', 'DELETE'].includes(m) ? undefined : {})).status, 401, `${m} ${u}`);
    }
    for (const p of PAGES) {
        const r = await req(a, 'GET', `/studio/web/${p}`);
        assert.equal(r.status, 302);
        assert.equal(r.headers.location, `/auth/discord?returnTo=${encodeURIComponent(`/studio/web/${p}`)}`);
    }
});

test('the pages render in Dark, Light and Sand with no inline script, the menu links them, and page scripts write text only', async () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const { a } = await app({ theme });
        for (const p of PAGES) {
            const r = await req(a, 'GET', `/studio/web/${p}`);
            assert.equal(r.status, 200, `${p} ${theme}: ${r.text.slice(0, 300)}`);
            assert.ok(r.text.includes(`data-theme="${theme}"`));
            assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(read(`dashboard/views/studio-web-${p}.ejs`)), `${p}: no inline script in the view`);
            assert.ok(r.text.includes(`src="/js/studio-web/${p}.js"`));
        }
    }
    const nav = read('dashboard/views/partials/studio-web-shell-open.ejs');
    for (const p of PAGES) assert.ok(nav.includes(`'/studio/web/${p}'`), p);
    for (const p of PAGES) assert.ok(!/innerHTML/.test(read(`dashboard/public/js/studio-web/${p}.js`)), `${p}.js writes text only`);
    const css = read('dashboard/public/css/studio-web-effects.css');
    assert.ok(!/#[0-9a-f]{3,6}\b/i.test(css.replace(/\/\*[\s\S]*?\*\//g, '')), 'theme tokens only, no fixed colours');
});

test('effects: save the list (only your own automations), the board settings, open and pause; a test is free', async () => {
    const { a, f } = await app();
    let r = await req(a, 'PUT', '/stream/bot/api/effects/list', { effects: [{ name: 'Confetti', key: 'confetti', automationId: 999, price: 50 }] });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /not one of yours/);
    r = await req(a, 'PUT', '/stream/bot/api/effects/list', { effects: [{ name: 'Confetti', key: 'confetti', automationId: 41, price: 50 }] });
    assert.equal(r.status, 200, r.text);
    const id = r.body.effects[0].id;
    r = await req(a, 'PUT', '/stream/bot/api/effects/board', { command: 'no spaces here' });
    assert.equal(r.status, 400);
    r = await req(a, 'POST', '/stream/bot/api/effects/control', { what: 'open' });
    assert.equal(r.status, 200);
    r = await req(a, 'GET', '/stream/bot/api/effects');
    assert.equal(r.body.board.on, true);
    assert.equal(r.body.effects.length, 1);
    assert.equal(r.body.publicUrl, `https://certifriedmultitool.com/stream/bot/page/${PAGE_KEY}/effects`);
    assert.match(r.body.youtubeNote, /YouTube/);
    r = await req(a, 'POST', `/stream/bot/api/effects/test/${id}`, {});
    assert.equal(r.status, 200, r.text);
    await new Promise((x) => setTimeout(x, 30));
    assert.deepEqual(f.calls.filter((c) => c[0] === 'run'), [['run']]);
    r = await req(a, 'POST', '/stream/bot/api/effects/control', { what: 'pause' });
    assert.equal(f.profile.settings.effects.board.paused, true);
    r = await req(a, 'POST', '/stream/bot/api/effects/control', { what: 'explode' });
    assert.equal(r.status, 400);
});

test('rewards: listed with which are locked; create and delete; a grant without the permission says "Reconnect Twitch to enable channel point rewards"', async () => {
    const { a, f } = await app();
    let r = await req(a, 'GET', '/stream/bot/api/rewards');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.twitch.rewards.map((x) => x.manageable), [true, false]);
    assert.equal(r.body.abilities.twitch.ok, true);
    assert.equal(r.body.kick, null);
    r = await req(a, 'POST', '/stream/bot/api/rewards/twitch', { title: 'x'.repeat(46), cost: 10 });
    assert.equal(r.status, 400);
    r = await req(a, 'POST', '/stream/bot/api/rewards/twitch', { title: 'Hydrate', cost: 10 });
    assert.equal(r.status, 200, r.text);
    r = await req(a, 'DELETE', '/stream/bot/api/rewards/twitch/new-1');
    assert.equal(r.status, 200);
    assert.deepEqual(f.calls.filter((c) => ['create', 'delete'].includes(c[0])), [['create', 'Hydrate', 10], ['delete', 'new-1']]);
    // Another app's reward: made again by CertiFried, one of its own is refused.
    r = await req(a, 'POST', '/stream/bot/api/rewards/twitch/r2/copy');
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([r.body.reward.title, r.body.automations], ['Old (copy)', 0]);
    assert.equal((await req(a, 'POST', '/stream/bot/api/rewards/twitch/r1/copy')).status, 409);
    r = await req(a, 'POST', '/stream/bot/api/rewards/kick', { title: 'Hydrate', cost: 10 });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /Link a Kick channel/);

    const no = await app({ scopes: ['chat:read'] });
    r = await req(no.a, 'POST', '/stream/bot/api/rewards/twitch', { title: 'Hydrate', cost: 10 });
    assert.equal(r.status, 409);
    assert.equal(r.body.message, 'Reconnect Twitch to enable channel point rewards.');
    assert.equal((await req(no.a, 'POST', '/stream/bot/api/rewards/twitch/r2/copy')).status, 409);
    assert.equal(r.body.reconnectHref, '/stream/bot/connections');
    r = await req(no.a, 'GET', '/stream/bot/api/rewards');
    assert.equal(r.body.abilities.twitch.message, 'Reconnect Twitch to enable channel point rewards.');
    assert.equal(no.f.calls.filter((c) => c[0] === 'create').length, 0);
});

test('a reward made for an effect is linked to it; rules save and refuse a group rule without a name', async () => {
    const { a, f } = await app();
    const r0 = await req(a, 'PUT', '/stream/bot/api/effects/list', { effects: [{ name: 'Confetti', key: 'confetti', automationId: 41, price: 50 }] });
    const id = r0.body.effects[0].id;
    const r = await req(a, 'POST', `/stream/bot/api/effects/${id}/reward/twitch`, { cost: 250 });
    assert.equal(r.status, 200, r.text);
    assert.equal(f.profile.settings.effects.list[0].twitchRewardId, 'new-1');
    assert.deepEqual(f.calls.find((c) => c[0] === 'create'), ['create', 'Confetti', 250]);
    let s = await req(a, 'PUT', '/stream/bot/api/rewards-rules', { rules: [{ platform: 'twitch', rewardId: 'r1', mode: 'group', group: '' }] });
    assert.equal(s.status, 400);
    s = await req(a, 'PUT', '/stream/bot/api/rewards-rules', { rules: [{ platform: 'twitch', rewardId: 'r1', title: 'Hydrate', mode: 'group', group: 'boss' }] });
    assert.equal(s.status, 200);
    s = await req(a, 'POST', '/stream/bot/api/rewards-groups/boss', { on: true });
    assert.equal(s.status, 200, s.text);
    assert.deepEqual(f.calls.filter((c) => c[0] === 'update'), [['update', 'r1', true]]);
});

test('votes: the game vote starts and ends; YouTube polls say when YouTube is not set up', async () => {
    const { a, f } = await app();
    let r = await req(a, 'POST', '/stream/bot/api/votes/game', { games: ['Only one'] });
    assert.equal(r.status, 409);
    r = await req(a, 'POST', '/stream/bot/api/votes/game', { games: ['Celeste', 'Terraria'], minutes: 30 });
    assert.equal(r.status, 200, r.text);
    r = await req(a, 'GET', '/stream/bot/api/votes');
    assert.equal(r.body.game.open, true);
    assert.equal(r.body.youtube.off, true);
    r = await req(a, 'POST', '/stream/bot/api/votes/game/end', { status: 'completed' });
    assert.equal(r.status, 200);
    r = await req(a, 'POST', '/stream/bot/api/votes/youtube', { question: 'Q', choices: ['A', 'B'] });
    assert.equal(r.status, 409);
    assert.ok(f.calls.some((c) => c[0] === 'chat' && /gamevote/.test(c[2])), 'the vote was announced (fake chat)');
});

test('the public board: no sign-in, read-only, shows prices and the YouTube note; switched off means 404', async () => {
    const { a, f } = await app({ user: null });
    let r = await req(a, 'GET', `/stream/bot/page/${PAGE_KEY}/effects`);
    assert.equal(r.status, 404, 'nothing set up yet');
    await f.box.effects.saveEffects(f.profile, [{ name: 'Confetti', key: 'confetti', automationId: 41, price: 50, description: 'Rains confetti' }]);
    await f.box.effects.saveBoard(f.profile, { on: true });
    r = await req(a, 'GET', `/stream/bot/page/${PAGE_KEY}/effects`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.match(r.text, /Confetti/);
    assert.match(r.text, /50 points/);
    assert.match(r.text, /!fx confetti/);
    assert.match(r.text, /YouTube viewers do not earn or spend/);
    assert.equal(r.headers['x-robots-tag'], 'noindex, nofollow');
    assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(read('dashboard/views/stream-bot-public-effects.ejs')));
    await f.box.effects.saveBoard(f.profile, { publicBoard: false });
    r = await req(a, 'GET', `/stream/bot/page/${PAGE_KEY}/effects`);
    assert.equal(r.status, 404);
    r = await req(a, 'GET', '/stream/bot/page/notarealkey0000/effects');
    assert.equal(r.status, 404);
});
