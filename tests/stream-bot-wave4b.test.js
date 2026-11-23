import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import ejs from 'ejs';
import { validateConfig, defaultConfig, OVERLAY_TYPES, withDefaults } from '../core/stream-bot/overlays/config.js';
import { looksFor } from '../core/stream-bot/overlays/gallery.js';
import { parseWidgetFields, widgetBytes, WIDGET_CODE_LIMITS, LB_METRICS } from '../core/stream-bot/overlays/types-wave4b.js';
import { createOverlayService } from '../core/stream-bot/overlays/service.js';
import { periodStart, formatValue, createLeaderboardData, sampleBoards, leaderboardPlugin, LB_REFRESH } from '../core/stream-bot/wave4b/leaderboard.js';
import {
    frameToken, tokenMatches, frameCsp, frameDocument, isFrameRequest, widgetEvent, widgetChat, createWidgetModeration, widgetPlugin, framePath, mediaPath, FRAME_TOKEN, BLANK_FRAME,
} from '../core/stream-bot/wave4b/widgets.js';
import { createFx, ruleSeconds } from '../core/stream-bot/wave4/overlay-fx.js';
import { createCountdownStore } from '../core/stream-bot/wave4b/countdowns.js';
import { countdownPagePlugin } from '../core/stream-bot/wave4b/index.js';
import { validateDeck, studioAction, allowedButtons, createDeckService, isDeckKey, newDeckKey, DECK_LIMITS } from '../core/stream-bot/wave4b/decks.js';
import { parseCsv, csvCell, importRows, createGroupsAdmin } from '../core/stream-bot/wave4b/groups-admin.js';
import { createDeckApiRouter } from '../dashboard/routes/stream-bot-deck-api.js';
import { hashSecret } from '../core/stream-bot/pairing.js';
import { wave4bDdl } from '../migrations/486_stream_bot_wave4b.js';

/*
 * Stream bot wave 4b (core/stream-bot/wave4b): the Leaderboard and Custom widget overlay types, the widget frame's sandbox and
 * CSP, countdowns that survive restarts (and their subathon rules), phone decks and their keys, the Viewer groups page's CSV
 * handling, and the overlay service's plugin hooks. Pure: fakes only, no database, no network (an ephemeral local HTTP port
 * for the deck API).
 */

function fakeDb(handler) {
    const calls = [];
    return { calls, async query(sql, params = []) { calls.push({ sql, params }); return handler(sql, params, calls); } };
}
const page = () => { const sent = []; return { sent, send(event, data) { sent.push([event, data]); return true; }, close() {} }; };

// ── overlay types ────────────────────────────────────────────────────────────────────────

test('leaderboard and widget are overlay types with defaults that validate and round-trip', () => {
    for (const t of ['leaderboard', 'widget']) {
        const def = OVERLAY_TYPES.find((o) => o.type === t);
        assert.ok(def, t);
        assert.match(def.sourceName, /^CertiFried /);
        const v = validateConfig(t, defaultConfig(t));
        assert.equal(v.ok, true, `${t}: ${v.errors}`);
        assert.deepEqual(v.value, defaultConfig(t));
    }
    assert.ok(looksFor('leaderboard').length >= 3, 'leaderboard has ready-made looks');
    assert.equal(looksFor('widget').length, 0, 'a custom widget styles itself');
});

test('leaderboard settings: boards, periods, time zone, currency and hidden logins are checked', () => {
    const ok = validateConfig('leaderboard', { metrics: ['bits', 'tips', 'nope', 'points'], period: 'month', timeZone: 'Europe/London', count: 99, currency: 'usd', hide: '@BotOne, bot_two, bad login!' });
    assert.equal(ok.ok, true, ok.errors.join(' '));
    assert.deepEqual(ok.value.metrics, ['points', 'bits', 'tips']);
    assert.equal(ok.value.count, 20);
    assert.equal(ok.value.currency, 'USD');
    assert.equal(ok.value.hide, 'botone, bot_two, bad');
    const bad = validateConfig('leaderboard', { metrics: [], timeZone: 'Mars/Base', currency: 'dollars' });
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join(' '), /tick at least one board/);
    assert.match(bad.errors.join(' '), /not a time zone/);
    assert.match(bad.errors.join(' '), /three-letter code/);
    assert.deepEqual(LB_METRICS, ['points', 'watch', 'messages', 'bits', 'kicks', 'tips', 'gifts']);
});

test('widget settings: size limits per part and in all, fields parsed and limited, control characters dropped', () => {
    const big = validateConfig('widget', { html: 'x'.repeat(WIDGET_CODE_LIMITS.html + 5), css: '', js: '' });
    assert.equal(big.ok, false);
    assert.match(big.errors.join(' '), /HTML is longer than 64,000/);
    assert.equal(big.value.html.length, WIDGET_CODE_LIMITS.html);
    const total = validateConfig('widget', { html: 'é'.repeat(60_000), css: 'a'.repeat(30_000), js: 'b'.repeat(60_000) });
    assert.equal(total.ok, false);
    assert.match(total.errors.join(' '), /over 128 KB/);
    const errs = [];
    const f = parseWidgetFields('goal = 100\n# comment\nTitle = Hello = world\n9bad = x\n', errs);
    assert.deepEqual(f, [{ name: 'goal', value: '100' }, { name: 'title', value: 'Hello = world' }]);
    assert.equal(errs.length, 1);
    assert.equal(parseWidgetFields(Array.from({ length: 25 }, (_, i) => `f${i} = ${i}`).join('\n'), errs).length, WIDGET_CODE_LIMITS.fields);
    assert.equal(withDefaults('widget', { js: 'a\u0000b\u0007c\nd' }).js, 'abc\nd');
    assert.equal(widgetBytes({ html: 'é', css: 'a', js: '' }), 3);
});

