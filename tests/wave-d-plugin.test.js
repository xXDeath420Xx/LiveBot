import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMediaOverlays, MEDIA_TYPES } from '../core/stream-bot/media/plugin.js';
import { createWordVote } from '../core/stream-bot/media/detectors.js';
import { defaultConfig } from '../core/stream-bot/overlays/config.js';

/*
 * Wave D overlay plugin (core/stream-bot/media/plugin.js) against a fake overlay service: which pages get a clip, emote rain and
 * bursts from chat and events, GIFs, the word vote, weather and Steam refreshes (with the unlock pop-up), Test frames, and the
 * frames a custom widget's function call becomes. Nothing here talks to Twitch, Steam or Open-Meteo.
 */
function fakeService(overlays) {
    const sent = [];
    const entries = overlays.map((o) => ({ overlay: { profileId: 7, config: defaultConfig(o.type), ...o, config: { ...defaultConfig(o.type), ...(o.config || {}) } }, clients: new Set([{}]) }));
    return {
        sent, entries,
        svc: {
            forProfile: (pid) => entries.filter((e) => e.overlay.profileId === Number(pid) && e.clients.size),
            all: () => entries, sendAll: (e, name, data) => { sent.push({ id: e.overlay.id, name, data }); return 1; },
            invalidate: async () => {}, entry: (id) => entries.find((e) => e.overlay.id === Number(id)) || null,
        },
    };
}
const clip = { id: 'ClipSlug01', title: 'Big win', broadcasterName: 'BrambleByte', creatorName: 'Juniper', durationSec: 22, views: 40, featured: false };

test('the plugin owns the eight Wave D types, hides the Steam ID and coordinates from the page, and plays clips where they are wanted', async () => {
    const f = fakeService([{ id: 1, type: 'clips', config: { shoutouts: true, replays: false } }, { id: 2, type: 'clips', config: { shoutouts: false, replays: true, maxSec: 12 } }, { id: 3, type: 'gif' }]);
    const m = createMediaOverlays({});
    m.plugin.bind(f.svc);
    assert.deepEqual(m.plugin.types, MEDIA_TYPES);
    const cfg = { steamId: '76561198000000001', x: 1 };
    m.plugin.pageConfig({ type: 'steam', config: cfg }, cfg);
    assert.equal(cfg.steamId, undefined);
    assert.equal(cfg.hasSteamId, true);
    const w = { lat: 1, lon: 2, place: 'Here' };
    m.plugin.pageConfig({ type: 'weather', config: w }, w);
    assert.deepEqual(w, { place: 'Here' });

    assert.equal(m.playClip(7, clip, { reason: 'shoutout', line: 'Go follow' }), 1);
    assert.deepEqual(f.sent.map((s) => s.id), [1], 'shoutouts only where shoutouts are on');
    assert.equal(f.sent[0].name, 'ext');
    assert.equal(f.sent[0].data.play.id, 'ClipSlug01');
    assert.equal(f.sent[0].data.play.name, 'BrambleByte');
    assert.equal(f.sent[0].data.play.line, 'Go follow');
    f.sent.length = 0;
    assert.equal(m.playClip(7, clip, { reason: 'replay' }), 1);
    assert.deepEqual(f.sent.map((s) => [s.id, s.data.play.maxSec]), [[2, 12]], 'replays where replays are on, with that player\'s longest time');
    f.sent.length = 0;
    assert.equal(m.playClip(7, clip, { reason: 'manual' }), 2, 'a manual play goes to every player');
    assert.equal(m.playClip(7, clip, { reason: 'manual', overlayId: 2 }), 1);
    assert.equal(m.playClip(8, clip, { reason: 'manual' }), 0, 'another profile has none open');
    assert.equal(m.playClip(7, null), 0);
    f.sent.length = 0;
    assert.equal(m.showGif(7, { id: 'AbCdEf123', src: 'img/giphy/AbCdEf123/200.webp', name: 'Juniper', words: 'cat' }), 1);
    assert.equal(f.sent[0].data.gif.durationSec, 8, 'the overlay\'s own time');
});

test('emote rain: chat emotes fall, a run of one emote bursts, chosen events burst with the emotes chat used lately', async () => {
    let t = 0;
    const f = fakeService([{ id: 5, type: 'emoterain', config: { perMessage: 2, comboCount: 3, comboSec: 5, burstOn: ['raid'], thirdParty: false } }, { id: 6, type: 'emoterain', config: { mode: 'burst', comboCount: 0, platforms: ['kick'] } }]);
    const m = createMediaOverlays({ now: () => t });
    m.plugin.bind(f.svc);
    assert.equal(m.plugin.wantsChat(), true);
    const line = (parts, platform = 'twitch') => ({ kind: 'message', channelId: '900000001', message: { platform, parts } });
    const kappa = { t: 'emote', src: 'img/tw-emote/25', alt: 'Kappa' };
    await m.plugin.onChat(7, line([{ t: 'text', v: 'hi ' }, kappa, kappa, kappa, { t: 'emote', src: 'img/7tv-emote/01ABC', alt: 'catJAM' }, { t: 'emote', src: 'https://evil.example/x.png', alt: 'x' }]));
    assert.deepEqual(f.sent.map((s) => [s.id, Object.keys(s.data)[0]]), [[5, 'rain']], 'the burst-only overlay and the Kick-only one take no Twitch rain');
    assert.deepEqual(f.sent[0].data.rain, ['img/tw-emote/25', 'img/tw-emote/25'], 'two per message; 7TV off here; outside addresses never');
    f.sent.length = 0;
    t += 1000; await m.plugin.onChat(7, line([kappa]));
    t += 1000; await m.plugin.onChat(7, line([kappa]));
    const bursts = f.sent.filter((s) => s.data.burst);
    assert.equal(bursts.length, 1, 'three Kappa lines within five seconds burst once');
    assert.deepEqual(bursts[0].data.burst, { list: ['img/tw-emote/25'], count: 30 });
    f.sent.length = 0;
    m.plugin.onEvent(7, { type: 'raid', platform: 'twitch' });
    m.plugin.onEvent(7, { type: 'follow', platform: 'twitch' });
    m.plugin.onEvent(7, { type: 'raid', platform: 'twitch', test: true });
    assert.deepEqual(f.sent.map((s) => [s.id, s.data.burst.reason]), [[5, 'raid'], [6, 'raid']], 'raids only (both overlays burst on raids), never test events');
    assert.ok(f.sent[0].data.burst.list.includes('img/tw-emote/25'));
    f.sent.length = 0;
    assert.equal(m.burst(7, { names: ['catJAM'], count: 50 }), 2);
    assert.deepEqual(f.sent[0].data.burst, { list: ['img/7tv-emote/01ABC'], count: 50 }, 'named emotes chat used lately');
    assert.deepEqual(m.recentEmotes(7).map((x) => x.name), ['catJAM', 'Kappa'], 'the newest last, each once');
    assert.deepEqual(await m.plugin.initialState({ id: 5, type: 'emoterain', profileId: 7, config: {} }), { recent: ['img/7tv-emote/01ABC', 'img/tw-emote/25'] });
});

