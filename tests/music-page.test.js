/*
 * The Music page: what its General and Playback forms save (dashboard/services/music-settings.js), that it shows what is
 * saved, and the player panel section with its API (dashboard/routes/api/features/music-panel.js). Fakes only.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { musicGeneralFrom, musicPlaybackFrom, webPlayerFrom } from '../dashboard/services/music-settings.js';
import { up, down } from '../migrations/671_music_web_player.js';

// linkedom is not a direct dependency (it comes with rettiwt-api): without it the page tests are skipped, never failed.
let parseHTML = null;
try { ({ parseHTML } = await import('linkedom')); } catch { /* skipped below */ }
const page = parseHTML ? test : test.skip;

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // the players' modules read it while loading
const pool = (await import('../utils/db.js')).default;
const { invalidateMusicConfigCache } = await import('../utils/music_helpers.js');
const router = (await import('../dashboard/routes/api/features/music-panel.js')).default;
const GUILD = '200000000000000001', TEXT = '300000000000000001', TEXT2 = '300000000000000002', LOCKED = '300000000000000003';

let stored, config, sent;
pool.execute = async (q, p) => {
    if (/FROM music_config/.test(q)) return [config ? [config] : []];
    if (/^\s*SELECT .*FROM music_panels/.test(q)) return [stored ? [stored] : []];
    if (/INSERT INTO music_panels/.test(q)) { stored = { channel_id: p[1], message_id: p[2] }; return [{}]; }
    if (/DELETE FROM music_panels/.test(q)) { stored = null; return [{}]; }
    throw new Error(`unexpected: ${q}`);
};
const channel = (id, name, may = true) => ({
    id, name, type: 0, isTextBased: () => true, permissionsFor: () => ({ has: () => may }), guild: { id: GUILD },
    send: async () => { sent.push(id); return { id: `m-${id}` }; }, messages: { fetch: async () => ({ delete: async () => {} }) },
});
const channels = new Map([[TEXT, channel(TEXT, 'music')], [TEXT2, channel(TEXT2, 'lounge')], [LOCKED, channel(LOCKED, 'locked', false)]]);
const client = { user: { displayAvatarURL: () => 'https://cdn.example/a.png' }, guilds: { cache: new Map([[GUILD, { id: GUILD, members: { me: {} }, channels: { cache: channels, fetch: async (id) => channels.get(id) } }]]) } };