// ── leaderboard ─────────────────────────────────────────────────────────────────────────

test('leaderboard periods: Monday and the 1st at midnight in the streamer\'s time zone, DST-safe', () => {
    const now = Date.parse('2026-11-25T15:00:00Z');   // a Wednesday
    assert.equal(periodStart('week', now, 'UTC').toISOString(), '2026-11-23T00:00:00.000Z');
    assert.equal(periodStart('week', now, 'America/Chicago').toISOString(), '2026-11-23T06:00:00.000Z');   // CST, UTC-6
    assert.equal(periodStart('month', now, 'Europe/London').toISOString(), '2026-11-01T00:00:00.000Z');
    assert.equal(periodStart('month', Date.parse('2026-07-15T12:00:00Z'), 'Europe/London').toISOString(), '2026-06-30T23:00:00.000Z');   // BST
    // a Monday just after local midnight in Tokyo is still that Monday there
    assert.equal(periodStart('week', Date.parse('2026-11-22T15:30:00Z'), 'Asia/Tokyo').toISOString(), '2026-11-22T15:00:00.000Z');
    assert.equal(periodStart('all', now), null);
    assert.equal(periodStart('stream', now, '', '2026-11-25T10:00:00Z').toISOString(), '2026-11-25T10:00:00.000Z');
    assert.equal(formatValue('watch', 125), '2 h 5 m');
    assert.equal(formatValue('tips', 12.5, { currency: 'GBP' }), '£12.50');
    assert.equal(formatValue('tips', 3, { currency: 'SEK' }), '3.00 SEK');
    assert.equal(formatValue('points', 1250, { points: 'acorns' }), '1,250 acorns');
});

test('leaderboard data: Twitch and Kick only, test events never count, bots and hidden logins left out, chat needs Keep chat', async () => {
    const db = fakeDb((sql) => {
        if (/FROM `t_viewers` v\s+WHERE v\.profile_id/.test(sql)) return [[{ pid: 7, value: 300 }, { pid: 9, value: 120 }]];
        if (/SELECT id, platform, login, display_name FROM `t_viewers`/.test(sql)) return [[{ id: 7, platform: 'twitch', login: 'maple', display_name: 'Maple' }, { id: 9, platform: 'kick', login: 'pip', display_name: null }]];
        if (/GROUP BY c ORDER BY n DESC/.test(sql)) return [[{ c: 'USD', n: 4 }]];
        if (/FROM `t_events` e WHERE/.test(sql)) return [[{ platform: 'twitch', who: '1', name: 'Juniper', value: '45.5' }]];
        return [[]];
    });
    const store = { getProfile: async () => ({ id: 1, storeChat: false, settings: {} }) };
    const data = createLeaderboardData({ db, prefix: 't_', store, now: () => Date.parse('2026-11-25T15:00:00Z'), excludeLogins: () => ['certifriedbot'] });
    const pts = await data.board(1, 'points', { count: 5, hide: 'nightbot', period: 'week' });
    assert.equal(pts.period, 'All time');
    assert.deepEqual(pts.rows.map((r) => [r.place, r.name, r.display]), [[1, 'Maple', '300 points'], [2, 'pip', '120 points']]);
    const vq = db.calls.find((c) => /FROM `t_viewers` v\s+WHERE/.test(c.sql));
    assert.match(vq.sql, /v\.platform IN \('twitch', 'kick'\)/);
    assert.deepEqual(vq.params.slice(1), ['certifriedbot', 'nightbot']);
    const tips = await data.board(1, 'tips', { count: 5, period: 'week', timeZone: 'UTC' });
    assert.equal(tips.rows[0].display, '$45.50');
    const tq = db.calls.filter((c) => /FROM `t_events` e WHERE/.test(c.sql)).at(-1);
    assert.match(tq.sql, /e\.is_test = 0/);
    assert.ok(!tq.params.includes('youtube'), 'YouTube tips never rank');
    assert.ok(tq.params.some((p) => p instanceof Date && p.toISOString() === '2026-11-23T00:00:00.000Z'), 'from Monday');
    const chat = await data.board(1, 'messages', { count: 5, period: 'week' });
    assert.match(chat.note, /Keep chat/);
    assert.equal(chat.period, 'All time');
    const boards = await data.boards({ profileId: 1, config: { metrics: ['bits', 'kicks'], period: 'month', count: 3 } });
    assert.deepEqual(boards.map((b) => b.metric), ['bits', 'kicks']);
    assert.equal(sampleBoards({ metrics: ['gifts'], count: 3 })[0].rows.length, 3);
});

