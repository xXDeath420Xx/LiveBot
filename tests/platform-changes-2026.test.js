import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { createKickApi, kickRevokeRequest } from '../core/stream-bot/kick-api.js';
import { revokePlatformTokens } from '../core/stream-bot/platform-accounts-privacy.js';
import { createViewerSignIn } from '../core/stream-bot/viewer-signin.js';
import { normaliseTwitch } from '../core/stream-bot/events.js';
import { tipSourceView } from '../dashboard/services/stream-bot-view.js';

/*
 * What the platforms changed in 2026.
 * Kick (MKT-33, MKT-34): ending a sign-in needs the app's id and secret in the header and the token in the body
 * (17 December), and categories are read from version 2 (version 1 is deprecated since 15 January).
 * Twitch (MKT-40): the number of decimals of a charity gift is in decimal_places.
 * StreamElements (MKT-35): its own payment service SE.Pay ends on 31 December.
 */

const V1 = 'https://api.kick.com/public/v1/categories', V2 = 'https://api.kick.com/public/v2/categories';

/** answers: { '<address>': (query) => [status, data] } */
function kick(answers) {
    const asked = [];
    const api = createKickApi({
        resolveChannel: async () => ({ broadcasterId: '8', token: 'tok', scopes: ['channel:write'] }),
        fetchImpl: async (url, init) => {
            const u = new URL(url); const at = u.origin + u.pathname;
            if (init.method === 'PATCH') { asked.push(['PATCH', JSON.parse(init.body)]); return new Response(null, { status: 204 }); }
            asked.push([at === V2 ? 'v2' : 'v1', Object.fromEntries(u.searchParams)]);
            const [status, data] = answers[at] ? answers[at](Object.fromEntries(u.searchParams)) : [404, null];
            return new Response(JSON.stringify(data ? { data } : { message: 'no' }), { status });
        },
    });
    return { api, asked };
}

test('a category is looked up in version 2, and the one with exactly that name wins', async () => {
    const k = kick({ [V2]: () => [200, [{ id: 3, name: 'Chess Ultra', tags: [] }, { id: 7, name: 'Chess', tags: [] }]] });
    assert.deepEqual(await k.api.setCategory('8', 'chess'), { id: 7, name: 'Chess' });
    assert.deepEqual(k.asked, [['v2', { name: 'chess', limit: '100' }], ['PATCH', { category_id: 7 }]]);
    assert.deepEqual((await k.api.searchCategories('8', 'che')).map(c => c.name), ['Chess Ultra', 'Chess']);
});

test('where version 2 finds nothing, or takes no two letters, the old search still answers', async () => {
    const k = kick({ [V2]: () => [200, []], [V1]: ({ q }) => [200, [{ id: 15, name: `Just Chatting (${q})` }]] });
    assert.deepEqual(await k.api.searchCategories('8', 'just ch'), [{ id: '15', name: 'Just Chatting (just ch)' }]);
    assert.deepEqual(k.asked.splice(0).map(a => a[0]), ['v2', 'v1']);
    assert.equal((await k.api.searchCategories('8', 'ju')).length, 1);
    assert.deepEqual(k.asked.map(a => a[0]), ['v1']);
});

test('once Kick has taken the old search away, nothing found is nothing found, and a fault of version 2 is said', async () => {
    const gone = kick({ [V2]: () => [200, []], [V1]: () => [410, null] });
    assert.deepEqual(await gone.api.searchCategories('8', 'nothing'), []);
    await assert.rejects(gone.api.setCategory('8', 'nothing'), { code: 'no_category' });
    const down = kick({ [V2]: () => [503, null] });
    await assert.rejects(down.api.setCategory('8', 'chess'), { status: 503 });
    const signedOut = kick({ [V2]: () => [401, null], [V1]: () => assert.fail('not asked') });
    await assert.rejects(signedOut.api.setCategory('8', 'chess'), { code: 'rejected' });
});