test('word vote, weather, Steam: first states, refreshes on the tick, and a pop-up only for achievements unlocked after the page opened', async () => {
    let t = 0;
    const words = createWordVote({ now: () => t });
    const weatherCalls = [];
    const weather = { current: async (cfg) => { weatherCalls.push(cfg.place); return { temp: 5, place: cfg.place }; } };
    let latest = 1000;
    const steam = { progress: async () => ({ game: 'Maple Quest', total: 3, unlocked: latest === 1000 ? 1 : 2, percent: 50, latestAt: latest, recent: [{ id: 'B', name: 'Boss down', at: 2000 }, { id: 'A', name: 'First', at: 1000 }].filter((a) => a.at <= latest) }) };
    const f = fakeService([{ id: 9, type: 'topwords', config: { count: 3 } }, { id: 10, type: 'weather', config: { place: 'London', lat: 1, lon: 2 } }, { id: 11, type: 'steam', config: { steamId: '76561198000000001' } }]);
    const m = createMediaOverlays({ words, weather, steam, now: () => t });
    m.plugin.bind(f.svc);
    words.start(7, { cfg: {} });
    words.add(7, { login: 'a', text: 'cozy' });
    assert.deepEqual((await m.plugin.initialState(f.entries[0].overlay)).words.words, [{ word: 'cozy', count: 1 }]);
    assert.equal(m.pushWords(7), 1);
    assert.equal(f.sent.pop().data.words.open, true);
    assert.deepEqual(await m.plugin.initialState(f.entries[1].overlay), { weather: { temp: 5, place: 'London' } });
    const s0 = await m.plugin.initialState(f.entries[2].overlay);
    assert.equal(s0.steam.unlocked, 1);
    assert.match((await m.plugin.initialState({ id: 12, type: 'steam', profileId: 7, config: { steamId: '' } })).steam.error, /Add your Steam ID/);

    f.sent.length = 0;
    m.plugin.tick();
    await new Promise((r) => setImmediate(r));
    assert.equal(f.sent.length, 0, 'nothing is due straight after the page opened');
    t += 61_000;
    latest = 2000;
    m.plugin.tick();
    await new Promise((r) => setImmediate(r));
    const st = f.sent.find((s) => s.id === 11);
    assert.deepEqual(st.data.unlocked.map((a) => a.name), ['Boss down'], 'only the new one pops up');
    t += 61_000;
    m.plugin.tick();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(f.sent.filter((s) => s.id === 11).pop().data.unlocked, [], 'never twice');
    assert.equal(weatherCalls.length, 1, 'weather waits ten minutes');
    t += 10 * 60_000;
    m.plugin.tick();
    await new Promise((r) => setImmediate(r));
    assert.equal(weatherCalls.length, 2);
});

test('Test frames for every type, and a widget function call reaches only that profile\'s open widget', () => {
    const f = fakeService([{ id: 20, type: 'widget', config: {} }, { id: 21, type: 'clips' }]);
    const m = createMediaOverlays({});
    m.plugin.bind(f.svc);
    for (const t of MEDIA_TYPES) {
        const frame = m.plugin.test({ id: 1, type: t, profileId: 7, config: defaultConfig(t) });
        assert.ok(frame && typeof frame === 'object' && Object.keys(frame).length, `${t} has a Test frame`);
    }
    assert.equal(m.plugin.test({ type: 'clips', config: { shoutoutLine: 'Follow {name}' } }).play.line, 'Follow MapleFan_88');
    assert.equal(m.sendTo(7, 20, 'widget', { cf: 1, kind: 'call', call: { name: 'flash', value: 'hi' } }), 1);
    assert.deepEqual(f.sent.pop(), { id: 20, name: 'ext', data: { cf: 1, kind: 'call', call: { name: 'flash', value: 'hi' } } });
    assert.equal(m.sendTo(7, 21, 'widget', {}), 0, 'a clip player is not a widget');
    assert.equal(m.sendTo(8, 20, 'widget', {}), 0, 'another profile\'s widget');
    assert.equal(m.sendTo(7, 99, 'widget', {}), 0);
    assert.deepEqual(m.tiersFor({ tiers: [{ at: 10, label: 'Ten' }] }, 12), [{ at: 10, label: 'Ten', reached: true }]);
});