test('leaderboard plugin: one refresh after a burst of events, open boards every minute, tests never refresh', async () => {
    let t = 0;
    const timers = [];
    let reads = 0;
    const data = { boards: async () => { reads++; return [{ metric: 'bits', rows: [] }]; }, stale() {} };
    const p = leaderboardPlugin({ data, now: () => t, setTimer: (fn, ms) => { const h = { fn, at: t + ms }; timers.push(h); return h; }, clearTimer: () => {} });
    const e = { overlay: { id: 5, profileId: 1, type: 'leaderboard', config: {} }, clients: new Set([{}]) };
    const sent = [];
    p.bind({ forProfile: () => [e], all: () => [e], sendAll: (entry, ev, d) => sent.push([ev, d]) });
    p.onEvent(1, { type: 'cheer', test: true });
    assert.equal(timers.length, 0);
    p.onEvent(1, { type: 'cheer' }); p.onEvent(1, { type: 'tip' }); p.onEvent(1, { type: 'follow' });
    assert.equal(timers.length, 1);
    assert.equal(timers[0].at, LB_REFRESH.afterEventMs);
    timers.shift().fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], 'ext');
    t = LB_REFRESH.openMs + 1;
    p.tick();
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 2);
    assert.equal(reads, 2);
    assert.equal(p.test({ config: { metrics: ['points'] } }).test, true);
});

// ── custom widgets ──────────────────────────────────────────────────────────────────────

test('widget frame: token is one-way and fixed per key, CSP walls it off, document keeps field values inert', () => {
    const h = 'a'.repeat(64);
    const tok = frameToken(h);
    assert.match(tok, FRAME_TOKEN);
    assert.equal(tok, frameToken(h));
    assert.notEqual(tok, frameToken('b'.repeat(64)));
    assert.equal(tokenMatches(tok, tok), true);
    assert.equal(tokenMatches(tok, tok.slice(1)), false);
    const base = `https://certifriedmultitool.com${mediaPath(12, tok)}`;
    assert.equal(framePath(12, tok), `/stream/bot/widget-frame/12/${tok}`);
    const csp = frameCsp({ mediaBase: base, ancestors: ['https://certifriedmultitool.com', 'javascript:alert(1)'] });
    for (const must of ['sandbox allow-scripts', "default-src 'none'", "connect-src 'none'", "form-action 'none'", "frame-src 'none'", "worker-src 'none'", "base-uri 'none'", 'frame-ancestors https://certifriedmultitool.com']) assert.ok(csp.includes(must), must);
    assert.ok(!csp.includes('allow-same-origin') && !csp.includes('allow-top-navigation') && !csp.includes('allow-popups') && !csp.includes('allow-forms'), 'no sandbox escapes');
    assert.ok(!csp.includes('javascript:'), 'bad ancestors dropped');
    assert.match(csp, new RegExp(`img-src data: blob: ${base.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`));
    assert.ok(!/img-src[^;]*https:(?!\/\/certifriedmultitool)/.test(csp), 'no other image hosts');
    assert.equal(frameCsp({ mediaBase: 'https://evil.example/x', ancestors: [] }).includes('evil'), false);
    const doc = frameDocument({ html: '<b>hi</b>', css: 'b{color:red}', js: 'CertiFried.on("event",function(){})', fields: 'title = </script><script>alert(1)</script>' }, { mediaBase: base, hostOrigins: ['https://certifriedmultitool.com'] });
    assert.ok(doc.indexOf('window.CertiFried') < doc.indexOf('<b>hi</b>'), 'our bootstrap runs first');
    assert.ok(!doc.includes('</script><script>alert(1)'), 'a field value cannot end the bootstrap script');
    assert.ok(doc.includes('\\u003c/script>'));
    assert.match(doc, /e\.source!==window\.parent\|\|H\.indexOf\(e\.origin\)<0/);
    assert.equal(isFrameRequest({ 'sec-fetch-dest': 'iframe' }), true);
    for (const h2 of [{}, { 'sec-fetch-dest': 'document' }, { 'sec-fetch-dest': 'image' }]) assert.equal(isFrameRequest(h2), false);
    assert.ok(!BLANK_FRAME.includes('<script'));
});

