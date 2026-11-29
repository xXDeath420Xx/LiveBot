import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createModerationRouter } from '../dashboard/routes/studio-web-moderation.js';
import { attachModeration } from '../core/stream-bot/moderation/index.js';
import { memModStore, fakeBox, OWNER } from './fixtures/wave-b-fakes.js';

/*
 * Studio Web Wave B routes (dashboard/routes/studio-web-moderation.js) against a fake stream bot with the real moderation module
 * attached: no database, no chat, no Twitch. Nothing is sent, removed, timed out or banned anywhere real.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

function fakeDb() {
    const channels = [{ id: 31, platform: 'twitch', channel_id: '900000001', channel_name: 'maplehollow_tv', command_prefix: '!',
        features_enabled: JSON.stringify({ commands: false, automod: { links: true, words: 'scam*' }, phrase_lists: { q: ['where'] } }) }];
    return {
        execute: async (sql, p = []) => {
            if (/FROM tokes_channels WHERE platform = \? AND channel_id = \?/.test(sql)) return [channels.filter((c) => c.platform === p[0] && c.channel_id === String(p[1]))];
            if (/FROM tokes_auto_responders WHERE channel_id = \?/.test(sql)) return [[{ id: 1, trigger_text: 'where', match_type: 'groups', response: 'hi', cooldown: 5, rule_json: JSON.stringify({ any: ['@q'] }) }]];
            throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
        },
    };
}
async function app({ user = { id: OWNER, username: 'juniper' }, theme = 'dark', grantScopes } = {}) {
    const f = fakeBox(grantScopes ? { grantScopes } : {});
    const ms = memModStore();
    f.box.moderation = await attachModeration(f.box, { modStore: ms });
    const a = express();
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; res.locals.uiTheme = theme; next(); });
    a.use('/', createModerationRouter({ getSb: async () => f.box, db: fakeDb() }));
    return { a, f, ms };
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

test('every API route needs a session; the four pages send a signed-out visitor to sign in', async () => {
    const { a } = await app({ user: null });
    for (const [m, u] of [['GET', '/stream/bot/api/moderation'], ['PUT', '/stream/bot/api/moderation/settings'], ['POST', '/stream/bot/api/moderation/lockdown'],
        ['POST', '/stream/bot/api/moderation/sweep/preview'], ['POST', '/stream/bot/api/moderation/sweep'], ['POST', '/stream/bot/api/moderation/sweep/1/undo'],
        ['GET', '/stream/bot/api/moderation/automod'], ['POST', '/stream/bot/api/moderation/automod/abc'], ['GET', '/stream/bot/api/moderation/unban-requests'],
        ['POST', '/stream/bot/api/moderation/unban-requests/abc'], ['POST', '/stream/bot/api/moderation/ping'], ['GET', '/stream/bot/api/moderation/alerts'],
        ['GET', '/stream/bot/api/moderation/shared'], ['PUT', '/stream/bot/api/moderation/shared/twitch'], ['POST', '/stream/bot/api/moderation/shared/add'],
        ['DELETE', '/stream/bot/api/moderation/shared/twitch/1'], ['POST', '/stream/bot/api/moderation/shared/matches/1'], ['GET', '/stream/bot/api/moderation/history'],
        ['GET', '/stream/bot/api/moderation/history/1/around'], ['DELETE', '/stream/bot/api/moderation/history'], ['GET', '/stream/bot/api/moderation/log'],
        ['POST', '/stream/bot/api/moderation/test']]) {
        assert.equal((await req(a, m, u, ['GET', 'DELETE'].includes(m) ? undefined : {})).status, 401, `${m} ${u}`);
    }
    for (const p of ['moderation', 'mod-settings', 'chat-history', 'tester']) {
        const r = await req(a, 'GET', `/studio/web/${p}`);
        assert.equal(r.status, 302);
        assert.equal(r.headers.location, `/auth/discord?returnTo=${encodeURIComponent(`/studio/web/${p}`)}`);
    }
});

test('the pages render in Dark, Light and Sand with no inline script, and the hub menu links them', async () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const { a } = await app({ theme });
        for (const p of ['moderation', 'mod-settings', 'chat-history', 'tester']) {
            const r = await req(a, 'GET', `/studio/web/${p}`);
            assert.equal(r.status, 200, `${p} ${theme}: ${r.text.slice(0, 200)}`);
            assert.ok(r.text.includes(`data-theme="${theme}"`));
            // The site's shared head and footer carry their own small scripts; these pages add none.
            assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(read(`dashboard/views/studio-web-${p}.ejs`)), `${p}: no inline script in the view`);
            assert.ok(r.text.includes(`src="/js/studio-web/${p === 'moderation' ? 'moderation' : p}.js"`));
        }
    }
    const nav = read('dashboard/views/partials/studio-web-shell-open.ejs');
    for (const href of ['/studio/web/moderation', '/studio/web/mod-settings', '/studio/web/chat-history', '/studio/web/tester']) assert.ok(nav.includes(`'${href}'`), href);
    assert.ok(read('dashboard/views/studio-web-live.ejs').includes('/js/studio-web/mod-alerts.js'));
    for (const f of ['moderation', 'mod-settings', 'chat-history', 'tester', 'mod-alerts']) assert.ok(!/innerHTML/.test(read(`dashboard/public/js/studio-web/${f}.js`)), `${f}.js writes text only`);
});

test('overview and settings: defaults, a save checks values and says which Twitch permissions are missing', async () => {
    const { a } = await app({ grantScopes: ['moderator:manage:banned_users', 'moderator:manage:chat_messages'] });
    const g = await req(a, 'GET', '/stream/bot/api/moderation');
    assert.equal(g.status, 200, g.text);
    assert.equal(g.body.settings.lockdown.auto, false);
    assert.equal(g.body.abilities.timeouts.ok, true);
    assert.equal(g.body.abilities.shield.ok, false);
    assert.match(g.body.abilities.unbanManage.message, /Reconnect Twitch on Connections/);
    const bad = await req(a, 'PUT', '/stream/bot/api/moderation/settings', { trusted: [{ platform: 'mars', login: 'x' }] });
    assert.equal(bad.status, 400);
    const s = await req(a, 'PUT', '/stream/bot/api/moderation/settings', { lockdown: { auto: true, do: { shield: true } }, automod: { autoDeny: true } });
    assert.equal(s.status, 200, s.text);
    assert.equal(s.body.settings.lockdown.auto, true);
    assert.ok(s.body.warnings.length >= 2, 'shield and the AutoMod queue need permissions');
});

test('lockdown from the page: on, then off; the answer lists what was done', async () => {
    const { a } = await app();
    const on = await req(a, 'POST', '/stream/bot/api/moderation/lockdown', { on: true });
    assert.equal(on.status, 200, on.text);
    assert.equal(on.body.state.on, true);
    assert.ok(on.body.applied.includes('followers-only'));
    const off = await req(a, 'POST', '/stream/bot/api/moderation/lockdown', { on: false });
    assert.match(off.body.message, /Lockdown over/);
});

test('sweep: a missing scope is refused with the reason (409); with it, preview then sweep then undo', async () => {
    const no = await app({ grantScopes: ['moderator:manage:chat_messages'] });
    const r409 = await req(no.a, 'POST', '/stream/bot/api/moderation/sweep', { pattern: 'free stuff', action: 'timeout' });
    assert.equal(r409.status, 409);
    assert.match(r409.body.message, /time out viewers/);
    const { a, f } = await app();
    f.box.moderation.recent.add(7, { platform: 'twitch', channelId: '900000001', messageId: 'x1', user: { id: '11', login: 'b1', roles: [] }, text: 'free stuff here' });
    const pv = await req(a, 'POST', '/stream/bot/api/moderation/sweep/preview', { pattern: 'free stuff' });
    assert.equal(pv.body.lines, 1);
    assert.equal(f.calls.filter((c) => c[0] === 'twitch.ban').length, 0, 'the preview acted on nothing');
    const run = await req(a, 'POST', '/stream/bot/api/moderation/sweep', { pattern: 'free stuff', action: 'timeout', seconds: 30 });
    assert.equal(run.status, 200, run.text);
    assert.match(run.body.message, /1 timed out/);
    const undo = await req(a, 'POST', `/stream/bot/api/moderation/sweep/${run.body.sweep.id}/undo`);
    assert.equal(undo.status, 200, undo.text);
    assert.match(undo.body.message, /1 timeout lifted/);
    const bad = await req(a, 'POST', '/stream/bot/api/moderation/sweep/preview', { pattern: '(a+)+', regex: true });
    assert.equal(bad.status, 400);
});

test('AutoMod queue and unban requests answer with the reconnect reason when the grant lacks the scope', async () => {
    const { a } = await app({ grantScopes: ['moderator:manage:banned_users'] });
    const q = await req(a, 'GET', '/stream/bot/api/moderation/automod');
    assert.equal(q.body.ability.ok, false);
    const d = await req(a, 'POST', '/stream/bot/api/moderation/automod/abc', { allow: true });
    assert.equal(d.status, 409);
    const u = await req(a, 'GET', '/stream/bot/api/moderation/unban-requests');
    assert.equal(u.status, 200);
    assert.equal(u.body.ability.ok, false);
    assert.deepEqual(u.body.requests, []);
    const r = await req(a, 'POST', '/stream/bot/api/moderation/unban-requests/abc', { approve: true });
    assert.equal(r.status, 409);
    assert.match(r.body.message, /approve and deny unban requests/);
});

test('shared ban list: opt-in per platform, auto needs the consent tick, a manual add needs sharing on', async () => {
    const { a } = await app();
    const g = await req(a, 'GET', '/stream/bot/api/moderation/shared');
    assert.equal(g.body.platforms.length, 2);
    assert.equal(g.body.platforms[0].member.apply, 'off');
    const add0 = await req(a, 'POST', '/stream/bot/api/moderation/shared/add', { platform: 'twitch', login: 'troll' });
    assert.equal(add0.status, 409);
    assert.equal((await req(a, 'PUT', '/stream/bot/api/moderation/shared/twitch', { share: true, apply: 'auto' })).status, 400);
    const ok = await req(a, 'PUT', '/stream/bot/api/moderation/shared/twitch', { share: true, apply: 'auto', autoConsent: true });
    assert.equal(ok.status, 200, ok.text);
    assert.ok(ok.body.member.autoConsentAt);
    const add = await req(a, 'POST', '/stream/bot/api/moderation/shared/add', { platform: 'twitch', login: 'troll', reason: 'bot raid' });
    assert.equal(add.status, 200, add.text);
    assert.equal(add.body.mine.length, 1);
    assert.equal((await req(a, 'PUT', '/stream/bot/api/moderation/shared/youtube', { share: true })).status, 404);
});

test('ping, alerts, history and the log', async () => {
    const { a, f } = await app();
    const p = await req(a, 'POST', '/stream/bot/api/moderation/ping', { text: 'check the shield' });
    assert.equal(p.status, 200, p.text);
    const al = await req(a, 'GET', '/stream/bot/api/moderation/alerts?since=2000-01-01T00:00:00Z');
    assert.equal(al.body.pings[0].text, 'check the shield');
    assert.equal((await req(a, 'POST', '/stream/bot/api/moderation/ping', { text: 'again' })).status, 429, 'cooldown');
    const h = await req(a, 'GET', '/stream/bot/api/moderation/history?q=x');
    assert.equal(h.body.on, false);
    const l = await req(a, 'GET', '/stream/bot/api/moderation/log');
    assert.equal(l.body.rows[0].kind, 'ping');
    assert.ok(f.raised.some((e) => e.type === 'mod.ping'));
});

test('the tester: filters, the gate, commands, keywords (phrase groups) and automations, nothing sent', async () => {
    const { a, f } = await app();
    await f.box.moderation.saveSettings(f.profile, { gate: { on: true, minAccountDays: 10 }, bans: [{ platform: 'twitch', login: 'loud', features: ['tts'] }] });
    const scam = await req(a, 'POST', '/stream/bot/api/moderation/test', { text: 'total scammer', platform: 'twitch', role: 'viewer' });
    assert.equal(scam.body.steps[0].outcome, 'removed');
    const kw = await req(a, 'POST', '/stream/bot/api/moderation/test', { text: 'where is the link', platform: 'twitch', role: 'viewer' });
    const k = kw.body.steps.find((s) => s.area === 'Keywords');
    assert.equal(k.outcome, 'answers');
    assert.match(k.detail, /@q \(where\)/);
    const g = await req(a, 'POST', '/stream/bot/api/moderation/test', { text: '!tts hello', platform: 'twitch', role: 'viewer', user: 'loud', accountDays: 2 });
    const gate = g.body.steps.find((s) => s.area === 'Participation gate');
    assert.equal(gate.outcome, 'held back');
    const auto = g.body.steps.find((s) => s.area === 'Automations');
    assert.equal(auto.outcome, 'held back');
    assert.match(auto.detail, /banned from that feature/);
    assert.equal(g.body.steps.find((s) => s.area === 'Commands').outcome, 'off');
    const mod = await req(a, 'POST', '/stream/bot/api/moderation/test', { text: '!lockdown', platform: 'twitch', role: 'mod' });
    assert.equal(mod.body.steps.find((s) => s.area === 'Moderation command').outcome, 'runs');
    assert.equal(f.calls.filter((c) => c[0] === 'chat' || c[0] === 'twitch.ban' || c[0] === 'twitch.delete').length, 0, 'nothing sent or done');
});
