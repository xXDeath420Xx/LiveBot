import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { openPage } from './fixtures/page-script.js';
import { createStudioToolsRouter } from '../dashboard/routes/studio-web-tools.js';
import { makeHandleKickEvent } from '../services/certifried-bot/kick-events.js';

/*
 * Giveaways on Kick from Studio Web (SBOT-38): the page only knew Twitch channels, so a Kick giveaway had a title and a keyword and none of
 * the rules, although the draw is the same code. Kick's API does not say who follows, so that rule is the one it does not have.
 * No database, no chat, no network.
 */
const OWNER = '100000000000000999';
const ROWS = [{ platform: 'twitch', id: 31, channel_id: '900000001', channel_name: 'maple_tv' }, { platform: 'kick', id: 44, channel_id: '900000001', channel_name: 'maplekick' }];
function rig() {
    const calls = [];
    const profile = { id: 7, ownerDiscordId: OWNER };
    const sb = {
        store: { ensureProfile: async () => profile, getProfileByOwner: async (o) => (o === OWNER ? profile : null), listChannels: async () => ROWS.map((r) => ({ platform: r.platform, platform_user_id: r.channel_id, login: r.channel_name })), profilesForChannel: async () => [] },
        io: { sendChat: async (m) => { calls.push(['chat', m.platform, m.channelId, m.text]); return { ok: true }; } }, helix: {}, kick: {}, streamInfo: null,
    };
    const db = { execute: async (sql, p) => [ROWS.filter((r) => (/WHERE platform = '(\w+)'/.test(sql) ? r.platform === sql.match(/WHERE platform = '(\w+)'/)[1] && r.channel_id === p[0] : r.id === p[0]))] };
    const gw = {
        current: async (id) => { calls.push(['current', id]); return null; }, history: async () => [], detail: async (c, id) => ({ id, status: 'active', entries: 0, rules: {} }), get: async () => ({ title: 'Prize' }),
        open: async (c, v) => { calls.push(['open', c, v.rules]); return { ok: true, id: 1 }; }, close: async (c) => { calls.push(['close', c]); return { ok: true }; },
        draw: async (c) => { calls.push(['draw', c]); return { ok: true, winner: { name: 'Wren' }, entries: 3 }; },
    };
    const app = express();
    app.use((req, res, next) => { req.isAuthenticated = () => true; req.user = { id: OWNER, username: 'juniper' }; next(); });
    app.use('/', createStudioToolsRouter({ getSb: async () => sb, db, gw }));
    const ask = async (method, url, body) => {
        const srv = http.createServer(app);
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        try {
            const r = await fetch(`http://127.0.0.1:${srv.address().port}/stream/bot/api/giveaways${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
            return { status: r.status, body: await r.json() };
        } finally { srv.close(); }
    };
    return { ask, calls };
}

test('a Kick channel can be picked, and open, draw and close go to it even when a Twitch channel has the same number', async () => {
    const { ask, calls } = rig();
    const first = (await ask('GET', '')).body;
    assert.deepEqual(first.channels, [{ channelId: '900000001', name: 'maple_tv', platform: 'twitch' }, { channelId: 'kick-900000001', name: 'maplekick', platform: 'kick' }]);
    const kick = (await ask('GET', '?channel=kick-900000001')).body;
    assert.deepEqual([kick.channel, kick.platform, kick.followGate.ok], ['kick-900000001', 'kick', false]);
    assert.deepEqual(calls, [['current', 31], ['current', 44]]);
    calls.length = 0;
    const o = await ask('POST', '/kick-900000001/open', { title: 'Prize', keyword: 'join', rules: { subLuck: 3, skipWinnersDays: 7, claimSeconds: 60 } });
    assert.equal(o.status, 200, JSON.stringify(o.body));
    assert.deepEqual([calls[0][1], calls[0][2].subLuck, calls[0][2].skipWinnersDays, calls[0][2].claimSeconds], [44, 3, 7, 60]);
    await ask('POST', '/kick-900000001/1/draw', { announce: true });
    await ask('POST', '/kick-900000001/1/close');
    assert.deepEqual(calls.slice(1).map((c) => c.slice(0, 2)), [['draw', 44], ['chat', 'kick'], ['close', 44]]);
    assert.match(calls[2][3], /@Wren won the giveaway: Prize/);
    assert.equal((await ask('POST', '/kick-123/open', { title: 'x' })).status, 404, 'not your channel');
});

test('followers only is refused on Kick with the reason, never opened for everybody instead', async () => {
    const { ask, calls } = rig();
    const r = await ask('POST', '/kick-900000001/open', { title: 'Prize', keyword: 'join', rules: { followersOnly: true } });
    assert.equal(r.status, 409);
    assert.match(r.body.message, /Kick does not tell apps who follows/);
    assert.deepEqual(calls, []);
});

test('the page names the platform and hides the follow rules for Kick', async () => {
    const channels = [{ channelId: '1', name: 'maple_tv', platform: 'twitch' }, { channelId: 'kick-2', name: 'maplekick', platform: 'kick' }];
    const answer = (channel, platform, ok) => ({ ok: true, channels, channel, platform, current: null, history: [], followGate: { ok, message: 'no' } });
    const p = await openPage({ view: 'studio-web-giveaways', scripts: ['studio-web/common.js', 'studio-web/giveaways.js'], locals: { site: 'https://example.com' }, routes: {
        'GET /stream/bot/api/giveaways?channel=kick-2': answer('kick-2', 'kick', false), 'GET /stream/bot/api/giveaways': answer('1', 'twitch', true), 'POST /stream/bot/api/giveaways/kick-2/open': { ok: true, message: 'Open.' } } });
    assert.deepEqual([...p.$('#swg-channel').querySelectorAll('option')].map((o) => o.textContent), ['Twitch: maple_tv', 'Kick: maplekick']);
    const rows = () => p.$$('.swg-for-twitch').map((n) => n.hidden);
    assert.deepEqual(rows(), [false, false, false]);
    p.$('#swg-follow').checked = true;
    await p.change(p.$('#swg-channel'), 'kick-2');
    assert.deepEqual(rows(), [true, true, true]);
    p.$('#swg-title').value = 'Prize';
    await p.submit(p.$('#swg-open'));
    const sent = p.fetched.find((f) => f.method === 'POST');
    assert.deepEqual([sent.url, sent.body.rules.followersOnly], ['/stream/bot/api/giveaways/kick-2/open', false]);
});

test('subscribers and VIPs are known in Kick chat, so the rules about them work there', async () => {
    const lines = [];
    const handle = makeHandleKickEvent({ pool: { execute: async () => [[]] }, onChat: async (l) => { lines.push(l); } });
    for (const types of [['subscriber'], ['founder', 'vip'], ['moderator'], []]) {
        await handle('chat.message.sent', { broadcaster: { user_id: 9, channel_slug: 'maplekick' }, sender: { user_id: 5, username: 'Wren', identity: { badges: types.map((type) => ({ type, text: type })) } }, content: '!join', message_id: 'm1' });
    }
    assert.deepEqual(lines.map((l) => [l.isMod, l.isVip, l.isSubscriber]), [[false, false, true], [false, true, true], [true, false, false], [false, false, false]]);
});