test('widget feed: events and chat are plain public data; the host page never gets the code; switched-off widgets get nothing', async () => {
    const ev = widgetEvent({ type: 'cheer', platform: 'twitch', user: { id: '1', login: 'maple', name: 'Maple', roles: ['subscriber', 'BAD ROLE'] }, amount: 500, currency: 'bits', message: 'gg', raw: { secret: 1 }, metadata: { tier: '1000', token: 'x' } }, 'Maple cheered 500 Bits');
    assert.equal(ev.raw, undefined);
    assert.equal(ev.token, undefined);
    assert.deepEqual(ev.user, { name: 'Maple', login: 'maple', roles: ['subscriber'] });
    const chat = widgetChat({ id: 'tw:1', platform: 'twitch', name: 'Maple', login: 'maple', color: '#ff0000', badges: [{ role: 'moderator' }, { kind: 'img', src: 'img/tw-badge/x/1', role: null }], parts: [{ t: 'text', v: 'hi ' }, { t: 'emote', src: 'img/tw-emote/25', alt: 'Kappa' }, { t: 'emote', src: 'https://evil/x.png', alt: 'x' }] });
    assert.equal(chat.text, 'hi Kappax');
    assert.deepEqual(chat.roles, ['moderator']);
    assert.equal(chat.parts[1].src, 'img/tw-emote/25');
    assert.equal(chat.parts[2].src, '', 'only this server\'s image paths');

    let blocked = new Set();
    const moderation = { blockedNow: (id) => blocked.has(id), blocked: async (id) => (blocked.has(id) ? { all: false } : null), refresh: async () => {} };
    const p = widgetPlugin({ moderation, store: { listVariables: async () => [{ key_name: 'deaths', value_text: '3' }] }, media: { list: async () => [{ name: 'logo.png', id: 'abcdabcdabcdabcd', kind: 'image' }] }, describe: () => 'x' });
    const o = { id: 4, profileId: 1, type: 'widget', config: { ...defaultConfig('widget'), html: '<p>secret code</p>' } };
    const cfg = JSON.parse(JSON.stringify(o.config));
    p.pageConfig(o, cfg);
    assert.equal(cfg.html, undefined); assert.equal(cfg.js, undefined); assert.equal(cfg.css, undefined);
    assert.equal(cfg.blocked, false);
    const st = await p.initialState(o);
    assert.deepEqual(st.values, { deaths: '3' });
    assert.equal(st.media[0].name, 'logo.png');
    const e = { overlay: o, clients: new Set([{}]) };
    const sent = [];
    p.bind({ forProfile: () => [e], all: () => [e], sendAll: (x, name, d) => sent.push([name, d]) });
    p.onEvent(1, { type: 'follow', platform: 'twitch', user: { name: 'A' } });
    p.onEvent(1, { type: 'variable.changed', metadata: { scope: 'channel', key: 'deaths', value: 4 } });
    p.onEvent(1, { type: 'follow', test: true });
    assert.deepEqual(sent.map(([n, d]) => [n, d.kind]), [['ext', 'event'], ['ext', 'variable']]);
    assert.equal(p.wantsChat(), true);
    p.onChat(1, { kind: 'message', message: { id: 'tw:9', parts: [{ t: 'text', v: 'yo' }] } });
    p.onChat(1, { kind: 'delete', id: 'tw:9' });
    assert.deepEqual(sent.slice(2).map(([, d]) => d.kind), ['chat', 'chat_remove']);
    blocked = new Set([4]);
    p.onEvent(1, { type: 'follow', platform: 'twitch' });
    assert.equal(sent.length, 4, 'nothing reaches a switched-off widget');
    assert.deepEqual(await p.initialState(o), { blocked: true });
});

test('widget moderation: one widget or all of them, cached, from the table', async () => {
    const rows = [];
    const db = fakeDb((sql, params) => {
        if (/^SELECT overlay_id/.test(sql)) return [rows.map((r) => ({ ...r }))];
        if (/^INSERT INTO/.test(sql)) { rows.push({ overlay_id: params[0], blocked_by: params[1], reason: params[2], blocked_at: new Date() }); return [{}]; }
        if (/^DELETE/.test(sql)) { const i = rows.findIndex((r) => r.overlay_id === params[0]); if (i >= 0) rows.splice(i, 1); return [{}]; }
        return [[]];
    });
    const m = createWidgetModeration({ db, prefix: 't_' });
    assert.equal(await m.blocked(3), null);
    await m.block(3, '42', 'phishing <b>');
    assert.deepEqual({ ...(await m.blocked(3)), at: null }, { all: false, by: '42', reason: 'phishing  b', at: null });
    assert.equal(m.blockedNow(3), true);
    await m.block(0, '42', 'incident');
    assert.equal((await m.blocked(99)).all, true);
    await m.unblock(0); await m.unblock(3);
    assert.equal(await m.blocked(3), null);
});

// ── countdowns ──────────────────────────────────────────────────────────────────────────

function fxRig(persist, t0 = 0) {
    const s = { t: t0, timers: [], sent: [], raised: [] };
    const hub = { async dispatch(d) { s.sent.push(d); return { id: `d_${s.sent.length}`, status: 'sent' }; } };
    s.fx = createFx({ hub, helix: null, raise: (pid, ev) => s.raised.push(ev), persist, now: () => s.t,
        setTimer: (fn, ms) => { const h = { fn, at: s.t + ms }; s.timers.push(h); return h; }, clearTimer: (h) => { const i = s.timers.indexOf(h); if (i >= 0) s.timers.splice(i, 1); } });
    s.def = Object.fromEntries(s.fx.actions().map((d) => [d.type, d]));
    return s;
}
const ctx = () => ({ profile: { id: 1 }, runId: 9, vars: {}, ev: null, render: async (x) => String(x ?? '') });
const tick = () => new Promise((r) => setImmediate(r));

