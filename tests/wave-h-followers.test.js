import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import ejs from 'ejs';
import { GrantError } from '../core/stream-bot/twitch-auth.js';
import { createFollowing, followersList, followedFor, toCsv, CSV_KINDS } from '../core/stream-bot/following.js';
import { createFollowingRouter } from '../dashboard/routes/studio-web-following.js';
import { buildPublicView, economyGames } from '../core/stream-bot/channel-basics/public-page.js';

/*
 * Wave H gap #71 (the Followers tab on the existing following page, core/stream-bot/following.js and
 * dashboard/routes/studio-web-following.js) and the Wave G leftover (the point games on the public channel page,
 * core/stream-bot/channel-basics/public-page.js). Fake Twitch (fetch) and fake grant; no database, no network, no chat.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const ME = '900000001';
const OWNER = '100000000000000777';
const NOW = Date.UTC(2026, 10, 23, 12);
const DAY = 86_400_000;

const fan = (id, login, at) => ({ user_id: String(id), user_login: login, user_name: login, followed_at: at });
function fakeTwitch(followers, followed = []) {
    const ok = (body) => ({ status: 200, ok: true, json: async () => body, headers: { get: () => null } });
    return async (url) => {
        const u = new URL(url);
        if (u.pathname === '/helix/channels/followed') return ok({ data: followed, total: followed.length, pagination: {} });
        if (u.pathname === '/helix/channels/followers') return ok({ data: followers, total: followers.length, pagination: {} });
        if (u.pathname === '/helix/streams') return ok({ data: [] });
        return { status: 404, ok: false, json: async () => ({}), headers: { get: () => null } };
    };
}
const auth = (scopes = ['user:read:follows', 'moderator:read:followers']) => ({
    token: async (pid, { need = [] } = {}) => {
        const missing = need.filter((s) => !scopes.includes(s));
        if (missing.length) throw new GrantError('missing_scope', 'missing', { missing });
        return { token: 't', userId: ME, login: 'maplehollow_tv', scopes };
    },
});
const FOLLOWERS = [
    fan(11, 'old_friend', new Date(NOW - (2 * 365 + 95) * DAY).toISOString()),
    fan(12, 'newcomer', new Date(NOW - 3 * DAY).toISOString()),
    fan(13, '=cmd|calc', new Date(NOW - 40 * DAY).toISOString()),
    fan(12, 'newcomer', new Date(NOW - 3 * DAY).toISOString()),
];

test('followedFor: plain words like the page', () => {
    assert.equal(followedFor(null, NOW), '');
    assert.equal(followedFor(new Date(NOW - 3600_000).toISOString(), NOW), 'today');
    assert.equal(followedFor(new Date(NOW - DAY).toISOString(), NOW), '1 day');
    assert.equal(followedFor(new Date(NOW - 20 * DAY).toISOString(), NOW), '20 days');
    assert.equal(followedFor(new Date(NOW - 62 * DAY).toISOString(), NOW), '2 months');
    assert.equal(followedFor(new Date(NOW - (2 * 365 + 95) * DAY).toISOString(), NOW), '2 years 3 months');
    assert.equal(followedFor(new Date(NOW - 366 * DAY).toISOString(), NOW), '1 year');
});

test('followersList: every follower once, newest first; the load carries it with a count', async () => {
    const rows = followersList(FOLLOWERS.map((f) => ({ id: f.user_id, login: f.user_login, name: f.user_name, followedAt: f.followed_at })));
    assert.deepEqual(rows.map((r) => r.login), ['newcomer', '=cmd|calc', 'old_friend']);
    const f = createFollowing({ auth: auth(), fetchImpl: fakeTwitch(FOLLOWERS), sleep: async () => {}, now: () => NOW });
    const r = await f.load(7);
    assert.equal(r.followBack.ok, true);
    assert.equal(r.followBack.counts.followers, 3);
    assert.deepEqual(r.followBack.lists.followers.map((c) => c.login), ['newcomer', '=cmd|calc', 'old_friend']);
});

test('CSV: the followers list has "Followed for", formulas are defused', () => {
    assert.equal(CSV_KINDS.followers.file, 'followers');
    const rows = followersList(FOLLOWERS.map((f) => ({ id: f.user_id, login: f.user_login, name: f.user_name, followedAt: f.followed_at })));
    const csv = toCsv(rows, 'followers', { now: NOW });
    const lines = csv.trim().split('\r\n');
    assert.equal(lines[0], '"Channel","Display name","They followed","Followed for","Link"');
    assert.equal(lines.length, 4);
    assert.match(lines[3], /"old_friend","old_friend","[^"]+","2 years 3 months","https:\/\/www\.twitch\.tv\/old_friend"/);
    assert.match(lines[2], /^"'=cmd\|calc","'=cmd\|calc"/, 'a cell that starts a formula gets an apostrophe');
    assert.match(lines[2], /,""$/, 'no link for a login that is not a Twitch login');
    assert.doesNotMatch(toCsv(rows, 'mutual'), /Followed for/, 'only the followers list has the column');
});

function appWith({ scopes, user = { id: OWNER, username: 'juniper' }, theme = 'dark' } = {}) {
    const box = { store: { getProfileByOwner: async (o) => (o === OWNER ? { id: 7 } : null) }, auth: auth(scopes) };
    const a = express();
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; res.locals.uiTheme = theme; next(); });
    a.use('/', createFollowingRouter({ getSb: async () => box, makeFollowing: (o) => createFollowing({ ...o, fetchImpl: fakeTwitch(FOLLOWERS), sleep: async () => {} }) }));
    return a;
}
function req(a, url) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            http.get({ host: '127.0.0.1', port: srv.address().port, path: url }, (res) => {
                let s = '';
                res.on('data', (c) => { s += c; });
                res.on('end', () => { srv.close(); let j = null; try { j = JSON.parse(s); } catch { /* HTML or CSV */ } resolve({ status: res.statusCode, body: j, text: s, headers: res.headers }); });
            }).on('error', (e) => { srv.close(); reject(e); });
        });
    });
}

