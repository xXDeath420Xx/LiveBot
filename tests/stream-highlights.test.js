import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { lineSignals, foldToken, minuteOf } from '../core/highlights/signals.js';
import { rankMoments, chatPoints, eventPoints, twitchTime, clockTime, parseTwitchDuration } from '../core/highlights/rank.js';
import { createHighlightService } from '../core/highlights/service.js';
import { createHighlightTwitch, CLIP_SCOPE } from '../core/highlights/twitch.js';
import { createHighlightWorkerApi, cleanPeaks } from '../core/highlights/worker-api.js';
import { STREAM_BOT_SCOPES, REAPPROVE, FORBIDDEN_SCOPES } from '../core/stream-bot/scopes.js';

/*
 * Stream highlights (core/highlights): chat signals, ranking, the service's stream lifecycle with fake stores (no database),
 * the two Helix calls with a fake fetch, and the PC job API over loopback. Also: chat text and chatter ids never reach the
 * store, other people's profiles are off by default and the owner's on, Kick never offers a clip, a clip survives re-ranking.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T0 = Date.UTC(2026, 10, 21, 18, 0, 0);
const OWNER = '111111111111111111';

test('signals: laughing, hype, emotes, Kick emote codes, clip requests and capitals', () => {
    assert.equal(lineSignals('KEKW KEKW lmaooo').laugh, 1);
    assert.ok(lineSignals('KEKW KEKW lmaooo').emotes >= 2);
    assert.equal(lineSignals('hahahaha').laugh, 1);
    assert.equal(lineSignals('POGGERS lets gooo').hype, 1);
    assert.equal(lineSignals('WWWW').hype, 1);
    assert.equal(lineSignals('[emote:37226:KEKW] [emote:1:catJAM]', 'kick').emotes >= 2, true);
    assert.equal(lineSignals('[emote:37226:KEKW]', 'kick').laugh, 1);
    assert.equal(lineSignals('clip it!!').clip, 1);
    assert.equal(lineSignals('!clip').clip, 1);
    assert.equal(lineSignals('WHAT WAS THAT OMG').caps, 1);
    assert.equal(lineSignals('hello there friend').laugh + lineSignals('hello there friend').hype + lineSignals('hello there friend').clip, 0);
    assert.equal(foldToken('LOOOOOL'), 'lol');
    assert.equal(minuteOf(T0 + 59_999), T0);
});

function streamMinutes({ spikeAt = 30, laughAt = 30 } = {}) {
    const out = [];
    for (let i = 0; i < 90; i++) {
        const spike = i === spikeAt;
        out.push({ minute: new Date(T0 + i * 60_000), lines: spike ? 60 : 10 + (i % 3), chatters: 8, emotes: spike ? 80 : 2, laugh: i === laughAt ? 40 : 1, hype: 0, caps: 0, clip: spike ? 4 : 0, topRepeat: spike ? 35 : 2 });
    }
    return out;
}

test('rank: a chat spike with laughing and clip requests becomes the top moment, before its minute', () => {
    const moments = rankMoments({ startedAt: T0, endedAt: T0 + 90 * 60_000, minutes: streamMinutes() });
    assert.ok(moments.length >= 1);
    const top = moments[0];
    assert.equal(top.offsetS, 30 * 60 + 10);   // the minute's middle minus the 20 s chat lead
    const kinds = top.reasons.map((r) => r.kind);
    for (const k of ['chat', 'laugh', 'emotes', 'clip']) assert.ok(kinds.includes(k), k);
    for (const r of top.reasons) assert.ok(!/maplefan|KEKW/i.test(r.label), 'no chat text or names in reasons');
});

test('rank: raids, gift subs, tips and audio peaks; clustering and the two-minute gap', () => {
    const events = [
        { type: 'raid', at: new Date(T0 + 10 * 60_000), amount: 120, metadata: { viewers: 120 } },
        { type: 'gift_sub', at: new Date(T0 + 50 * 60_000), amount: 20, metadata: { count: 20 } },
        { type: 'tip', at: new Date(T0 + 70 * 60_000), amount: 25, currency: 'USD', metadata: {} },
        { type: 'tip', at: new Date(T0 + 71 * 60_000), amount: 2, currency: 'USD', metadata: {} },   // too small
        { type: 'sub', at: new Date(T0 + 80 * 60_000), metadata: { isGift: true } },                  // a gifted sub: counted in the gift
    ];
    const audio = [{ at: new Date(T0 + 50 * 60_000 + 30_000), kind: 'laugh', score: 0.9 }, { at: new Date(T0 + 51 * 60_000), kind: 'nonsense', score: 1 }];
    const m = rankMoments({ startedAt: T0, endedAt: T0 + 90 * 60_000, minutes: [], events, audio });
    const labels = m.map((x) => x.reasons.map((r) => r.label).join('|'));
    assert.ok(labels.some((l) => l.includes('Raid (120 viewers)')));
    assert.ok(labels.some((l) => l.includes('20 gift subs') && l.includes('Laughter on stream')), 'gift subs and laughter 30 s apart are one moment');
    assert.ok(labels.some((l) => l.includes('Tip of 25 USD')));
    assert.ok(!labels.some((l) => l.includes('2 USD')));
    assert.equal(m.length, 3);
    const gifts = m.find((x) => x.reasons.some((r) => r.kind === 'subs'));
    assert.equal(gifts.offsetS, 50 * 60, 'the strongest exact source (the gift subs, not a chat minute) places the moment');
    assert.equal(eventPoints([{ type: 'raid', at: T0 - 3600_000, amount: 5 }], { startMs: T0, endMs: T0 + 60_000 }).length, 0, 'outside the stream');
    assert.equal(chatPoints([{ minute: T0, lines: 2 }], { startMs: T0, endMs: T0 + 60_000 }).length, 0, 'tiny minutes ignored');
});

test('rank: times and Twitch durations', () => {
    assert.equal(twitchTime(3725), '1h2m5s');
    assert.equal(twitchTime(65), '1m5s');
    assert.equal(twitchTime(5), '5s');
    assert.equal(clockTime(3725), '1:02:05');
    assert.equal(clockTime(65), '1:05');
    assert.equal(parseTwitchDuration('3h12m5s'), 11525);
    assert.equal(parseTwitchDuration('3m21s'), 201);
    assert.equal(parseTwitchDuration('bogus'), null);
});

function fakeStores({ owner = OWNER } = {}) {
    const profiles = new Map([[1, { id: 1, ownerDiscordId: owner, settings: {} }], [2, { id: 2, ownerDiscordId: '222222222222222222', settings: {} }]]);
    const minutes = [];
    const streams = new Map();
    let moments = [];
    let nextId = 1;
    let nextMoment = 1;
    const events = [];
    const sbStore = {
        async getProfile(id) { return profiles.get(Number(id)) || null; },
        async setSettingsKey(id, key, value) { profiles.get(Number(id)).settings[key] = value; },
        async listChannels(id) { return id === 1 ? [{ platform: 'twitch', platform_user_id: '9001', login: 'mapleowner' }, { platform: 'kick', platform_user_id: '77', login: 'maplekick' }] : []; },
    };
    const store = {
        minutes, streams, events, get moments() { return moments; },
        async available() { return true; },
        async addMinute(m) { minutes.push(m); },
        async minutesFor(pid, platform, ch, from, to) { return minutes.filter((m) => m.profileId === pid && m.platform === platform && m.channelId === ch && m.minute >= +from && m.minute <= +to).map((m) => ({ ...m, minute: new Date(m.minute) })); },
        async lastMinute(pid, platform, ch) {
            const ms = minutes.filter((m) => m.profileId === pid && m.platform === platform && m.channelId === ch).map((m) => +m.minute);
            return ms.length ? new Date(Math.max(...ms)) : null;
        },
        async openStream(s) {
            const key = `${s.profileId}:${s.platform}:${s.channelId}`;
            for (const v of streams.values()) if (v.openKey === key) return v;
            const row = { id: nextId++, ...s, startedAt: new Date(s.startedAt), endedAt: null, state: 'live', openKey: key, audioState: 'none', audioPeaks: [], audioAttempts: 0 };
            streams.set(row.id, row);
            return row;
        },
        async openStreamFor(pid, platform, ch) { for (const v of streams.values()) if (v.openKey === `${pid}:${platform}:${ch}`) return v; return null; },
        async closeStream(id, { endedAt, rankAfter }) { Object.assign(streams.get(id), { endedAt, rankAfter, state: 'ended', openKey: null }); },
        async openStreams() { return [...streams.values()].filter((s) => s.state === 'live'); },
        async dueForRanking(now) { return [...streams.values()].filter((s) => s.state === 'ended' && s.rankAfter <= now); },
        async streamById(id) { return streams.get(Number(id)) || null; },
        async listStreams(pid) { return [...streams.values()].filter((s) => s.profileId === pid).reverse(); },
        async updateStream(id, patch) { Object.assign(streams.get(id), patch); },
        async expiredAudioLeases() { return []; },
        async nextAudioJob() { return [...streams.values()].find((s) => s.audioState === 'queued') || null; },
        async leaseAudio(id, { tokenHash, until }) { const s = streams.get(id); if (s.audioState !== 'queued') return false; Object.assign(s, { audioState: 'leased', audioLeaseHash: tokenHash, audioLeasedUntil: until }); return true; },
        async momentsFor(ref) { return moments.filter((m) => m.streamRef === ref).sort((a, b) => a.rank - b.rank); },
        async momentById(pid, id) { return moments.find((m) => m.id === id && m.profileId === pid) || null; },
        async replaceMoments(ref, pid, list) { moments = moments.filter((m) => m.streamRef !== ref).concat(list.map((m, i) => ({ ...m, id: nextMoment++, streamRef: ref, profileId: pid, rank: i + 1 }))); },
        async setClip(pid, id, c) { Object.assign(moments.find((m) => m.id === id), c); },
        async eventsBetween() { return events; },
    };
    return { sbStore, store, profiles };
}

function chat(text, { at, user = 'u1', platform = 'twitch', channel = '9001' } = {}) {
    return { platform, type: 'chat', channelId: channel, user: { id: user, login: `login_${user}`, name: user }, message: text, metadata: {}, occurredAt: new Date(at).toISOString() };
}

test('service: off by default for other profiles, on by default for the owner; the switch is stored per profile', async () => {
    const { sbStore, store, profiles } = fakeStores();
    const svc = createHighlightService({ store, sbStore, ownerId: OWNER, now: () => T0 });
    assert.equal(svc.settingsFor(profiles.get(1)).enabled, true);
    assert.equal(svc.settingsFor(profiles.get(1)).audio, true);
    assert.equal(svc.settingsFor(profiles.get(2)).enabled, false);
    assert.equal(svc.settingsFor(profiles.get(2)).audio, false);
    await svc.onEvent(2, chat('KEKW', { at: T0 }));
    svc.flush(true);
    assert.equal(store.minutes.length, 0, 'an opted-out profile records nothing');
    await svc.setEnabled(profiles.get(2), true, '222222222222222222');
    assert.equal(svc.settingsFor(profiles.get(2)).enabled, true);
    assert.equal(svc.settingsFor(profiles.get(2)).audio, false, 'the PC audio check is only for the owner');
    await svc.setEnabled(profiles.get(1), false, OWNER);
    assert.equal(svc.settingsFor(profiles.get(1)).enabled, false, 'the owner can switch it off');
});

test('service: chat is counted per minute; no text and no chatter ids are written', async () => {
    const { sbStore, store } = fakeStores();
    let now = T0;
    const svc = createHighlightService({ store, sbStore, ownerId: OWNER, now: () => now });
    for (let i = 0; i < 12; i++) await svc.onEvent(1, chat(i % 2 ? 'KEKW lmao' : 'clip it', { at: T0 + i * 1000, user: `u${i % 4}` }));
    await svc.onEvent(1, chat('next minute', { at: T0 + 61_000 }));
    now = T0 + 121_000;
    svc.flush();
    assert.equal(store.minutes.length, 2);
    const m = store.minutes[0];
    assert.deepEqual(Object.keys(m).sort(), ['caps', 'channelId', 'chatters', 'clip', 'emotes', 'hype', 'laugh', 'lines', 'minute', 'platform', 'profileId', 'topRepeat'].sort());
    assert.equal(m.lines, 12); assert.equal(m.chatters, 4); assert.equal(m.laugh, 6); assert.equal(m.clip, 6); assert.equal(m.topRepeat, 6);
    const blob = JSON.stringify(store.minutes);
    assert.ok(!/KEKW|lmao|clip it|u0|login_/.test(blob), 'nothing typed and no ids');
    // Test events and YouTube are ignored.
    await svc.onEvent(1, { ...chat('x', { at: now }), test: true });
    await svc.onEvent(1, { ...chat('x', { at: now }), platform: 'youtube' });
    svc.flush(true);
    assert.equal(store.minutes.length, 2);
});

test('service: online → offline → ranked; ready push once; audio queued for the owner; links and clip', async () => {
    const { sbStore, store } = fakeStores();
    let now = T0;
    const pushes = [];
    const clipCalls = [];
    const twitch = {
        async findVod(pid, q) { assert.equal(q.userId, '9001'); return { id: '2612345678', url: 'https://www.twitch.tv/videos/2612345678', createdAt: new Date(T0 + 5000), durationS: 5400 }; },
        async clipFromVod(pid, a) { clipCalls.push(a); return { id: 'BraveClip-1', url: 'https://clips.twitch.tv/BraveClip-1', editUrl: 'https://dashboard.twitch.tv/u/mapleowner/content/clips/edit/BraveClip-1' }; },
    };
    const svc = createHighlightService({ store, sbStore, twitch, notify: async (u, p) => { pushes.push([u, p]); }, ownerId: OWNER, now: () => now });
    await svc.onEvent(1, { platform: 'twitch', type: 'stream.online', channelId: '9001', metadata: { streamId: '555' }, occurredAt: new Date(T0).toISOString() });
    for (let i = 0; i < 90; i++) {
        const busy = i === 40;
        for (let k = 0; k < (busy ? 50 : 8); k++) await svc.onEvent(1, chat(busy ? 'KEKW KEKW' : 'hello', { at: T0 + i * 60_000 + k * 500, user: `u${k}` }));
    }
    now = T0 + 90 * 60_000;
    await svc.onEvent(1, { platform: 'twitch', type: 'stream.offline', channelId: '9001', metadata: {}, occurredAt: new Date(now).toISOString() });
    const s = [...store.streams.values()][0];
    assert.equal(s.state, 'ended');
    assert.equal(s.streamId, '555');
    assert.equal(s.channelLogin, 'mapleowner');
    now += 11 * 60_000;
    await svc.tick();
    assert.equal(s.state, 'ranked');
    assert.equal(s.vodId, '2612345678');
    assert.equal(s.audioState, 'queued', 'the owner gets the PC audio check');
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0][0], OWNER);
    assert.match(pushes[0][1].url, /^\/stream\/bot\/highlights\?stream=\d+$/);
    assert.ok(!/KEKW|hello/.test(JSON.stringify(pushes)), 'no chat in the push');
    await svc.rankStream(s.id);
    assert.equal(pushes.length, 1, 'ready is said once');

    const page = await svc.page({ id: 1, ownerDiscordId: OWNER, settings: {} }, { streamId: s.id });
    assert.ok(page.moments.length >= 1);
    const top = page.moments[0];
    assert.match(top.watchUrl, /^https:\/\/www\.twitch\.tv\/videos\/2612345678\?t=\d+h?\d*m?\d+s$/);
    assert.equal(top.canClip, true);
    const r = await svc.createClip({ id: 1 }, top.id);
    assert.equal(r.clipUrl, 'https://clips.twitch.tv/BraveClip-1');
    assert.equal(clipCalls[0].vodId, '2612345678');
    assert.equal(clipCalls[0].durationS, 30);
    assert.equal(clipCalls[0].vodOffsetS, Math.round((top.at - (T0 + 5000)) / 1000) + 15, 'the clip ends 15 s after the moment');
    assert.equal((await svc.createClip({ id: 1 }, top.id)).existing, true);
    await assert.rejects(svc.createClip({ id: 2 }, top.id), (e) => e.status === 404, 'another profile cannot clip it');

    // Re-ranking (for example with the audio result) keeps the clip.
    await svc.applyAudio(s.id, { source: 'local_recording', peaks: [{ at: new Date(T0 + 70 * 60_000).toISOString(), kind: 'shout', score: 0.8 }] });
    assert.equal(s.audioState, 'done');
    const after = await svc.page({ id: 1, ownerDiscordId: OWNER, settings: {} }, { streamId: s.id });
    assert.ok(after.moments.some((m) => m.clipUrl === 'https://clips.twitch.tv/BraveClip-1'));
    assert.ok(after.moments.some((m) => m.reasons.some((x) => x.kind === 'audio_shout')));
});

test('service: Kick gets timestamp links only; a missed offline closes after three quiet hours; restart recovery', async () => {
    const { sbStore, store } = fakeStores();
    let now = T0;
    const svc = createHighlightService({ store, sbStore, ownerId: OWNER, now: () => now });
    await svc.onEvent(1, { platform: 'kick', type: 'stream.online', channelId: '77', metadata: {}, occurredAt: new Date(T0).toISOString() });
    for (let i = 0; i < 30; i++) for (let k = 0; k < (i === 10 ? 40 : 6); k++) await svc.onEvent(1, chat(i === 10 ? '[emote:1:KEKW] lol' : 'hi', { at: T0 + i * 60_000 + k * 900, platform: 'kick', channel: '77', user: `k${k}` }));
    now = T0 + 4 * 3600_000;
    await svc.tick();   // closes (stale) …
    await svc.tick();   // … and ranks
    const s = [...store.streams.values()][0];
    assert.equal(s.state, 'ranked');
    const page = await svc.page({ id: 1, ownerDiscordId: OWNER, settings: {} }, { streamId: s.id });
    assert.ok(page.moments.length >= 1);
    assert.equal(page.moments[0].watchUrl, 'https://kick.com/maplekick/videos');
    assert.equal(page.moments[0].canClip, false);
    await assert.rejects(svc.createClip({ id: 1 }, page.moments[0].id), (e) => e.status === 400 && /Kick has no clip API/.test(e.message));

    // The bot restarted mid-stream (no online seen): the offline opens the broadcast from the first chat minute.
    const b = fakeStores();
    let n2 = T0;
    const svc2 = createHighlightService({ store: b.store, sbStore: b.sbStore, ownerId: OWNER, now: () => n2 });
    for (let i = 0; i < 20; i++) { n2 = T0 + i * 60_000; await svc2.onEvent(1, chat('hey', { at: n2 })); }
    n2 = T0 + 21 * 60_000;
    svc2.flush(true);
    await svc2.onEvent(1, { platform: 'twitch', type: 'stream.offline', channelId: '9001', metadata: {}, occurredAt: new Date(n2).toISOString() });
    const rec = [...b.store.streams.values()][0];
    assert.ok(rec, 'recovered');
    assert.equal(+rec.startedAt, T0);
    assert.equal(rec.state, 'ended');
});

test('service: clip errors explain the missing Twitch permission', async () => {
    const { sbStore, store } = fakeStores();
    const twitch = {
        async findVod() { return { id: '1', url: 'u', createdAt: new Date(T0), durationS: 600 }; },
        async clipFromVod() { throw Object.assign(new Error('The Stream bot grant does not include channel:manage:clips.'), { status: 403, code: 'missing_scope' }); },
    };
    const svc = createHighlightService({ store, sbStore, twitch, ownerId: OWNER, now: () => T0 + 3600_000 });
    const s = await store.openStream({ profileId: 1, platform: 'twitch', channelId: '9001', channelLogin: 'mapleowner', startedAt: new Date(T0) });
    await store.closeStream(s.id, { endedAt: new Date(T0 + 1800_000), rankAfter: new Date(T0) });
    store.events.push({ type: 'raid', at: new Date(T0 + 600_000), amount: 50, metadata: { viewers: 50 } });
    await svc.rankStream(s.id);
    const m = store.moments[0];
    await assert.rejects(svc.createClip({ id: 1 }, m.id), (e) => e.status === 403 && /Re-approve Twitch on Connections/.test(e.message) && e.message.includes(CLIP_SCOPE));
});

test('twitch: Get Videos matches the stream id; Create Clip From VOD sends the documented query', async () => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url: String(url), method: init.method || 'GET', auth: init.headers?.Authorization });
        const u = new URL(String(url));
        if (u.pathname === '/helix/videos') return { ok: true, status: 200, json: async () => ({ data: [
            { id: '1', stream_id: '999', created_at: new Date(T0 - 86400_000).toISOString(), duration: '1h0m0s', url: 'https://www.twitch.tv/videos/1' },
            { id: '2', stream_id: '555', created_at: new Date(T0 + 4000).toISOString(), duration: '3h2m1s', url: 'https://www.twitch.tv/videos/2' },
        ] }) };
        if (u.pathname === '/helix/videos/clips') return { ok: true, status: 202, json: async () => ({ data: [{ id: 'AwkwardClip', edit_url: 'https://dashboard.twitch.tv/x/edit' }] }) };
        return { ok: false, status: 404, json: async () => ({ message: 'no' }) };
    };
    const auth = { async token(pid, { need = [] } = {}) {
        if (need.includes(CLIP_SCOPE) && pid === 2) throw Object.assign(new Error('missing'), { code: 'missing_scope' });
        return { token: 'user-token', userId: '9001', login: 'mapleowner', scopes: [CLIP_SCOPE] };
    } };
    const tw = createHighlightTwitch({ auth, fetchImpl, clientId: 'cid', clientSecret: 'secret' });
    const v = await tw.findVod(1, { userId: '9001', streamId: '555', startedAt: new Date(T0) });
    assert.equal(v.id, '2'); assert.equal(v.durationS, 10921);
    const c = await tw.clipFromVod(1, { vodId: '2', vodOffsetS: 12, durationS: 30, title: 'Highlight at 0:12' });
    assert.equal(c.url, 'https://clips.twitch.tv/AwkwardClip');
    const q = new URL(calls.at(-1).url).searchParams;
    assert.equal(calls.at(-1).method, 'POST');
    assert.equal(q.get('editor_id'), '9001'); assert.equal(q.get('broadcaster_id'), '9001'); assert.equal(q.get('vod_id'), '2');
    assert.equal(q.get('vod_offset'), '30', 'vod_offset is at least the duration');
    assert.equal(q.get('duration'), '30');
    await assert.rejects(tw.clipFromVod(2, { vodId: '2', vodOffsetS: 100 }), (e) => e.status === 403 && e.code === 'missing_scope');
    await assert.rejects(tw.clipFromVod(1, { vodId: 'abc', vodOffsetS: 100 }), (e) => e.code === 'no_vod');
    assert.ok(!calls.some((x) => /gql|usher|\.m3u8/.test(x.url)), 'no private GQL, no video download');
});

test('scopes: channel:manage:clips is requested and listed as a re-approval; nothing forbidden', () => {
    assert.ok(STREAM_BOT_SCOPES.includes(CLIP_SCOPE));
    assert.ok(REAPPROVE.some((r) => r.scope === CLIP_SCOPE));
    for (const f of FORBIDDEN_SCOPES) assert.ok(!STREAM_BOT_SCOPES.includes(f));
});

function req(port, method, p, { token, lease, body } = {}) {
    return new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(lease ? { 'X-Lease-Token': lease } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
            let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve({ status: res.statusCode, body: s ? JSON.parse(s) : null }));
        });
        r.on('error', reject);
        if (data) r.write(data);
        r.end();
    });
}

test('worker API: bearer token, owner-live refusal, lease, result (peaks cleaned) and fail', async () => {
    const { sbStore, store } = fakeStores();
    const svc = createHighlightService({ store, sbStore, ownerId: OWNER, now: () => T0 + 7200_000 });
    const s = await store.openStream({ profileId: 1, platform: 'twitch', channelId: '9001', startedAt: new Date(T0) });
    await store.closeStream(s.id, { endedAt: new Date(T0 + 3600_000), rankAfter: new Date(T0) });
    await store.updateStream(s.id, { audioState: 'queued' });
    let live = true;
    const token = 'x'.repeat(48);
    const api = createHighlightWorkerApi({ service: svc, store, ownerLive: async () => live, token, now: () => T0 + 7200_000 });
    const server = api.app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    try {
        assert.equal((await req(port, 'POST', '/v1/lease', { body: {} })).status, 401);
        assert.equal((await req(port, 'POST', '/v1/lease', { token: 'y'.repeat(48), body: {} })).status, 401);
        assert.equal((await req(port, 'POST', '/v1/lease', { token, body: {} })).body.refusal, 'owner_live');
        live = false;
        const l = await req(port, 'POST', '/v1/lease', { token, body: { worker_id: 'pc' } });
        assert.equal(l.body.job.job_id, s.id);
        assert.equal(l.body.job.started_at, new Date(T0).toISOString());
        assert.equal((await req(port, 'POST', `/v1/jobs/${s.id}/result`, { token, lease: 'wrong', body: { source: 'none' } })).status, 404);
        const peaks = [{ at: new Date(T0 + 600_000).toISOString(), kind: 'laugh', score: 0.9 }, { at: new Date(T0 - 7200_000).toISOString(), kind: 'laugh', score: 1 }, { at: new Date(T0 + 700_000).toISOString(), kind: 'nope', score: 1 }];
        const r = await req(port, 'POST', `/v1/jobs/${s.id}/result`, { token, lease: l.body.job.lease_token, body: { source: 'local_recording', peaks } });
        assert.equal(r.status, 200); assert.equal(r.body.peaks, 1);
        assert.equal(s.audioState, 'done');
        assert.equal((await req(port, 'POST', `/v1/jobs/${s.id}/result`, { token, lease: l.body.job.lease_token, body: { source: 'none' } })).status, 404, 'the lease is used up');
    } finally { server.close(); }
    assert.equal(cleanPeaks(Array.from({ length: 900 }, () => ({ at: new Date(T0 + 1000).toISOString(), kind: 'loud', score: 0.5 })), { startedAt: T0, endedAt: T0 + 60_000 }).length, 400);
});

test('page, script and migration: templates compile, the worker script parses, no message text column', () => {
    for (const f of ['dashboard/views/stream-bot/highlights.ejs', 'dashboard/views/settings-notifications.ejs']) {
        assert.doesNotThrow(() => ejs.compile(fs.readFileSync(path.join(root, f), 'utf8'), { filename: path.join(root, f) }), f);
    }
    for (const f of ['dashboard/public/sw.js', 'dashboard/public/js/pwa.js', 'dashboard/public/js/push-settings.js', 'dashboard/public/js/sb-highlights.js']) {
        assert.doesNotThrow(() => new vm.Script(fs.readFileSync(path.join(root, f), 'utf8'), { filename: f }), f);
    }
    const mig = fs.readFileSync(path.join(root, 'migrations/485_highlights_push.js'), 'utf8');
    assert.ok(!/message_text|chatter_id|chatter_login/.test(mig));
    const tabs = fs.readFileSync(path.join(root, 'dashboard/views/stream-bot/_tabs.ejs'), 'utf8');
    assert.ok(tabs.includes("'/stream/bot/highlights'"), 'Highlights tab');
});