test('countdowns are saved on every change, removed at the end, and come back after a restart', async () => {
    const saved = new Map();
    const persist = { save: async (pid, r) => { saved.set(`${pid}:${r.name}`, { profileId: pid, record: JSON.parse(JSON.stringify(r)) }); }, remove: async (pid, name) => { saved.delete(`${pid}:${name}`); }, load: async () => [...saved.values()] };
    const a = fxRig(persist, 1_000_000);
    const v = {}; a.def['overlay.countdown'].validate({ mode: 'start', name: 'Subathon', seconds: '3600', perSub: 60, perBits: 30, perTip: '10', perKicks: 'x' }, v, () => {});
    assert.deepEqual([v.perSub, v.perBits, v.perTip, v.perKicks], [60, 30, 10, 0]);
    await a.def['overlay.countdown'].execute(v, ctx());
    await tick();
    assert.equal(saved.get('1:subathon').record.rules.perSub, 60);
    a.t += 600_000;   // ten minutes later
    assert.equal(await a.fx.onEvent(1, { platform: 'twitch', type: 'sub', metadata: {} }), 1);
    await a.fx.onEvent(1, { platform: 'twitch', type: 'cheer', amount: 500, metadata: {} });   // 5 x 30
    await a.fx.onEvent(1, { platform: 'youtube', type: 'tip', amount: 50, metadata: {} });     // YouTube adds nothing
    await a.fx.onEvent(1, { platform: 'kofi', type: 'tip', amount: 2.5, metadata: {} });        // 25
    await a.fx.onEvent(1, { platform: 'twitch', type: 'sub', test: true, metadata: {} });
    await tick();
    assert.equal(a.sent.at(-1).params.left, 3000 + 60 + 150 + 25);
    assert.equal(saved.get('1:subathon').record.added, 235);
    assert.equal(a.sent.at(-1).params.addedSec, 25);
    a.fx.stop();

    // "restart": a new instance loads it, keeps the end time, and a page that opens is sent it
    const b = fxRig(persist, a.t + 5_000);
    assert.equal(await b.fx.restore(), 1);
    assert.equal(b.fx.countdowns(1)[0].left, 3235 - 5);
    assert.equal(b.timers.length, 1);
    const frames = b.fx.framesFor(1, { id: 77, type: 'canvas' });
    assert.equal(frames.length, 1);
    assert.equal(frames[0].action, 'overlay.countdown');
    assert.equal(frames[0].params.overlay, undefined);
    assert.equal(b.fx.framesFor(1, { id: 77 }, { onlyChosen: true }).length, 0);
    b.t = b.timers[0].at; b.timers.shift().fn();
    await tick();
    assert.equal(b.raised.at(-1).type, 'countdown.ended');
    assert.equal(saved.size, 0, 'removed when it ends');

    // one that ran out while the server was down raises its event once (within 10 minutes), an older one is just dropped
    saved.set('1:a', { profileId: 1, record: { name: 'a', endsAt: 100_000, paused: false, left: 0 } });
    saved.set('1:b', { profileId: 1, record: { name: 'b', endsAt: 100_000 - 20 * 60_000, paused: false, left: 0 } });
    saved.set('1:c', { profileId: 1, record: { name: 'c', endsAt: 0, paused: true, left: 90 } });
    const c = fxRig(persist, 100_000 + 60_000);
    assert.equal(await c.fx.restore(), 1);
    assert.deepEqual(c.raised.map((e) => e.metadata.name), ['a']);
    assert.equal(c.fx.countdowns(1)[0].state, 'paused');
    assert.equal(c.fx.countdowns(1)[0].left, 90);
});

test('subathon rule seconds per event', () => {
    const r = { perSub: 60, perBits: 30, perTip: 10, perKicks: 20 };
    assert.equal(ruleSeconds(r, { platform: 'twitch', type: 'gift_sub', metadata: { count: 5 } }), 300);
    assert.equal(ruleSeconds(r, { platform: 'twitch', type: 'sub', metadata: { isGift: true } }), 0);
    assert.equal(ruleSeconds(r, { platform: 'kick', type: 'kicks.gifted', amount: 250, metadata: {} }), 50);
    assert.equal(ruleSeconds(r, { platform: 'twitch', type: 'bits.used', amount: 100, metadata: { kind: 'cheer' } }), 0);
    assert.equal(ruleSeconds(r, { platform: 'youtube', type: 'membership', metadata: {} }), 0);
    assert.equal(ruleSeconds(null, { platform: 'twitch', type: 'sub', metadata: {} }), 0);
});

test('countdown store and the page plugin', async () => {
    const db = fakeDb((sql) => (/^SELECT 1/.test(sql) ? [[{ 1: 1 }]] : /SELECT c\.profile_id/.test(sql) ? [[{ profile_id: 2, data: '{"name":"x","endsAt":5}' }, { profile_id: 3, data: 'not json' }]] : [{ affectedRows: 1 }]));
    const s = createCountdownStore({ db, prefix: 't_' });
    assert.equal(await s.save(2, { name: 'x', endsAt: 5, paused: false }), true);
    assert.match(db.calls.at(-1).sql, /ON DUPLICATE KEY UPDATE/);
    assert.equal(await s.save(2, { name: 'y', label: 'z'.repeat(5000) }), false, 'too large to keep');
    assert.deepEqual(await s.load(), [{ profileId: 2, record: { name: 'x', endsAt: 5 } }]);
    const none = createCountdownStore({ db: fakeDb(() => { throw new Error('no table'); }), prefix: 't_' });
    assert.equal(await none.save(1, { name: 'x' }), false);
    assert.deepEqual(await none.load(), []);

    const fx = { framesFor: (pid, o, opt) => (opt.onlyChosen ? [] : [{ id: null, action: 'overlay.countdown', params: { name: 'x' } }]) };
    const plug = countdownPagePlugin({ fx, ostore: { list: async () => [{ type: 'canvas' }, { type: 'alerts' }] } });
    const pc = page(); await plug.onAttach({ overlay: { id: 1, profileId: 1, type: 'canvas' } }, pc);
    const pa = page(); await plug.onAttach({ overlay: { id: 2, profileId: 1, type: 'alerts' } }, pa);
    const pg = page(); await plug.onAttach({ overlay: { id: 3, profileId: 1, type: 'goal' } }, pg);
    assert.equal(pc.sent.length, 1);
    assert.equal(pa.sent.length, 0, 'the alert box only when there is no Text and media overlay');
    assert.equal(pg.sent.length, 0);
});