let server, base, before;
test.before(async () => {
    before = global.botManager;
    global.botManager = { getClientForGuild: (id) => (id === GUILD ? client : null) };
    const app = express();
    app.use(express.json());
    app.use('/g/:guildId/music-panel', router);
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${server.address().port}/g`;
});
test.after(() => { server?.close(); global.botManager = before; });
test.beforeEach(() => { stored = null; config = { enabled: 1 }; sent = []; invalidateMusicConfigCache(GUILD); });
const call = async (method, body) => { const r = await fetch(`${base}/${GUILD}/music-panel`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); return [r.status, await r.json()]; };

test('General: the switch, the DJ role and "Only in these channels"', () => {
    assert.deepEqual(musicGeneralFrom({ enabled: 'on', djRoleId: '400000000000000001', musicChannelIds: ['', TEXT, TEXT2, TEXT, 'x'] }),
        { enabled: 1, dj_role_id: '400000000000000001', text_channel_ids: JSON.stringify([TEXT, TEXT2]) });
    assert.equal(musicGeneralFrom({ musicChannelIds: '' }).text_channel_ids, '[]', 'emptied: everywhere again');
    assert.deepEqual(musicGeneralFrom({ djRoleId: '' }), { enabled: 0, dj_role_id: null }, 'a form without that field leaves the channels alone');
});

test('Playback: the start volume is 1 to 100, or empty for the usual', () => {
    const volume = (v) => musicPlaybackFrom({ startVolume: v }).start_volume;
    assert.deepEqual(['35', '100', '250', '1', '', '0', '-4', 'loud'].map(volume), [35, 100, 100, 1, null, null, null, null]);
    assert.ok(!('start_volume' in musicPlaybackFrom({})));
    assert.deepEqual(musicPlaybackFrom({ autoplayEnabled: 'on', autoplaySource: 'ai', requestChannelId: TEXT, voteSkipEnabled: 'on', voteSkipPercentage: '60' }),
        { autoplay_enabled: 1, autoplay_source: 'ai', request_channel_id: TEXT, vote_skip_enabled: 1, vote_skip_percentage: 60 });
});

test('the panel API: post, move, remove, and why it cannot', async () => {
    assert.deepEqual(await call('GET'), [200, { channelId: null, channel: null }]);
    assert.deepEqual(await call('POST', { channelId: TEXT }), [200, { message: 'Posted in #music.', channelId: TEXT, channel: 'music' }]);
    assert.deepEqual(await call('GET'), [200, { channelId: TEXT, channel: 'music' }]);
    await call('POST', { channelId: TEXT2 });
    assert.equal(stored.channel_id, TEXT2);
    assert.deepEqual(await call('DELETE'), [200, { message: 'Removed.' }]);
    assert.equal(stored, null);
    assert.deepEqual(await call('POST', {}), [400, { error: 'Choose a channel first.' }]);
    const [status, j] = await call('POST', { channelId: LOCKED });
    assert.deepEqual([status, j.error], [400, 'The bot can\'t post in #locked. It needs: View Channel, Send Messages, Embed Links, Read Message History.']);
    config = { enabled: 0 }; invalidateMusicConfigCache(GUILD);
    assert.match((await call('POST', { channelId: TEXT }))[1].message, /Its buttons work once Music is switched on/);
    assert.deepEqual(sent, [TEXT, TEXT2, TEXT]);
    assert.equal((await fetch(`${base}/200000000000000009/music-panel`)).status, 503);
});

/** The page as rendered for this server, with the player panel's script running against the API above. */
async function openPage(musicConfig) {
    const views = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dashboard', 'views');
    const list = [...channels.values()].map(({ id, name, type }) => ({ id, name, type }));
    const html = await createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/music.ejs'),
        { guild: { id: GUILD }, musicConfig, channels: list, voiceChannels: [], roles: [], availableDJVoices: [] });
    const { document, Event } = parseHTML(`<!doctype html><html><body>${html.replace(/<script>[\s\S]*?<\/script>/g, '')}</body></html>`);
    const select = document.getElementById('mu-panel-channel');
    Object.defineProperty(select, 'value', { value: '', writable: true });   // linkedom's is read-only
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((s) => s[1]).join('\n');
    vm.runInNewContext(script, { document, Event, Audio: class {}, URL, console, fetch: (url, init) => fetch(String(url).replace('/api/guilds', base), init) });
    const until = async (done) => { for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 10)); };
    return { document, $: (id) => document.getElementById(id), until };
}
const chosen = (select) => [...select.querySelectorAll('option')].filter((o) => o.hasAttribute('selected')).map((o) => o.value);

page('the page shows the saved channels and start volume', async () => {
    const { $ } = await openPage({ text_channel_ids: JSON.stringify([TEXT2]), start_volume: 35 });
    assert.deepEqual(chosen($('f-music-channels')), [TEXT2]);
    assert.equal($('f-music-startvolume').getAttribute('value'), '35');
    const none = await openPage({});
    assert.deepEqual(chosen(none.$('f-music-channels')), []);
    assert.equal(none.$('f-music-startvolume').getAttribute('value'), '');
});

test("the web player's migration can run twice, and leaves it off everywhere", async () => {
    const said = [];
    let there = false;
    const db = { query: async (q) => { if (/information_schema/.test(q)) return [there ? [{}] : []]; said.push(q); there = /ADD COLUMN/.test(q); return [[]]; } };
    await up(db); await up(db);
    assert.deepEqual(said, ['ALTER TABLE music_config ADD COLUMN web_player TINYINT(1) NOT NULL DEFAULT 0']);
    await down(db); await down(db);
    assert.deepEqual(said.slice(1), ['ALTER TABLE music_config DROP COLUMN web_player']);
});

page('the web player: off until it is switched on, with its address', async () => {
    assert.deepEqual([webPlayerFrom({ webPlayer: 'on' }), webPlayerFrom({})], [{ web_player: 1 }, { web_player: 0 }]);
    const off = await openPage({ enabled: 1 });
    assert.equal(off.$('f-music-webplayer').hasAttribute('checked'), false);
    const on = await openPage({ enabled: 1, web_player: 1 });
    assert.equal(on.$('f-music-webplayer').hasAttribute('checked'), true);
    assert.equal(on.$('f-music-webplayer').closest('form').getAttribute('action'), `/manage/${GUILD}/music/web-player`);
    assert.ok(on.document.querySelector(`a[href="/player/${GUILD}"]`));
});

page('the player panel section: says where it is, posts it and removes it', async () => {
    const { $, until } = await openPage({});
    await until(() => $('mu-panel-where').textContent);
    assert.equal($('mu-panel-where').textContent, 'There is none yet.');
    assert.equal($('mu-panel-remove').hidden, true);
    $('mu-panel-post').click();
    assert.equal($('mu-panel-status').textContent, 'Choose a channel first.');
    $('mu-panel-channel').value = TEXT;
    $('mu-panel-post').click();
    await until(() => /Posted/.test($('mu-panel-status').textContent));
    assert.equal($('mu-panel-where').textContent, 'It is in #music.');
    assert.equal($('mu-panel-remove').hidden, false);
    $('mu-panel-remove').click();
    await until(() => /Removed/.test($('mu-panel-status').textContent));
    assert.deepEqual([stored, $('mu-panel-where').textContent], [null, 'There is none yet.']);
});
