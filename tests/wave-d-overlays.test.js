import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OVERLAY_TYPES, defaultConfig, validateConfig, isOverlayType } from '../core/stream-bot/overlays/config.js';
import { SOCIAL_PLATFORMS, SOCIAL_KEYS, BLOCKED_SOCIALS, WAVE_D_TYPES } from '../core/stream-bot/overlays/types-wave-d.js';
import { createImageProxy } from '../core/stream-bot/overlays/images.js';

/*
 * Wave D overlay settings (core/stream-bot/overlays/types-wave-d.js through config.js): the eight new types, social links (never a Meta
 * platform), goal tiers, the place and Steam checks, and the pictures the overlay pages may load through this server.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

test('the eight Wave D types are overlay types with CertiFried source names, and their defaults validate and round-trip', () => {
    assert.deepEqual(WAVE_D_TYPES, ['clips', 'vods', 'emoterain', 'gif', 'weather', 'steam', 'topwords', 'socials']);
    for (const t of WAVE_D_TYPES) {
        assert.ok(isOverlayType(t), t);
        const def = OVERLAY_TYPES.find((x) => x.type === t);
        assert.match(def.sourceName, /^CertiFried /);
        assert.ok(def.description.length > 20);
        assert.ok(t.length <= 16, 'fits stream_bot_overlays.type VARCHAR(16)');
        const v = validateConfig(t, defaultConfig(t));
        assert.equal(v.ok, true, `${t}: ${v.errors}`);
        assert.deepEqual(v.value, defaultConfig(t), `${t} round-trips`);
    }
    assert.equal(OVERLAY_TYPES.find((x) => x.type === 'clips').audio, true, 'clips have sound');
});

test('social links: platforms from the list only, never Facebook, Instagram, Threads or WhatsApp; empty rows dropped; at most 12', () => {
    for (const meta of ['facebook', 'instagram', 'threads', 'whatsapp', 'messenger']) {
        assert.ok(BLOCKED_SOCIALS.includes(meta));
        assert.ok(!SOCIAL_KEYS.includes(meta), `${meta} is not offered`);
        const v = validateConfig('socials', { items: [{ platform: meta, handle: '@maple' }] });
        assert.equal(v.ok, false);
        assert.match(v.errors[0], /not offered \(CertiFried supports no Meta platforms\)/);
        assert.deepEqual(v.value.items, []);
    }
    assert.ok(!SOCIAL_KEYS.includes('tiktok'), 'TikTok only if the owner asks for it');
    const ok = validateConfig('socials', { items: { 0: { platform: 'x', handle: ' @MapleHollow ' }, 1: { platform: '', handle: '' }, 2: { platform: 'bluesky', handle: 'maple.bsky.social' }, 3: { platform: 'kick', handle: '' } },
        mode: 'rotate', iconColor: 'text', iconSize: 500, shadowColor: 'red' });
    assert.equal(ok.ok, true, ok.errors.join(' '));
    assert.deepEqual(ok.value.items, [{ platform: 'x', handle: '@MapleHollow' }, { platform: 'bluesky', handle: 'maple.bsky.social' }], 'numbered form rows become a list; empty ones go');
    assert.equal(ok.value.mode, 'rotate');
    assert.equal(ok.value.iconSize, 96);
    assert.equal(ok.value.shadowColor, '#000000', 'a bad colour keeps the default');
    const odd = validateConfig('socials', { items: [{ platform: 'myspace', handle: 'x' }] });
    assert.match(odd.errors[0], /"myspace" is not one of the platforms offered/);
    const many = validateConfig('socials', { items: Array.from({ length: 14 }, (_, i) => ({ platform: 'website', handle: `site${i}.example` })) });
    assert.equal(many.value.items.length, 12);
    assert.match(many.errors[0], /at most 12/);
    for (const k of SOCIAL_KEYS) assert.match(SOCIAL_PLATFORMS[k].color, /^#[0-9a-f]{6}$/);
    const js = read('dashboard/public/js/stream-bot-overlay-media.js');
    for (const k of SOCIAL_KEYS) assert.match(js, new RegExp(`\\n\\s+${k}: 'M`), `an icon for ${k}`);
    assert.doesNotMatch(js, /facebook|instagram|threads|whatsapp/i, 'no Meta icons shipped');
});

test('goal tiers: sorted, above 0 and at most the target, no two at the same amount, only the streamer\'s automations, at most 10', () => {
    const v = validateConfig('goal', { target: 100, tiers: [{ at: 75, label: 'Three quarters', automationId: '41' }, { at: 25, label: 'Quarter', automationId: '' }, { at: '', label: '', automationId: '' }] }, { automationIds: new Set([41]) });
    assert.equal(v.ok, true, v.errors.join(' '));
    assert.deepEqual(v.value.tiers, [{ at: 25, label: 'Quarter', automationId: '' }, { at: 75, label: 'Three quarters', automationId: 41 }]);
    const bad = validateConfig('goal', { target: 100, tiers: [{ at: 150 }, { at: 0, label: 'Zero' }, { at: 50 }, { at: 50 }, { at: 60, automationId: 99 }] }, { automationIds: new Set([41]) });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => /150 is above the goal's target \(100\)/.test(e)));
    assert.ok(bad.errors.some((e) => /amount above 0/.test(e)));
    assert.ok(bad.errors.some((e) => /two tiers are at 50/.test(e)));
    assert.ok(bad.errors.some((e) => /automation that no longer exists/.test(e)));
    const ten = validateConfig('goal', { target: 1000, tiers: Array.from({ length: 12 }, (_, i) => ({ at: (i + 1) * 10 })) });
    assert.equal(ten.value.tiers.length, 10);
    assert.match(ten.errors[0], /at most 10/);
    assert.deepEqual(validateConfig('goal', { target: 100 }).value.tiers, [], 'goals saved before Wave D keep working');
});

test('weather needs a place picked from the list; Steam takes a 17-digit ID, a profile name or a profile address; the clip player is clamped', () => {
    const noPos = validateConfig('weather', { place: 'Springfield' });
    assert.equal(noPos.ok, false);
    assert.match(noPos.errors[0], /use "Find"/);
    const good = validateConfig('weather', { place: 'Springfield, Missouri', lat: '37.215333', lon: -93.29824, timeZone: 'America/Chicago', units: 'imperial' });
    assert.equal(good.ok, true, good.errors.join(' '));
    assert.deepEqual([good.value.lat, good.value.lon, good.value.units], [37.2153, -93.2982, 'imperial']);
    assert.equal(validateConfig('weather', { place: 'x', lat: 95, lon: 0 }).ok, false, 'latitude out of range');
    assert.match(validateConfig('weather', { place: 'x', lat: 1, lon: 1, timeZone: 'Mars/Base' }).errors[0], /not a time zone/);

    assert.equal(validateConfig('steam', { steamId: '76561198000000001' }).value.steamId, '76561198000000001');
    assert.equal(validateConfig('steam', { steamId: 'https://steamcommunity.com/id/maplehollow/' }).value.steamId, 'maplehollow');
    assert.equal(validateConfig('steam', { steamId: 'https://steamcommunity.com/profiles/76561198000000001' }).value.steamId, '76561198000000001');
    assert.match(validateConfig('steam', { steamId: 'not valid!!' }).errors[0], /Steam ID/);
    assert.match(validateConfig('steam', { appId: 'terraria' }).errors[0], /store address/);

    const c = validateConfig('clips', { maxSec: 999, width: 5, rotationSource: 'nope', rotationDays: -4, shoutoutLine: 'Follow {name}\u0007' }).value;
    assert.deepEqual([c.maxSec, c.width, c.rotationSource, c.rotationDays, c.shoutoutLine], [60, 400, 'top', 0, 'Follow {name}']);
    const e = validateConfig('emoterain', { platforms: [], burstOn: ['raid', 'evil'], mode: 'burst', comboCount: 1 });
    assert.match(e.errors[0], /at least one platform/);
    assert.deepEqual(e.value.burstOn, ['raid']);
    assert.equal(e.value.comboCount, 1, 'below 2 means off');
});

test('pictures: GIFs and Steam icons only from GIPHY and Steam hosts, each overlay type only its own kinds, and the clip pages may frame only Twitch players', async () => {
    const hits = [];
    const fetchImpl = async (url) => {
        hits.push(url);
        const big = url.includes('200.gif');
        return { ok: true, url, headers: new Map([['content-type', url.includes('webp') ? 'image/webp' : url.includes('.gif') ? 'image/gif' : 'image/jpeg'], ['content-length', big ? String(3 * 1024 * 1024) : '100']]), arrayBuffer: async () => new Uint8Array(big ? 3 * 1024 * 1024 : 100).buffer };
    };
    fetchImpl.headers = null;
    const img = createImageProxy({ fetchImpl });
    const fix = (h) => ({ get: (k) => h.get(k) });
    const wrapped = createImageProxy({ fetchImpl: async (u) => { const r = await fetchImpl(u); return { ...r, headers: fix(r.headers) }; } });
    assert.ok(await wrapped.get('giphy', ['AbCdEf123', '200.webp']));
    assert.equal(hits.pop(), 'https://media.giphy.com/media/AbCdEf123/200.webp');
    assert.ok(await wrapped.get('giphy', ['AbCdEf123', '200.gif']), 'a GIF up to 4 MB');
    assert.equal(await wrapped.get('giphy', ['AbCdEf123', '../../x']), null);
    assert.equal(await wrapped.get('giphy', ['bad!', '200.webp']), null);
    assert.ok(await wrapped.get('steam-ach', ['440', '0123456789abcdef0123456789abcdef01234567.jpg']));
    assert.equal(hits.pop(), 'https://cdn.akamai.steamstatic.com/steamcommunity/public/images/apps/440/0123456789abcdef0123456789abcdef01234567.jpg');
    assert.equal(await wrapped.get('steam-ach', ['440', 'evil.png']), null);
    assert.ok(img);

    const route = read('dashboard/routes/stream-bot-overlays.js');
    assert.match(route, /emoterain: \['tw-emote', 'kick-emote', '7tv-emote', 'bttv-emote', 'ffz-emote'\]/);
    assert.match(route, /gif: \['giphy'\], steam: \['steam-ach'\]/);
    assert.match(route, /TWITCH_PLAYERS = 'https:\/\/clips\.twitch\.tv https:\/\/player\.twitch\.tv'/);
    assert.match(route, /else if \(t === 'clips' \|\| t === 'vods'\) allowSelfFrames\(res, TWITCH_PLAYERS\)/);
    const page = read('dashboard/views/stream-bot/overlay.ejs');
    assert.match(page, /stream-bot-overlay-media\.js/);
    const js = read('dashboard/public/js/stream-bot-overlay-media.js');
    assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|document\.write|eval\(/, 'text and elements only');
    const hosts = [...new Set([...js.matchAll(/https?:\/\/([a-z0-9.-]+)/g)].map((m) => m[1]))].sort();
    assert.deepEqual(hosts, ['clips.twitch.tv', 'player.twitch.tv', 'www.w3.org'], 'only Twitch\'s own players (and the SVG namespace)');
    const css = read('dashboard/public/css/stream-bot-overlay-media.css');
    assert.doesNotMatch(css, /@import|url\(/);
    const server = read('dashboard/server.js');
    for (const t of WAVE_D_TYPES) assert.ok(server.includes(`'/stream/bot/overlay/${t}/',`), `CSRF exemption for ${t}`);
});