// ── the overlay service's plugin hooks ──────────────────────────────────────────────────

test('overlay service plugins: first state, page config, page open, events, chat, Test, and a throwing hook is contained', async () => {
    const store = { listEvents: async () => [], queuedDispatches: async () => [], profilesForChannel: async () => [{ profileId: 1 }], variableStore: { get: async () => null } };
    const ostore = { touch: async () => {}, list: async () => [], get: async () => null };
    const svc = createOverlayService({ store, ostore, timers: false });
    const calls = [];
    svc.use({ onAttach() { throw new Error('boom'); } });
    const plug = svc.use({
        types: ['widget'],
        bind(s) { calls.push(['bind', typeof s.forProfile, typeof s.sendAll]); },
        pageConfig(o, cfg) { delete cfg.js; cfg.extra = 1; },
        async initialState() { return { mine: true }; },
        onAttach(e, client, opt) { calls.push(['attach', e.overlay.id, opt.preview]); },
        onEvent(pid, ev) { calls.push(['event', pid, ev.type]); },
        wantsChat: () => true,
        onChat(pid, r) { calls.push(['chat', pid, r.kind]); },
        test: () => ({ cf: 1, kind: 'event' }),
    });
    assert.ok(plug);
    const p = page();
    const detach = await svc.attach({ id: 8, profileId: 1, type: 'widget', name: 'W', config: { js: 'secret', html: '' } }, p, { preview: true });
    const hello = p.sent.find(([n]) => n === 'hello')[1];
    assert.equal(hello.config.js, undefined);
    assert.equal(hello.config.extra, 1);
    assert.deepEqual(hello.state, { mine: true });
    await svc.onEvent(1, { type: 'follow', platform: 'twitch' });
    await svc.onChat('twitch', { kind: 'message', channelId: '5', message: { id: 'tw:1', platform: 'twitch', parts: [], badges: [] } });
    const r = await svc.testWidget(1, 8);
    assert.equal(r.sent, 1);
    assert.equal(p.sent.at(-1)[0], 'ext');
    assert.deepEqual(calls.map((c) => c[0]), ['bind', 'attach', 'event', 'chat']);
    detach();
    svc.close();
});

// ── phone decks ─────────────────────────────────────────────────────────────────────────

test('deck layout: grid limits, button kinds and their fields, unknown automations and overlays refused', () => {
    const v = validateDeck({ cols: 3, rows: 2, buttons: [
        { id: 'b00000001', slot: 0, kind: 'automation', automationId: 5, label: 'Hype', color: '#9146FF' },
        { id: 'b00000002', slot: 1, kind: 'scene', scene: 'Just Chatting' },
        { slot: 2, kind: 'sound', sound: 'airhorn', volume: 300 },
        { slot: 3, kind: 'overlay', overlayId: 9 },
        { slot: 4, kind: 'mute', input: 'Mic/Aux' },
        { slot: 5, kind: 'stopsounds', color: 'red' },
    ] }, { automationIds: new Set([5]), overlays: new Map([[9, 'alerts']]) });
    assert.equal(v.ok, true, v.errors.join(' '));
    assert.equal(v.value.buttons.length, 6);
    assert.equal(v.value.buttons[0].color, '#9146ff');
    assert.equal(v.value.buttons[1].label, 'Just Chatting');
    assert.equal(v.value.buttons[2].volume, 100);
    assert.match(v.value.buttons[2].id, /^b[0-9a-f]{8}$/);
    assert.equal(v.value.buttons[5].label, 'Stop sounds');
    const bad = validateDeck({ cols: 2, rows: 1, buttons: [{ slot: 0, kind: 'automation', automationId: 6 }, { slot: 0, kind: 'scene', scene: 'x' }, { slot: 1, kind: 'shell' }] }, { automationIds: new Set([5]), overlays: new Map() });
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join(' '), /pick an automation/);
    assert.match(bad.errors.join(' '), /same place/);
    assert.match(bad.errors.join(' '), /pick what it does/);
    assert.equal(validateDeck({ cols: 99, rows: 0 }).value.cols, DECK_LIMITS.cols[1]);
    assert.deepEqual(studioAction({ kind: 'overlay', overlayId: 9 }, () => 'alerts'), { capability: 'obs', actionType: 'obs.source', params: { scene: '', source: 'CertiFried Alerts', visible: 'toggle' } });
    assert.equal(studioAction({ kind: 'automation' }), null);
    assert.equal(studioAction({ kind: 'mute', input: 'Mic', state: 'mute' }).actionType, 'obs.mute');
    const k = newDeckKey();
    assert.equal(isDeckKey(k), true);
    assert.equal(isDeckKey(`sbk_${k.slice(4)}`), false, 'an OBS dock key is not a deck key');
});

