import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPage } from './fixtures/page-script.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import * as demo from '../scripts/site-shots/demo-data.mjs';
import { COMMANDS, DEFAULT_MESSAGES, MESSAGE_VARS } from '../core/stream-bot/music/text.js';
import { withDefaults, APPROVAL_MODES, SOURCES, SOURCE_LABEL, LIMITS } from '../core/stream-bot/music/settings.js';

/*
 * The Music page and the OBS player page (dashboard/routes/stream-bot-music.js, views/stream-bot/music.ejs and
 * music-overlay.ejs, public/js/stream-bot-music*.js):
 *   render   Dark, Light and Sand with invented Maple Hollow data; one h1; the Stream bot tabs with Music current;
 *            labels point at real controls; ids unique; the VOD protection line, its limits and the copyright note
 *   safety   page JSON cannot close its <script>; viewer text is escaped; the scripts never build markup from strings
 *   routes   every API route needs a session; literal paths before /:param paths; overlay routes rate limited and
 *            without a session; the audio route checks the signature before anything else
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
const common = (theme) => ({
    user: demo.user, uiTheme: theme, uiStyle: 'cards', uiDensity: 'comfortable',
    userPrefs: { pinnedPages: [], recentPages: [], siteStyle: 'cards', theme, dashboardLayout: 'grid', density: 'comfortable' },
    csrfToken: 'stream-bot-test', clientId: demo.BOT_ID,
});
const render = (template, locals, theme = 'dark') => engine.renderFile(path.join(views, `${template}.ejs`), { ...common(theme), ...locals, settings: locals.settings ?? {}, _locals: {} });

const req = (id, status, title, viewer, extra = {}) => ({ id, status, title, artist: 'Maple Hollow Band', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', source: 'youtube', viewer, platform: 'twitch', length: '3:20', explicit: null, playlist: null, reason: null, createdAt: '2026-11-19T12:00:00.000Z', ...extra });
function locals(over = {}) {
    const state = {
        vod: { on: true, line: 'VOD protection: on (music kept off Twitch VOD track 2)', overlay: true, held: null, studio: true },
        running: true, overlays: 1,
        now: { title: 'Golden Hour', artist: 'Maple Hollow Band', url: 'https://open.spotify.com/track/0000000000000000000001', requester: 'MapleFan_88', playlist: null, paused: false, position: '1:02', length: '3:20' },
        pending: [req(11, 'pending', 'Night Drive', 'BrambleByte_Live')], queued: [req(12, 'queued', 'Song 7', 'Juniper')],
    };
    return {
        ready: true, profile: { id: 1, displayName: 'Maple Hollow' }, state, settings: { ...withDefaults({ fallbackPlaylistId: 3 }), messages: { skipped: 'Gone: {song}' } },
        bans: [{ id: 1, kind: 'track', title: 'Nope', artist: 'Banned Band', createdBy: 'ModJuniper' }, { id: 2, kind: 'artist', artist: 'Loud Artist' }],
        playlists: [{ id: 2, name: 'Liked songs', kind: 'liked', items: 4 }, { id: 3, name: 'Road Trip', kind: 'imported', items: 120, sourceUrl: 'https://open.spotify.com/playlist/4uLU6hMCjMI75M1A2tKUQC' }],
        history: [req(10, 'played', 'Golden Hour', 'MapleFan_88'), req(9, 'failed', 'Gone Song', 'Juniper', { reason: 'no playable audio' })],
        plays: [], overlayUrl: 'https://certifriedmultitool.com/stream/bot/overlay/music/sbm_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        commands: COMMANDS, commandsMade: 0, defaults: DEFAULT_MESSAGES, messageVars: MESSAGE_VARS, approvalModes: APPROVAL_MODES, sources: SOURCES,
        sourceLabels: SOURCE_LABEL, limits: LIMITS, spotifyLinked: true, spotify: { linked: true, enabled: true, playingLive: false, suspended: null, note: "'Night Drive' played from YouTube Music: your Spotify was in use by the Discord music bot." }, musicData: JSON.stringify({ state }).replace(/</g, '\\u003c'),
        ...over,
    };
}

test('the Music page renders in Dark, Light and Sand with its heading, the tabs, VOD protection, the limits and the copyright note', () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const html = render('stream-bot/music', locals(), theme);
        assert.match(html, new RegExp(`<html data-theme="${theme}"`));
        const h1 = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g);
        assert.equal(h1.length, 1);
        assert.match(h1[0], />Music</);
        assert.ok(html.includes('<nav class="sb-tabs" aria-label="Stream bot">'));
        assert.match(html, /href="\/stream\/bot\/music" aria-current="page">Music</);
        assert.ok(html.includes('VOD protection: on (music kept off Twitch VOD track 2)'));
        assert.match(html, /clips/i);
        assert.match(html, /Kick VODs if Kick gets the live track/);
        assert.match(html, /Record without music/);
        assert.match(html, /copyrighted music on stream can still lead to takedowns/);
        assert.ok(html.includes('Spotify linked: plays real Spotify audio.'));
        assert.match(html, /played from YouTube Music: your Spotify was in use by the Discord music bot/);
        assert.match(html, /Spotify's terms do not allow broadcasting its audio in public/);
        assert.ok(html.includes('src="/js/stream-bot-music.js'));
        assert.ok(html.includes('data-sb-page="music"'));
    }
    const off = render('stream-bot/music', locals({ state: { ...locals().state, vod: { on: false, line: 'VOD protection: off. Desktop Audio is on track 2.', overlay: false, held: 'x', studio: true } } }));
    assert.match(off, /Requests are paused/);
    const unlinked = render('stream-bot/music', locals({ spotify: { linked: false, enabled: false, suspended: null, note: null } }));
    assert.match(unlinked, /Spotify is not linked/);
    assert.match(unlinked, /id="sbm-link-start"/);
    const resting = render('stream-bot/music', locals({ spotify: { linked: true, enabled: true, suspended: { why: 'Your Spotify was taken for Discord.', until: '2026-11-19T18:00:00.000Z' }, note: null } }));
    assert.match(resting, /resting until .*Your Spotify was taken for Discord/);
    // Clear all: the live count in the in-page confirm, disabled with nothing waiting.
    const withQueue = render('stream-bot/music', locals());
    assert.match(withQueue, /id="sbm-clear">Clear all</);
    assert.match(withQueue, /Clear 2 waiting songs\?/);
    const empty = render('stream-bot/music', locals({ state: { ...locals().state, pending: [], queued: [] } }));
    assert.match(empty, /id="sbm-clear" disabled>Clear all</);
    // The Spotify Web API link: connect when not linked, disconnect when linked; the settings for autoplay.
    assert.match(withQueue, /href="\/stream\/bot\/music\/spotify\/connect">Connect Spotify</);
    const linkedWeb = render('stream-bot/music', locals({ spotifyWeb: { configured: true, linked: true, displayName: 'Maple Hollow', status: 'ok' } }));
    assert.match(linkedWeb, /Connected as Maple Hollow\./);
    assert.match(linkedWeb, /id="sbm-spweb-disconnect"/);
    assert.match(withQueue, /id="sbm-radio" name="radio">/);
    assert.match(withQueue, /id="sbm-spcontinue" name="spotifyContinue" checked/);
    const notReady = render('stream-bot/music', { ...locals(), ready: false });
    assert.match(notReady, /start after the next CertiFried restart/);
});

test('labels point at real controls, ids are unique, viewer text is escaped and page JSON cannot close its script', () => {
    const evil = '</script><img src=x onerror=alert(1)>';
    const l = locals();
    l.history = [req(5, 'played', evil, evil)];
    l.state.queued = [req(6, 'queued', evil, evil)];
    l.musicData = JSON.stringify({ state: l.state }).replace(/</g, '\\u003c');
    const html = render('stream-bot/music', l);
    const all = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(all).size, all.length, 'ids are unique');
    for (const m of html.matchAll(/<label\b[^>]*\sfor="([^"]+)"/g)) assert.ok(all.includes(m[1]), `label for="${m[1]}"`);
    assert.equal(html.includes('<img src=x'), false);
    const json = html.match(/<script type="application\/json" id="sbm-data">([\s\S]*?)<\/script>/)[1];
    assert.equal(json.includes('</'), false);
    assert.equal(JSON.parse(json).state.queued[0].title, evil);
});

test('the OBS player page: plays with a key, explains a dead link without one, and carries no site chrome or cookies', () => {
    const html = render('stream-bot/music-overlay', { key: 'sbm_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' });
    assert.match(html, /<audio id="sbmo-audio"/);
    assert.ok(html.includes('/js/stream-bot-music-overlay.js'));
    assert.match(html, /<meta name="referrer" content="no-referrer">/);
    assert.equal(/site-header|csrf/.test(html), false);
    const gone = render('stream-bot/music-overlay', { key: null });
    assert.match(gone, /not valid any more/);
    assert.equal(gone.includes('<audio'), false);
});

test('the page scripts never build markup from strings', () => {
    for (const f of ['dashboard/public/js/stream-bot-music.js', 'dashboard/public/js/stream-bot-music-overlay.js']) {
        const src = read(f);
        assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, f);
    }
    const overlay = read('dashboard/public/js/stream-bot-music-overlay.js');
    assert.match(overlay, /\/report/);
    assert.match(overlay, /new EventSource/);
    assert.match(read('dashboard/public/css/stream-bot-music-overlay.css'), /theme: fixed/);
});

test('routes: sessions on every API route, literal paths first, the overlay without a session but rate limited, signature first', () => {
    const src = read('dashboard/routes/stream-bot-music.js');
    const routes = [...src.matchAll(/router\.(get|post|put|delete)\('([^']+)',\s*([a-zA-Z]+)/g)].map((m) => ({ method: m[1], path: m[2], guard: m[3] }));
    assert.ok(routes.length >= 18);
    for (const r of routes) {
        if (r.path.startsWith('/stream/bot/api/music')) assert.equal(r.guard, 'needApi', `${r.method} ${r.path} needs a session`);
        else if (r.path === '/stream/bot/music' || r.path.startsWith('/stream/bot/music/spotify/')) assert.equal(r.guard, 'needPage', `${r.path} needs a session`);
        else { assert.match(r.path, /^\/stream\/bot\/overlay\/music\/:key/); assert.match(r.guard, /Limiter$/, `${r.path} is rate limited`); }
    }
    const order = routes.map((r) => `${r.method} ${r.path}`);
    for (let i = 0; i < order.length; i++) {
        const [m, p] = order[i].split(' ');
        if (!p.includes('/:')) continue;
        const pattern = new RegExp(`^${p.replace(/:[a-zA-Z]+/g, '[^/]+')}$`);
        for (let j = i + 1; j < order.length; j++) {
            const [m2, p2] = order[j].split(' ');
            if (m2 === m && !p2.includes('/:') && pattern.test(p2)) assert.fail(`${order[j]} is registered after ${order[i]}`);
        }
    }
    const audio = src.slice(src.indexOf("'/stream/bot/overlay/music/:key/audio/:playId'"));
    assert.ok(audio.indexOf('signer.verify') < audio.indexOf('upstreamFor'), 'the signature is checked before the audio is looked up');
    assert.ok(audio.indexOf('upstreamFor') < audio.indexOf('proxyAudio'));
    assert.doesNotMatch(src, /req\.(body|query|params)\.profileId/, 'no profile id from a request');
});

test('the Music tab, the overlay CSRF exemption and the route mount are in place', () => {
    assert.match(read('dashboard/views/stream-bot/_tabs.ejs'), /\['music', '\/stream\/bot\/music', 'Music'\]/);
    const server = read('dashboard/server.js');
    assert.match(server, /'\/stream\/bot\/overlay\/music\/',/);
    assert.match(server, /import\('\.\/routes\/stream-bot-music\.js'\)/);
});

test('OBS without Studio: the Music page shows the steps and the confirmation controls; Studio connected hides them', () => {
    const base = locals().state;
    const none = render('stream-bot/music', locals({ state: { ...base, vod: { on: false, line: 'VOD protection: off. CertiFried Studio is not connected.', overlay: true, held: null, studio: false } } }));
    assert.match(none, /Using OBS without CertiFried Studio/);
    assert.match(none, /turn on Twitch VOD Track/);
    assert.match(none, /Control audio via OBS/);
    assert.match(none, /<select id="sbm-mv-track">/);
    assert.match(none, /<select id="sbm-mv-track"><option value="1">1<\/option><option value="2" selected>2<\/option>/, 'VOD track 2 suggested');
    assert.match(none, /<select id="sbm-mv-live"><option value="1" selected>1<\/option>/, 'stream track 1 suggested');
    assert.match(none, /different track \(usually 2\)/);
    assert.match(none, /not "Monitor Only"/);
    assert.doesNotMatch(none, /keep track 1 ticked/);
    assert.doesNotMatch(none, /sbm-mv-clash/);
    assert.match(none, /id="sbm-mv-confirm">/);
    assert.match(none, /id="sbm-mv-save">Confirm</);
    assert.doesNotMatch(none, /id="sbm-mv-off"/);
    const own = render('stream-bot/music', locals({ manualVod: { track: 3, at: '2026-12-21T23:30:00.000Z' },
        state: { ...base, vod: { on: true, manual: true, line: 'VOD protection: on (you confirmed the music is kept off Twitch VOD track 3)', overlay: true, held: null, studio: false } } }));
    assert.ok(own.includes('VOD protection: on (you confirmed the music is kept off Twitch VOD track 3)'));
    assert.match(own, /<select id="sbm-mv-track">(<option value="\d">\d<\/option>)*<option value="3" selected>3<\/option>/);
    assert.match(own, /<select id="sbm-mv-live"><option value="1" selected>1<\/option>/, 'an older confirmation reads stream track 1');
    assert.doesNotMatch(own, /sbm-mv-clash/);
    const clash = render('stream-bot/music', locals({ manualVod: { track: 1, liveTrack: 1, clash: true, at: '2026-12-25T00:32:18.188Z' },
        state: { ...base, vod: { on: true, manual: true, line: 'VOD protection: on (you confirmed the music is kept off Twitch VOD track 1)', overlay: true, held: null, studio: false } } }));
    assert.match(clash, /id="sbm-mv-clash">Your stream and your Twitch VOD both use track 1, so viewers cannot hear the music/);
    assert.match(own, /id="sbm-mv-confirm" checked>/);
    assert.match(own, /id="sbm-mv-save">Update</);
    assert.match(own, /id="sbm-mv-off">Turn off</);
    const studio = render('stream-bot/music', locals());
    assert.doesNotMatch(studio, /Using OBS without CertiFried Studio/);
    assert.doesNotMatch(studio, /sbm-mv-/);
});

test('saved songs and in-order play: the settings, the playlist marker and the Play button', () => {
    const lists = [{ id: 2, name: 'Liked songs', kind: 'liked', items: 4 }, { id: 3, name: 'Road Trip', kind: 'imported', items: 120 }, { id: 4, name: 'Empty one', kind: 'custom', items: 0 }];
    const html = render('stream-bot/music', locals({ playlists: lists, settings: { ...withDefaults({ saveTo: 3, inOrder: true, saveRequests: true }), messages: {} } }));
    assert.match(html, /<input type="checkbox" id="sbm-shuffle" name="shuffle">/, 'in order: shuffle off');
    assert.match(html, /id="sbm-shuffle-btn" aria-pressed="false">Shuffle: off</);
    const shuffled = render('stream-bot/music', locals());
    assert.match(shuffled, /<input type="checkbox" id="sbm-shuffle" name="shuffle" checked>/, 'shuffled by default, as before');
    assert.match(shuffled, /id="sbm-shuffle-btn" aria-pressed="true">Shuffle: on</);
    assert.match(html, /<select id="sbm-saveto" name="saveTo"><option value="">Don't save them<\/option>/);
    assert.match(html, /<option value="3" selected>Road Trip<\/option><option value="4">Empty one<\/option><option value="new">A new playlist: Songs I added<\/option>/);
    assert.match(html, /<input type="checkbox" id="sbm-saverequests" name="saveRequests" checked>/);
    assert.match(html, /<span>Keeps the songs you add<\/span>/);
    assert.match(html, /data-play-playlist="3" data-name="Road Trip">Play</);
    assert.match(html, /data-play-playlist="4" data-name="Empty one" disabled>Play</, 'nothing to play in an empty playlist');
    const named = render('stream-bot/music', locals({ playlists: [...lists, { id: 5, name: 'Songs I added', kind: 'custom', items: 2 }] }));
    assert.doesNotMatch(named, /value="new"/, 'no second "Songs I added"');
    assert.deepEqual(['saveTo', 'saveRequests', 'inOrder'].map((k) => withDefaults({})[k]), [null, false, false]);
    assert.deepEqual(['saveTo', 'saveRequests', 'inOrder'].map((k) => withDefaults({ saveTo: '7', saveRequests: 'true', inOrder: 'on' })[k]), [7, true, true]);
    assert.equal(withDefaults({ saveTo: 'new' }).saveTo, null);
});

test('an empty playlist can be made, and older requests can be shown (SBOT-52)', async () => {
    const history = Array.from({ length: 50 }, (_, i) => req(200 - i, 'played', `Song ${200 - i}`, 'Juniper'));
    const p = await openPage({ view: 'stream-bot/music', scripts: ['stream-bot-music.js'], locals: { active: 'music', pageTitle: 'Music', ...locals({ history }) }, routes: {
        'GET /stream/bot/api/music/state': { ok: true, ...JSON.parse(locals().musicData.replace(/\\u003c/g, '<')).state },
        'GET /stream/bot/api/music/history?before=151': { ok: true, requests: [req(150, 'failed', 'Old Song', 'Wren', { reason: 'no playable audio' })] },
        'POST /stream/bot/api/music/playlists/new': (url, init) => (JSON.parse(init.body).name === 'Rain' ? { ok: true, id: 9 } : { status: 400, ok: false, error: 'You already have a playlist with that name.' }) } });
    const older = p.$('#sbm-hist-older');
    await p.click(older);
    const rows = p.$$('#sbm-hist-rows tr');
    assert.equal(rows.length, 51);
    assert.deepEqual([...rows.at(-1).querySelectorAll('td')].slice(0, 3).map((n) => n.textContent), ['Old Song · Maple Hollow Band', 'Wren', "Couldn't play (no playable audio)"]);
    assert.deepEqual([older.hidden, older.getAttribute('data-before'), p.text('#sbm-hist-status')], [true, '150', 'That is everything.']);
    p.$('#sbm-newlist-name').value = ' Road Trip ';
    await p.submit(p.$('#sbm-newlist-form'));
    assert.equal(p.text('#sbm-import-status'), 'You already have a playlist with that name.');
    p.$('#sbm-newlist-name').value = 'Rain';
    await p.submit(p.$('#sbm-newlist-form'));
    assert.deepEqual(p.fetched.at(-1).body, { name: 'Rain' });
    assert.doesNotMatch(render('stream-bot/music', locals()), /Show older/, 'not when there is nothing older');
});