test('ending a Kick sign-in: app in the header, token in the body, nothing in the address', async () => {
    const [url, init] = kickRevokeRequest({ clientId: 'app', clientSecret: 's:cret', token: 'T', hint: 'access_token' });
    assert.equal(url, 'https://id.kick.com/oauth/revoke');
    assert.equal(init.headers.Authorization, `Basic ${Buffer.from('app:s:cret').toString('base64')}`);
    assert.equal(init.headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.deepEqual(Object.fromEntries(init.body), { token: 'T', token_type_hint: 'access_token' });
});

test('deleting a stored sign-in ends it once, by its refresh token; a viewer\'s is ended after use', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push([String(url), init.headers?.Authorization || null, init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : null]);
        if (String(url).endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: 'V-AT' }), { status: 200 });
        if (String(url).endsWith('/users')) return new Response(JSON.stringify({ data: [{ user_id: 5, name: 'maple' }] }), { status: 200 });
        return new Response(null, { status: 200 });
    };
    const basic = (id, secret) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
    assert.deepEqual(await revokePlatformTokens('kick', { accessToken: 'AT', refreshToken: 'RT' }, { fetchImpl, clientIds: { kick: 'a' }, clientSecrets: { kick: 'b' } }), [true]);
    await revokePlatformTokens('kick', { accessToken: 'AT' }, { fetchImpl, clientIds: { kick: 'a' }, clientSecrets: { kick: 'b' } });
    assert.deepEqual(calls.splice(0), [
        ['https://id.kick.com/oauth/revoke', basic('a', 'b'), { token: 'RT', token_type_hint: 'refresh_token' }],
        ['https://id.kick.com/oauth/revoke', basic('a', 'b'), { token: 'AT', token_type_hint: 'access_token' }],
    ]);
    assert.deepEqual(await revokePlatformTokens('kick', {}, { fetchImpl, clientIds: { kick: 'a' }, clientSecrets: { kick: 'b' } }), []);

    const si = createViewerSignIn({ creds: { kick: { clientId: 'v', clientSecret: 'w' } }, baseUrl: 'https://example.test', fetchImpl });
    const s = si.start('kick');
    await si.finish('kick', { code: 'abc', state: s.state }, { provider: 'kick', state: s.state, verifier: s.verifier, at: Date.now() });
    assert.deepEqual(calls.at(-1), ['https://id.kick.com/oauth/revoke', basic('v', 'w'), { token: 'V-AT', token_type_hint: 'access_token' }]);
    assert.ok(!calls.some(([url]) => url.includes('token=')));
});

test('a charity gift in yen is not made a hundred times smaller', () => {
    const gift = (amount) => normaliseTwitch('channel.chat.notification', { broadcaster_user_id: '9', chatter_user_id: '1', chatter_user_login: 'maple', chatter_user_name: 'Maple',
        message_id: 'm', notice_type: 'charity_donation', charity_donation: { charity_name: 'Food Bank', amount } });
    const seen = [{ value: 5000, decimal_places: 0, currency: 'JPY' }, { value: 550, decimal_places: 2, currency: 'USD' }, { value: 550, decimal_place: 2, currency: 'USD' }, { value: 550, currency: 'USD' }]
        .map(a => { const e = gift(a); return [e.type, e.amount, e.currency]; });
    assert.deepEqual(seen, [['charity', 5000, 'JPY'], ['charity', 5.5, 'USD'], ['charity', 5.5, 'USD'], ['charity', 5.5, 'USD']]);
});

test('the Connections page says that SE.Pay ends, to who adds StreamElements and to who has it', async () => {
    const views = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'dashboard/views');
    const page = (tipSources) => ejs.renderFile(path.join(views, 'stream-bot/connections.ejs'), {
        user: { id: '1', username: 'maple' }, active: 'connections', pageTitle: 'Connections', profile: { id: 7, displayName: 'Maple' }, notice: null, linkable: [], grant: null, reapprove: [],
        scopes: [], tipSources: tipSources.map(s => tipSourceView(s, new Map(), 'https://example.test')), tipOptions: { kofi: [], fourthwall: [], throne: null, bmac: false },
        botSettings: { storeChat: false, webhookAllowHosts: [] }, csrfToken: 't', channels: [], youtube: { enabled: false, text: '' },
    }, { views: [views] });
    const times = (html) => (html.match(/SE\.Pay, on 31 December 2026/g) || []).length;
    const source = (name) => ({ id: 3, source: name, ref: null, has_secret: 1, enabled: 1, status: 'listening' });
    assert.equal(times(await page([])), 1, 'where the token is entered');
    assert.equal(times(await page([source('streamelements'), source('streamlabs')])), 2);
});