function deckRig({ allowed = null, kind = 'deck' } = {}) {
    const deck = { id: 3, profileId: 1, name: 'Main', layout: { cols: 2, rows: 2, buttons: [
        { id: 'b00000001', slot: 0, kind: 'automation', automationId: 5, label: 'Hype', color: '#2b2f36' },
        { id: 'b00000002', slot: 1, kind: 'scene', scene: 'BRB', label: 'BRB', color: '#2b2f36' },
    ] } };
    const runs = []; const dispatched = []; const created = [];
    const key = newDeckKey();
    const store = {
        deviceByTokenHash: async (h) => (h === hashSecret(key) ? { id: 40, profileId: 1, kind } : null),
        getProfile: async () => ({ id: 1, enabled: true }),
        getAutomation: async (pid, id) => (id === 5 ? { id: 5, enabled: true, trigger_type: 'command' } : null),
        createDevice: async (pid, d) => { created.push(d); return 41; },
        touchDevice: async () => {},
    };
    const dstore = {
        available: async () => true, get: async (pid, id) => (id === 3 ? deck : null), keyRow: async (id) => (id === 40 ? { deviceId: 40, deckId: 3, profileId: 1, label: 'Sam (mod)', allowed } : null),
        activeKeyCount: async () => 0, addKey: async (...a) => created.push(['key', ...a]),
    };
    const engine = { runAutomation: async (profile, a, ev, o) => { runs.push({ a, ev, o }); return { runId: 1, status: 'ok' }; } };
    const io = { dispatch: async (d) => { dispatched.push(d); return { id: 'x', status: 'sent' }; } };
    const hub = { connected: () => [{ kind: 'studio', state: { obs: { connected: true, currentScene: 'BRB' } } }] };
    const service = createDeckService({ dstore, store, engine, io, hub });
    return { key, service, runs, dispatched, created, store, dstore, deck };
}

test('deck keys: a limited key sees and presses only its buttons; automations run, scenes go to Studio', async () => {
    const all = deckRig();
    const r = await all.service.resolve(all.key);
    assert.ok(r);
    const view = all.service.view(r);
    assert.equal(view.buttons.length, 2);
    assert.equal(view.buttons.find((b) => b.kind === 'scene').active, true, 'the scene on air lights up');
    assert.equal(JSON.stringify(view).includes('automationId'), false, 'the phone never sees what a button does');
    assert.equal((await all.service.press(r, 'b00000001')).ok, true);
    assert.equal(all.runs[0].o.manual, true);
    assert.equal(all.runs[0].ev.metadata.via, 'deck');
    assert.equal((await all.service.press(r, 'b00000002')).result, 'sent');
    assert.deepEqual(all.dispatched[0], { profileId: 1, runId: null, target: 'studio', capability: 'obs', actionType: 'obs.scene', params: { scene: 'BRB' }, queueSeconds: 15 });

    const mod = deckRig({ allowed: ['b00000002'] });
    const rm = await mod.service.resolve(mod.key);
    assert.deepEqual(mod.service.view(rm).buttons.map((b) => b.id), ['b00000002']);
    assert.equal(mod.service.view(rm).key.limited, true);
    const no = await mod.service.press(rm, 'b00000001');
    assert.equal(no.ok, false); assert.equal(no.status, 403);
    assert.equal(mod.runs.length, 0);
    assert.deepEqual(allowedButtons(mod.deck, { allowed: ['gone'] }), []);

    const dock = deckRig({ kind: 'dock' });
    assert.equal(await dock.service.resolve(dock.key), null, 'an OBS dock device row is not a deck');
    assert.equal(await all.service.resolve('sbp_short'), null);

    const made = await all.service.issueKey(1, 3, { label: 'My phone', allowed: ['b00000001', 'nope'] });
    assert.equal(made.ok, true);
    assert.equal(isDeckKey(made.key), true);
    assert.equal(all.created[0].kind, 'deck');
    assert.equal(all.created[0].tokenHash, hashSecret(made.key));
    assert.deepEqual(all.created[1].at(-1).allowed, ['b00000001']);
});

test('deck API: X-Dock-Key with a deck key, 401 for anything else, press goes through the service', async () => {
    const rig = deckRig({ allowed: ['b00000002'] });
    const sb = { store: rig.store, wave4: { wave4b: { decks: { dstore: rig.dstore, service: rig.service } } } };
    const app = express();
    app.use(createDeckApiRouter({ getSb: async () => sb }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const st = await fetch(`${base}/stream/bot/hook/api/deck/state`, { headers: { 'X-Dock-Key': rig.key } });
        assert.equal(st.status, 200);
        const body = await st.json();
        assert.equal(body.deck.name, 'Main');
        assert.equal(st.headers.get('cache-control'), 'no-store');
        assert.equal((await fetch(`${base}/stream/bot/hook/api/deck/state`, { headers: { 'X-Dock-Key': `sbk_${rig.key.slice(4)}` } })).status, 401);
        assert.equal((await fetch(`${base}/stream/bot/hook/api/deck/state`)).status, 401);
        const denied = await fetch(`${base}/stream/bot/hook/api/deck/press`, { method: 'POST', headers: { 'X-Dock-Key': rig.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ button: 'b00000001' }) });
        assert.equal(denied.status, 403);
        const ok = await fetch(`${base}/stream/bot/hook/api/deck/press`, { method: 'POST', headers: { 'X-Dock-Key': rig.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ button: 'b00000002' }) });
        assert.equal(ok.status, 200);
        assert.equal((await ok.json()).result, 'sent');
    } finally {
        await new Promise((r) => server.close(r));
    }
});

// ── viewer groups page ──────────────────────────────────────────────────────────────────