test('routes: the API carries the followers list; its CSV downloads; a grant without moderator:read:followers gets the reconnect prompt', async () => {
    const a = appWith();
    const r = await req(a, '/stream/bot/api/following');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.followBack.lists.followers.length, 3);
    assert.equal(r.body.followBack.counts.followers, 3);
    const csv = await req(a, '/stream/bot/api/following.csv?list=followers');
    assert.equal(csv.status, 200);
    assert.match(csv.headers['content-disposition'], /^attachment; filename="twitch-followers-\d{4}-\d{2}-\d{2}\.csv"$/);
    assert.match(csv.text, /"Followed for"/);
    assert.equal(csv.text.trim().split('\r\n').length, 4);
    const noScope = appWith({ scopes: ['user:read:follows'] });
    const g = await req(noScope, '/stream/bot/api/following.csv?list=followers');
    assert.equal(g.status, 409);
    assert.match(g.body.message, /Reconnect Twitch to enable/);
    assert.equal(g.body.reconnectHref, '/auth/twitch/streambot');
});

test('page: the Followers tab is there in Dark, Light and Sand; the script keeps lists in memory and writes text only', async () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const p = await req(appWith({ theme }), '/studio/web/following');
        assert.equal(p.status, 200, p.text.slice(0, 200));
        assert.ok(p.text.includes(`data-theme="${theme}"`));
        assert.match(p.text, /id="swf-tab-followers" data-list="followers"/);
        assert.doesNotMatch(p.text, /\sstyle="/i);
    }
    const js = read('dashboard/public/js/studio-web/following.js');
    assert.match(js, /'following', 'followers', 'followYouOnly'/);
    assert.doesNotMatch(js, /innerHTML|localStorage|sessionStorage/);
});

test('public page: the point games that are on, drops and the pass; nothing when loyalty or the games are off', async () => {
    assert.equal(economyGames({}), null);
    assert.equal(economyGames({ economy: {} }), null, 'everything off');
    const settings = { economy: { games: { roulette: { enabled: true }, fish: { enabled: false }, quiz: { enabled: true } }, drops: { enabled: true, claimers: 3 }, pass: { enabled: true, name: 'Autumn pass' } } };
    const e = economyGames(settings);
    assert.deepEqual(e.games, [{ label: 'Roulette', word: '!roulette' }, { label: 'Trivia for points', word: '!quiz' }]);
    assert.deepEqual(e.drops, { claimers: 3 });
    assert.deepEqual(e.pass, { name: 'Autumn pass' });
    const points = { currency: 'acorns', every: 10, per: 10, follow: 50, sub: 0, raid: 0 };
    const profile = { displayName: 'Maple', settings: { publicPage: { public: true, key: 'k'.repeat(16) }, ...settings } };
    const channels = [{ platform: 'twitch', login: 'maple' }, { platform: 'youtube', display_name: 'Maple YT' }];
    const view = buildPublicView({ profile, channels, points });
    assert.equal(view.economy.games.length, 2);
    assert.equal(buildPublicView({ profile, channels, points: null }).economy, null, 'loyalty off: no games either');
    assert.equal(buildPublicView({ profile: { ...profile, settings: { ...profile.settings, publicPage: { ...profile.settings.publicPage, showPoints: false } } }, channels, points }).economy, null);
    const html = await ejs.renderFile(path.join(root, 'dashboard/views/stream-bot-public-page.ejs'), { view, user: null, effectsUrl: null, ttsUrl: null, uiTheme: 'dark' }, { views: [path.join(root, 'dashboard/views')] });
    assert.match(html, /Games with acorns/);
    assert.match(html, /<code>!roulette<\/code> Roulette/);
    assert.match(html, /the first 3 to type the word/);
    assert.match(html, /Autumn pass: a free pass/);
    assert.match(html, /Games on YouTube chat never pay or cost acorns/);
    assert.doesNotMatch(html, /!fish/);
});