test('groups CSV: quotes and line breaks, formula guard, both import shapes', () => {
    assert.deepEqual(parseCsv('\uFEFFgroup,platform,login\r\n"vip, gold",twitch,"ma""ple"\n\nregulars,kick,pip\n'), [['group', 'platform', 'login'], ['vip, gold', 'twitch', 'ma"ple'], ['regulars', 'kick', 'pip']]);
    assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
    assert.equal(csvCell('-1'), "'-1");
    assert.equal(csvCell('plain'), 'plain');
    assert.deepEqual(importRows(parseCsv('group,platform,login\nRegulars,twitch,@Maple\n')), [{ group: 'regulars', platform: 'twitch', login: 'maple' }]);
    assert.deepEqual(importRows(parseCsv('maple\npip\n'), { group: 'artists' }), [{ group: 'artists', platform: '', login: 'maple' }, { group: 'artists', platform: '', login: 'pip' }]);
    assert.deepEqual(importRows(parseCsv('kick,pip\n'), { group: 'x' }), [{ group: 'x', platform: 'kick', login: 'pip' }]);
});

test('groups admin: only viewers already seen can be added; import reports who was not found; rename keeps members', async () => {
    const added = [];
    const groups = { available: async () => true, add: async (pid, g, vid, by) => { added.push([g, vid, by]); return { added: true }; }, list: async () => [], remove: async () => ({ removed: true }), clear: async () => 1 };
    const db = fakeDb((sql, params) => {
        if (/FROM `t_viewers` WHERE profile_id = \? AND \(LOWER\(login\)/.test(sql)) return [params[1] === 'maple' ? [{ id: 7, platform: 'twitch', login: 'maple', display_name: 'Maple' }] : []];
        return [{ affectedRows: 2 }];
    });
    const ga = createGroupsAdmin({ db, prefix: 't_', groups });
    assert.equal((await ga.addByName(1, 'Regulars', '@Maple', { by: 'dashboard' })).ok, true);
    assert.deepEqual(added[0], ['regulars', 7, 'dashboard']);
    const miss = await ga.addByName(1, 'regulars', 'ghost');
    assert.equal(miss.ok, false);
    assert.match(miss.error, /has been seen in your chat/);
    assert.equal((await ga.addByName(1, 'bad!name', 'maple')).ok, false);
    const imp = await ga.import(1, 'login\nmaple\nghost\n', { group: 'artists' });
    assert.deepEqual([imp.added, imp.notFound], [1, ['ghost']]);
    const ren = await ga.rename(1, 'regulars', 'Old Friends');
    assert.equal(ren.ok, true);
    assert.match(db.calls.at(-2).sql, /INSERT IGNORE INTO `t_group_members`/);
    assert.deepEqual(db.calls.at(-2).params, ['old friends', 1, 'regulars']);
});

// ── migration, pages and page scripts ───────────────────────────────────────────────────

test('migration 486 and the wiring of pages and page scripts', () => {
    const sql = wave4bDdl('t_').join('\n');
    for (const t of ['countdowns', 'decks', 'deck_keys', 'widget_moderation']) assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS \`t_${t}\``));
    assert.match(sql, /REFERENCES `t_devices` \(id\) ON DELETE CASCADE/);
    for (const f of ['stream-bot-overlay-ext.js', 'stream-bot-deck-app.js', 'stream-bot-decks.js', 'stream-bot-groups.js']) {
        const js = fs.readFileSync(new URL(`../dashboard/public/js/${f}`, import.meta.url), 'utf8');
        for (const unsafe of ['inner' + 'HTML', 'outer' + 'HTML', 'insertAdjacent' + 'HTML', 'ev' + 'al(', 'new ' + 'Function', 'document.' + 'write']) assert.equal(js.includes(unsafe), false, `${f}: ${unsafe}`);
    }
    const host = fs.readFileSync(new URL('../dashboard/public/js/stream-bot-overlay-ext.js', import.meta.url), 'utf8');
    assert.match(host, /setAttribute\('sandbox', 'allow-scripts'\)/);
    assert.equal(host.includes('allow-same-origin'), false);
    assert.match(host, /e\.source !== WH\.frame\.contentWindow/);
    const main = fs.readFileSync(new URL('../dashboard/public/js/stream-bot-overlay.js', import.meta.url), 'utf8');
    assert.match(main, /window\.__sboExt\[type\]\.build\(state \|\| \{\}, extApi\(\)\)/);
    const ov = fs.readFileSync(new URL('../dashboard/views/stream-bot/overlay.ejs', import.meta.url), 'utf8');
    assert.match(ov, /stream-bot-overlay-ext\.js/);
    for (const v of ['stream-bot/groups.ejs', 'stream-bot/decks.ejs', 'stream-bot/deck-app.ejs', 'stream-bot/_wave4b-overlay-settings.ejs', 'super-admin-widgets.ejs', 'stream-bot/overlay-edit.ejs', 'stream-bot/devices.ejs', 'stream-bot/viewers.ejs']) {
        const src = fs.readFileSync(new URL(`../dashboard/views/${v}`, import.meta.url), 'utf8');
        assert.doesNotThrow(() => ejs.compile(src, { filename: v, client: false }), v);
    }
    const hooks = fs.readFileSync(new URL('../dashboard/routes/stream-bot-hooks.js', import.meta.url), 'utf8');
    assert.ok(hooks.indexOf('createDeckApiRouter({ getSb })') < hooks.indexOf("router.post('/stream/bot/hook/:key'"), 'deck API before /hook/:key');
});
