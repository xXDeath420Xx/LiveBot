import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
    cleanPunish, usesTimeouts, mayTimeOut, decidePunishment, punishFor, createOffenceLog, punishText, filterEvent,
    twitchFilterTimeout, kickFilterTimeout, PUNISH_RULES,
} from '../services/certifried-bot/filter-punish.js';
import { cleanAutomodSettings } from '../services/certifried-bot/kick-automod.js';
import { makeGiveaways, makeTwitchFollowCheck, followDecision, refusalLine, cleanGiveawayRules } from '../services/certifried-bot/giveaway.js';
import { grantFor, RECONNECT_HREF } from '../core/stream-bot/channel-grant.js';
import { codePreviewDocument, previewMetaCsp, codedAlertView } from '../core/stream-bot/wave4b/widgets.js';
import { CONTROL_EVENT_TYPES, describeControl } from '../core/stream-bot/control/events.js';
import { INTERNAL_TYPES } from '../core/stream-bot/control/index.js';
import { createStudioToolsRouter } from '../dashboard/routes/studio-web-tools.js';
// Wave G giveaway modes (services/certifried-bot/giveaway.js): the new rule fields at their defaults.
const WG = Object.freeze({ mode: 'keyword', activeMinutes: 10, dropInactive: false, numberMax: 100, claimSeconds: 0, vipLuck: 1, regularLuck: 1, regularHours: 10 });


/*
 * Studio Web gaps part 3 (2026-11-22, studio-web-gaps-2-report.md). No database, no chat, no Twitch or Kick: fakes only.
 *   timeouts     the per-rule punishment (delete, timeout, escalate), the repeat window, who is never timed out, the save
 *                rules, the Twitch and Kick timeout calls and their event-log line, and the page refusing timeouts without
 *                the scope
 *   followers    the follow gate at !join: scope present, scope missing, API error (all fail closed), one lookup per viewer
 *                per giveaway, minimum follow age; the page refusing the rule without the scope; never user:read:follows
 *   code preview the frame document for unsaved code, and the editor script: sandbox="allow-scripts" (never allow-same-origin),
 *                srcdoc, and the only request it makes is preview-alert (never the save)
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const BID = '900000001';

// ── fakes ──
function fakeStore({ grant = 'ok', linked = true, throws = false } = {}) {
    const scopes = { ok: ['moderator:manage:banned_users', 'moderator:read:followers'], noban: ['moderator:read:followers'], nofollow: ['moderator:manage:banned_users'] }[grant] || [];
    return {
        profilesForChannel: async (platform, id) => { if (throws) throw new Error('db down'); return linked && String(id) === BID ? [{ profileId: 7 }] : []; },
        getTwitchGrant: async () => (grant === 'none' ? null : {
            twitch_user_id: grant === 'other' ? '123' : BID, twitch_login: 'maplehollow_tv', status: grant === 'reauth' ? 'needs_reauth' : 'active', scopes,
        }),
    };
}
function fakeSb(opts = {}) {
    const calls = { bans: [], events: [], follows: [] };
    const sb = {
        store: fakeStore(opts),
        helix: {
            banUser: async (pid, o) => { if (opts.banFails) throw new Error('The user is a moderator'); calls.bans.push([pid, o]); return { userId: o.userId, seconds: o.seconds }; },
            call: async (pid, method, p, o) => {
                calls.follows.push([pid, method, p, o.need]);
                if (opts.apiError) throw new Error('Twitch answered HTTP 503');
                const q = o.query({ userId: BID });
                return { data: { data: q.user_id === '555' ? [{ followed_at: opts.followedAt || '2026-01-01T00:00:00Z' }] : [] } };
            },
        },
        ingest: { internal: async (pid, ev) => { calls.events.push([pid, ev]); return 1; } },
    };
    return { sb, calls };
}

// ── punishments ──

test('punish: a save keeps only timeout and escalate rules, inside the limits; Kick rounds to whole minutes', () => {
    const v = cleanPunish({ links: { action: 'timeout', seconds: 300 }, caps: { action: 'delete', seconds: 9 }, words: { action: 'escalate', seconds: 60, windowMin: 5 }, evil: { action: 'timeout', seconds: 5 }, repeats: { action: 'nope' } });
    assert.deepEqual(v.errors, []);
    assert.deepEqual(v.value, { links: { action: 'timeout', seconds: 300, windowMin: 10 }, words: { action: 'escalate', seconds: 60, windowMin: 5 } });
    assert.equal(cleanPunish({ links: { action: 'timeout', seconds: 0 } }).errors.length, 1, 'zero seconds is refused');
    assert.equal(cleanPunish({ links: { action: 'timeout', seconds: 1_209_601 } }).errors.length, 1, 'over 14 days is refused');
    assert.equal(cleanPunish({ links: { action: 'timeout', seconds: 30 } }, { platform: 'kick' }).errors.length, 1, 'Kick needs a minute at least');
    assert.equal(cleanPunish({ links: { action: 'timeout', seconds: 90 } }, { platform: 'kick' }).value.links.seconds, 120);
    assert.equal(cleanPunish('x').errors.length, 0);
    assert.equal(usesTimeouts(v.value), true);
    assert.equal(usesTimeouts({}), false);
    assert.deepEqual(PUNISH_RULES, ['words', 'links', 'caps', 'symbols', 'repeats', 'max_len', 'emotes', 'zalgo', 'emote_cap', 'numbers', 'me', 'fake_removal', 'stylised']);   // Wave B add-ons joined the list
    // through the filter save
    const a = cleanAutomodSettings({ caps: true, punish: { caps: { action: 'timeout', seconds: 60 } } });
    assert.equal(a.ok, true);
    assert.deepEqual(a.value.punish, { caps: { action: 'timeout', seconds: 60, windowMin: 10 } });
    assert.equal(cleanAutomodSettings({ punish: { caps: { action: 'timeout', seconds: 30 } } }, {}, { platform: 'kick' }).ok, false);
    assert.deepEqual(cleanAutomodSettings({}).value.punish, {}, 'nothing set: delete only, as before');
});

test('punish: delete by default, timeout, and escalate (first delete, a repeat in the window times out)', () => {
    const viewer = {};
    assert.deepEqual(decidePunishment({ rule: 'links', punish: {}, roles: viewer }), { action: 'delete', seconds: null, protected: false });
    assert.deepEqual(decidePunishment({ rule: 'links', punish: { links: { action: 'timeout', seconds: 30 } }, roles: viewer }), { action: 'timeout', seconds: 30, protected: false });
    let t = 1_000_000;
    const log = createOffenceLog({ now: () => t });
    const settings = { punish: { caps: { action: 'escalate', seconds: 600, windowMin: 10 } } };
    const hit = () => punishFor({ rule: 'caps', settings, roles: viewer, platform: 'twitch', channel: BID, user: '42', offenceLog: log });
    assert.equal(hit().action, 'delete', 'first offence');
    t += 5 * 60_000;
    const second = hit();
    assert.equal(second.action, 'timeout', 'again within 10 minutes');
    assert.equal(second.offence, 2);
    assert.equal(second.seconds, 600);
    t += 11 * 60_000;
    assert.equal(hit().action, 'delete', 'outside the window it starts again');
    // any filter counts as a repeat, and offences are per viewer and channel
    const log2 = createOffenceLog({ now: () => t });
    punishFor({ rule: 'links', settings, roles: viewer, channel: BID, user: '42', offenceLog: log2 });
    assert.equal(punishFor({ rule: 'caps', settings, roles: viewer, channel: BID, user: '42', offenceLog: log2 }).action, 'timeout');
    assert.equal(punishFor({ rule: 'caps', settings, roles: viewer, channel: BID, user: '43', offenceLog: log2 }).action, 'delete');
    assert.equal(punishFor({ rule: 'caps', settings, roles: viewer, channel: '999', user: '42', offenceLog: log2 }).action, 'delete');
    assert.equal(punishText({ action: 'timeout', seconds: 600 }), 'timed out for 10 minutes');
    assert.equal(punishText({ action: 'timeout', seconds: 1 }), 'timed out for 1 second');
    assert.equal(punishText({ action: 'timeout', seconds: 86_400 }), 'timed out for 1 day');
});

test('punish: never the broadcaster or a moderator, and never a group the filters skip', () => {
    const punish = { links: { action: 'timeout', seconds: 60 } };
    const d = (roles, exempt = null, platform = 'twitch') => decidePunishment({ rule: 'links', punish, roles, exempt, platform });
    assert.equal(d({ broadcaster: true }).action, 'delete');
    assert.equal(d({ broadcaster: true }).protected, true);
    assert.equal(d({ mod: true }, { mod: false }).action, 'delete', 'mods filtered (exempt off) are still never timed out');
    assert.equal(d({ mod: true }, { mod: false }, 'kick').action, 'delete');
    assert.equal(d({ vip: true }).action, 'delete', 'Twitch skips VIPs unless told otherwise');
    assert.equal(d({ vip: true }, { vip: false }).action, 'timeout');
    assert.equal(d({ sub: true }, { sub: true }).action, 'delete');
    assert.equal(d({ sub: true }).action, 'timeout');
    assert.equal(mayTimeOut({}, null), true);
    assert.equal(mayTimeOut({ vip: true }, null, 'kick'), true, 'Kick does not skip VIPs by default');
});

test('grant check: ok, and each reason it cannot, with the Connections link', async () => {
    const g = (o, scope = 'moderator:manage:banned_users', id = BID) => grantFor({ store: fakeStore(o), broadcasterId: id, scope });
    const ok = await g({});
    assert.equal(ok.ok, true);
    assert.equal(ok.profileId, 7);
    for (const [o, state] of [[{ linked: false }, 'no_profile'], [{ grant: 'none' }, 'no_grant'], [{ grant: 'reauth' }, 'needs_reauth'], [{ grant: 'other' }, 'other_account'], [{ grant: 'noban' }, 'missing_scope'], [{ throws: true }, 'error']]) {
        const r = await g(o);
        assert.equal(r.ok, false, state);
        assert.equal(r.state, state);
        assert.ok(r.message && r.message.length > 20, state);
        assert.equal(r.reconnectHref, RECONNECT_HREF);
    }
    assert.match((await g({ grant: 'noban' })).message, /time out viewers/);
    assert.equal((await g({ grant: 'nofollow' }, 'moderator:read:followers')).state, 'missing_scope');
    assert.equal((await g({}, 'moderator:manage:banned_users', 'abc')).ok, false);
    assert.ok(!JSON.stringify(ok).includes('token'), 'no token in the answer');
});

test('timeouts: Twitch uses the streamer grant and logs the timeout to the event log; a missing scope is logged, not hidden', async () => {
    const { sb, calls } = fakeSb();
    const user = { id: '555', login: 'spammer', name: 'Spammer' };
    const r = await twitchFilterTimeout({ broadcasterId: BID, user, seconds: 600, rule: 'links', offence: 2, getSb: async () => sb });
    assert.deepEqual(r, { ok: true, error: null });
    assert.equal(calls.bans.length, 1);
    assert.equal(calls.bans[0][0], 7);
    assert.equal(calls.bans[0][1].userId, '555');
    assert.equal(calls.bans[0][1].seconds, 600);
    assert.match(calls.bans[0][1].reason, /chat filter: Links/);
    assert.equal(calls.events.length, 1);
    const [pid, ev] = calls.events[0];
    assert.equal(pid, 7);
    assert.equal(ev.type, 'mod.filter');
    assert.equal(ev.internal, true);
    assert.deepEqual(ev.metadata, { rule: 'links', action: 'timeout', seconds: 600, ok: true, error: null, offence: 2 });

    const missing = fakeSb({ grant: 'noban' });
    const r2 = await twitchFilterTimeout({ broadcasterId: BID, user, seconds: 600, rule: 'caps', getSb: async () => missing.sb });
    assert.equal(r2.ok, false);
    assert.match(r2.error, /Reconnect Twitch/);
    assert.equal(missing.calls.bans.length, 0, 'never tried without the scope');
    assert.equal(missing.calls.events[0][1].metadata.ok, false, 'the failure is in the event log');

    const refused = fakeSb({ banFails: true });
    const r3 = await twitchFilterTimeout({ broadcasterId: BID, user, seconds: 60, rule: 'caps', getSb: async () => refused.sb });
    assert.equal(r3.ok, false);
    assert.match(r3.error, /moderator/);
    assert.equal(refused.calls.events[0][1].metadata.error, 'The user is a moderator');
    assert.match(describeControl({ ...ev, user: { name: 'Spammer' } }), /timed out by the chat filter for 600 s/);
    assert.match(describeControl({ ...refused.calls.events[0][1], user: { name: 'Spammer' } }), /could not time out/);
});

test('timeouts: Kick through the channel bot sign-in, also logged', async () => {
    const bans = [];
    const { sb, calls } = fakeSb();
    sb.store.profilesForChannel = async (platform, id) => (platform === 'kick' && id === '2031209' ? [{ profileId: 7 }] : []);
    const kickApi = { ban: async (c, u, o) => { bans.push([c, u, o]); return { banned: true }; } };
    const r = await kickFilterTimeout({ channelId: '2031209', user: { id: '77', login: 'x', name: 'x' }, seconds: 120, rule: 'words', getSb: async () => sb, kickApi });
    assert.equal(r.ok, true);
    assert.deepEqual(bans, [['2031209', '77', { seconds: 120 }]]);
    assert.equal(calls.events[0][1].platform, 'kick');
    const bad = await kickFilterTimeout({ channelId: '2031209', user: { id: '77' }, seconds: 120, rule: 'words', getSb: async () => sb, kickApi: { ban: async () => { throw new Error('Ban and time out viewers: needs permission'); } } });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /needs permission/);
});

test('timeouts: the event type is registered, raised internally and stored', () => {
    const def = CONTROL_EVENT_TYPES.find((d) => d.type === 'mod.filter');
    assert.ok(def);
    assert.deepEqual(def.platforms, ['twitch', 'kick']);
    assert.ok(INTERNAL_TYPES.includes('mod.filter'));
    const ev = filterEvent({ platform: 'twitch', channelId: 1, user: { id: 5, login: 'A', name: 'A' }, rule: 'caps', seconds: 60, ok: true });
    assert.equal(ev.user.login, 'a');
    assert.equal(ev.message, 'Capital letters');
});

test('the chat bots wire it: punishFor in both, timeouts after the delete, the user id passed on Kick', () => {
    const tw = read('services/certifried-bot/automod.js');
    const ki = read('services/certifried-bot/kick-automod.js');
    assert.match(tw, /punishFor\(\{ rule: d\.rule/);
    assert.ok(tw.indexOf('await deleteMessage(tags') < tw.indexOf('await timeout({ broadcasterId'), 'Twitch deletes first');
    assert.match(ki, /punishFor\(\{ rule: hit\.rule/);
    assert.match(read('services/certifried-bot/command-handler.js'), /channelPk: channel\.id, channelId, userId, messageId/);
});

// ── followers-only giveaways ──

function fakePool({ active = { id: 11, keyword: 'join', title: 'Prize', rules: JSON.stringify({ followersOnly: true, minFollowDays: 0 }) } } = {}) {
    const inserts = [];
    return {
        inserts,
        execute: async (sql, params = []) => {
            if (/FROM tokes_giveaways WHERE channel_id = \? AND status = 'active' ORDER BY/.test(sql)) return [[active]];
            if (/^INSERT IGNORE INTO tokes_giveaway_entries/.test(sql)) { inserts.push(params); return [{ affectedRows: 1 }]; }
            if (/SELECT platform, channel_id FROM tokes_channels/.test(sql)) return [[{ platform: params[0] === 2 ? 'kick' : 'twitch', channel_id: BID }]];
            throw new Error(`unexpected SQL ${sql}`);
        },
    };
}

test('followers: decision and the chat lines', () => {
    const now = Date.parse('2026-11-22T00:00:00Z');
    assert.equal(followDecision({ followersOnly: false }, null, now), 'ok');
    assert.equal(followDecision({ followersOnly: true }, null, now), 'not_follower');
    assert.equal(followDecision({ followersOnly: true }, '2026-11-21T23:00:00Z', now), 'ok');
    assert.equal(followDecision({ followersOnly: true, minFollowDays: 7 }, '2026-11-20T00:00:00Z', now), 'too_new');
    assert.equal(followDecision({ followersOnly: true, minFollowDays: 7 }, '2026-11-01T00:00:00Z', now), 'ok');
    assert.deepEqual(cleanGiveawayRules({ followersOnly: 'true', minFollowDays: 999, ...WG }), { eligible: 'everyone', subLuck: 1, skipWinnersDays: 0, followersOnly: true, minFollowDays: 365, ...WG });
    assert.match(refusalLine('not_follower', {}, 'wren'), /^@wren this giveaway is for followers/);
    assert.match(refusalLine('too_new', { followersOnly: true, minFollowDays: 3 }, 'wren'), /at least 3 days/);
    assert.match(refusalLine('follow_check_failed', {}, 'wren'), /not entered yet/);
    assert.equal(refusalLine('already', {}, 'wren'), null);
});

test('followers: scope present, follower in, others out, one lookup per viewer per giveaway', async () => {
    const { sb, calls } = fakeSb();
    const pool = fakePool();
    const G = makeGiveaways({ pool, followCheck: makeTwitchFollowCheck({ pool, getSb: async () => sb }) });
    assert.equal(await G.tryEnter(1, 'join', '555', 'fan', {}), 'entered');
    assert.equal(pool.inserts.length, 1);
    assert.equal(await G.tryEnter(1, 'join', '666', 'lurker', {}), 'not_follower');
    assert.equal(await G.tryEnter(1, 'join', '666', 'lurker', {}), 'not_follower');
    assert.equal(pool.inserts.length, 1, 'nobody else written');
    assert.equal(calls.follows.length, 2, 'cached per viewer for the giveaway');
    const [pid, method, p, need] = calls.follows[0];
    assert.deepEqual([pid, method, p, need], [7, 'GET', '/channels/followers', ['moderator:read:followers']]);
    assert.equal(await G.tryEnter(1, 'join', '1', 'me', { broadcaster: true }), 'entered', 'the broadcaster is not checked');
    assert.equal(calls.follows.length, 2);
});

test('followers: minimum follow age', async () => {
    const { sb } = fakeSb({ followedAt: new Date(Date.now() - 2 * 86_400_000).toISOString() });
    const pool = fakePool({ active: { id: 12, keyword: 'join', title: 'P', rules: JSON.stringify({ followersOnly: true, minFollowDays: 7 }) } });
    const G = makeGiveaways({ pool, followCheck: makeTwitchFollowCheck({ pool, getSb: async () => sb }) });
    assert.equal(await G.tryEnter(1, 'join', '555', 'fan', {}), 'too_new');
    assert.equal(pool.inserts.length, 0);
});

test('followers: scope missing and API errors fail closed, and errors are not remembered', async () => {
    const missing = fakeSb({ grant: 'nofollow' });
    const pool = fakePool();
    const G = makeGiveaways({ pool, followCheck: makeTwitchFollowCheck({ pool, getSb: async () => missing.sb }) });
    assert.equal(await G.tryEnter(1, 'join', '555', 'fan', {}), 'follow_check_failed');
    assert.equal(missing.calls.follows.length, 0, 'Twitch is not even asked without the scope');
    assert.equal(pool.inserts.length, 0, 'not let in');

    const down = fakeSb({ apiError: true });
    const pool2 = fakePool();
    const G2 = makeGiveaways({ pool: pool2, followCheck: makeTwitchFollowCheck({ pool: pool2, getSb: async () => down.sb }) });
    assert.equal(await G2.tryEnter(1, 'join', '555', 'fan', {}), 'follow_check_failed');
    assert.equal(await G2.tryEnter(1, 'join', '555', 'fan', {}), 'follow_check_failed');
    assert.equal(down.calls.follows.length, 2, 'an error is asked again next time, never cached as "follows"');
    assert.equal(pool2.inserts.length, 0);

    // no checker at all, a Kick channel, a malformed answer
    assert.equal(await makeGiveaways({ pool: fakePool() }).tryEnter(1, 'join', '555', 'fan', {}), 'follow_check_failed');
    const okSb = fakeSb();
    const kickPool = fakePool();
    assert.equal(await makeGiveaways({ pool: kickPool, followCheck: makeTwitchFollowCheck({ pool: kickPool, getSb: async () => okSb.sb }) }).tryEnter(2, 'join', '555', 'fan', {}), 'follow_check_failed');
    assert.equal(await makeGiveaways({ pool: fakePool(), followCheck: async () => ({ follows: 'yes' }) }).tryEnter(1, 'join', '555', 'fan', {}), 'follow_check_failed');
    assert.equal(await makeGiveaways({ pool: fakePool(), followCheck: async () => ({ follows: true, followedAt: 'junk' }) }).tryEnter(1, 'join', '555', 'fan', {}), 'follow_check_failed');
});

test('followers: only the documented Helix endpoint; never user:read:follows or private GQL', () => {
    for (const f of ['services/certifried-bot/giveaway.js', 'core/stream-bot/channel-grant.js', 'dashboard/routes/studio-web-tools.js', 'dashboard/public/js/studio-web/giveaways.js']) {
        const src = read(f);
        const code = src.split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');   // comments may say "never user:read:follows"
        assert.ok(!/user:read:follows/.test(code), f);
        assert.ok(!/gql\.twitch\.tv/i.test(src), f);
    }
});

// ── the pages' APIs ──

const OWNER = '100000000000000777';
function toolsApp(sbOpts = {}) {
    const writes = [];
    const opens = [];
    const rows = [{ id: 31, channel_id: BID, channel_name: 'maplehollow_tv', features_enabled: JSON.stringify({ automod: { links: true } }) }];
    const db = {
        execute: async (sql, params = []) => {
            if (/FROM tokes_channels WHERE platform = 'twitch' AND channel_id = \?/.test(sql)) return [rows.filter((r) => r.channel_id === String(params[0]))];
            if (/SELECT channel_name, features_enabled FROM tokes_channels WHERE id = \?/.test(sql)) return [rows];
            if (/^UPDATE tokes_channels SET features_enabled/.test(sql)) { writes.push(params); return [{ affectedRows: 1 }]; }
            throw new Error(`unexpected SQL ${sql}`);
        },
    };
    const store = { ...fakeStore(sbOpts), ensureProfile: async () => ({ id: 7, settings: {} }), getProfileByOwner: async () => ({ id: 7 }), listChannels: async () => [{ platform: 'twitch', platform_user_id: BID, login: 'maplehollow_tv' }] };
    const gw = { current: async () => null, history: async () => [], detail: async () => null, open: async (c, v) => { opens.push(v); return { ok: true, id: 1 }; } };
    const a = express();
    a.use((req, res, next) => { req.isAuthenticated = () => true; req.user = { id: OWNER, username: 'juniper' }; next(); });
    a.use('/', createStudioToolsRouter({ getSb: async () => ({ store }), db, gw, clearFilterCache: () => {} }));
    return { a, writes, opens };
}
function req(a, method, url, body) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const data = body === undefined ? null : JSON.stringify(body);
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
                let s = '';
                res.on('data', (c) => { s += c; });
                res.on('end', () => { srv.close(); resolve({ status: res.statusCode, body: JSON.parse(s || '{}') }); });
            });
            r.on('error', (e) => { srv.close(); reject(e); });
            if (data) r.write(data);
            r.end();
        });
    });
}

test('filters page: each channel says whether timeouts can run; a timeout without the scope is refused, nothing written', async () => {
    const no = toolsApp({ grant: 'noban' });
    const g = await req(no.a, 'GET', '/stream/bot/api/chat-filters');
    assert.equal(g.body.channels[0].timeouts.ok, false);
    assert.equal(g.body.channels[0].timeouts.reconnectHref, '/stream/bot/connections');
    const s = await req(no.a, 'PUT', `/stream/bot/api/chat-filters/${BID}`, { automod: { links: true, punish: { links: { action: 'timeout', seconds: 60 } } } });
    assert.equal(s.status, 409);
    assert.equal(s.body.error, 'timeouts_unavailable');
    assert.match(s.body.message, /^Not saved: .*Reconnect Twitch/);
    assert.equal(no.writes.length, 0);
    assert.equal((await req(no.a, 'PUT', `/stream/bot/api/chat-filters/${BID}`, { automod: { links: true } })).status, 200, 'delete-only saves still work');

    const yes = toolsApp();
    assert.equal((await req(yes.a, 'GET', '/stream/bot/api/chat-filters')).body.channels[0].timeouts.ok, true);
    const ok = await req(yes.a, 'PUT', `/stream/bot/api/chat-filters/${BID}`, { automod: { links: true, punish: { links: { action: 'escalate', seconds: 300, windowMin: 5 } } } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(JSON.parse(yes.writes[0][0]).punish, { links: { action: 'escalate', seconds: 300, windowMin: 5 } });
    const bad = await req(yes.a, 'PUT', `/stream/bot/api/chat-filters/${BID}`, { automod: { punish: { links: { action: 'timeout', seconds: 0 } } } });
    assert.equal(bad.status, 400);
    const t1 = await req(yes.a, 'POST', `/stream/bot/api/chat-filters/${BID}/try`, { text: 'see example.com', automod: { links: true, punish: { links: { action: 'escalate', seconds: 300 } } } });
    assert.equal(t1.body.punishment.action, 'delete');
    const t2 = await req(yes.a, 'POST', `/stream/bot/api/chat-filters/${BID}/try`, { text: 'see example.com', repeat: true, automod: { links: true, punish: { links: { action: 'escalate', seconds: 300 } } } });
    assert.equal(t2.body.punishment.action, 'timeout');
    assert.match(t2.body.message, /timed out for 5 minutes/);
    const t3 = await req(yes.a, 'POST', `/stream/bot/api/chat-filters/${BID}/try`, { text: 'see example.com', role: 'mod', automod: { links: true, exempt: { mod: false }, punish: { links: { action: 'timeout', seconds: 300 } } } });
    assert.equal(t3.body.punishment.action, 'delete', 'a moderator is never timed out');
});

test('giveaways page: followers only is refused without the scope, opened with it', async () => {
    const no = toolsApp({ grant: 'nofollow' });
    const g = await req(no.a, 'GET', '/stream/bot/api/giveaways');
    assert.equal(g.body.followGate.ok, false);
    assert.match(g.body.followGate.message, /check who follows you/);
    const o = await req(no.a, 'POST', `/stream/bot/api/giveaways/${BID}/open`, { title: 'Prize', keyword: 'join', rules: { followersOnly: true } });
    assert.equal(o.status, 409);
    assert.equal(o.body.error, 'follow_check_unavailable');
    assert.equal(no.opens.length, 0, 'not opened, so nobody gets in unchecked');
    assert.equal((await req(no.a, 'POST', `/stream/bot/api/giveaways/${BID}/open`, { title: 'Prize', keyword: 'join', rules: {} })).status, 200, 'a normal giveaway still opens');

    const yes = toolsApp();
    assert.equal((await req(yes.a, 'GET', '/stream/bot/api/giveaways')).body.followGate.ok, true);
    const ok = await req(yes.a, 'POST', `/stream/bot/api/giveaways/${BID}/open`, { title: 'Prize', keyword: 'join', rules: { followersOnly: true, minFollowDays: 30 } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(yes.opens[0].rules, { eligible: 'everyone', subLuck: 1, skipWinnersDays: 0, followersOnly: true, minFollowDays: 30, ...WG });
});

// ── preview of custom alert code ──

test('code preview: the frame document for unsaved code carries its own policy and the bootstrap', () => {
    const media = `https://certifriedmultitool.com/stream/bot/widget-media/4/${'a'.repeat(43)}/`;
    const doc = codePreviewDocument({ html: '<div id="x"></div>', css: '#x{color:red}', js: 'CertiFried.on("alert", function (a) {});' }, { mediaBase: media, hostOrigins: ['https://certifriedmultitool.com'] });
    const csp = previewMetaCsp(media);
    assert.ok(!/sandbox|frame-ancestors/.test(csp));
    for (const d of ["connect-src 'none'", "form-action 'none'", "frame-src 'none'", "default-src 'none'", `img-src data: blob: ${media}`]) assert.ok(csp.includes(d), d);
    assert.ok(doc.includes('<meta http-equiv="Content-Security-Policy" content="'));
    assert.ok(doc.indexOf('http-equiv') < doc.indexOf('<script>'), 'the policy comes before any script');
    assert.ok(doc.includes('window.CertiFried=Object.freeze'));
    assert.ok(doc.includes('<div id="x"></div>') && doc.includes('#x{color:red}') && doc.includes('CertiFried.on("alert"'));
    assert.ok(doc.includes('["https://certifriedmultitool.com"]'), 'only the editor page may talk to it');
    const a = codedAlertView({ id: 'p1', key: 'cheer', title: 'MapleFan_88 cheered 500 Bits', name: 'MapleFan_88', amount: 500, media: { kind: 'image', src: 'media/0123456789abcdef' }, tts: { src: 'x' }, sound: { src: 'y' } });
    assert.equal(a.title, 'MapleFan_88 cheered 500 Bits');
    assert.equal(a.amount, 500);
    assert.ok(!('tts' in a) && !('sound' in a), 'the same fields the overlay page hands over, no sound addresses');
});

function fakePage() {
    const made = [];
    const listeners = {};
    const posted = [];
    const timers = [];
    const node = (tag) => {
        const n = { tag, attrs: {}, children: [], style: {}, hidden: true, clientWidth: 960, firstChild: null,
            setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k]; },
            appendChild(c) { this.children.push(c); this.firstChild = this.children[0]; return c; },
            removeChild(c) { this.children = this.children.filter((x) => x !== c); this.firstChild = this.children[0] || null; return c; } };
        if (tag === 'iframe') n.contentWindow = { postMessage: (m, o) => posted.push([m, o]) };
        made.push(n);
        return n;
    };
    const window = {
        document: { createElement: node },
        addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
        setTimeout: (fn, ms) => { timers.push([fn, ms]); return timers.length; }, clearTimeout: () => {},
    };
    return { window, made, listeners, posted, timers, stage: node('div') };
}

test('code preview: the editor makes a sandbox="allow-scripts" srcdoc frame and calls only preview-alert, never the save', async () => {
    const page = fakePage();
    vm.runInNewContext(read('dashboard/public/js/stream-bot-code-preview.js'), { window: page.window, String, Number, Math });
    const P = page.window.SboCodePreview;
    const calls = [];
    const said = [];
    const call = async (method, url, body) => { calls.push([method, url, body]); return { ok: true, data: { codeDoc: '<!DOCTYPE html><p>hi</p>', codedAlert: { id: 'p1', title: 'Wren followed', durationMs: 4000 }, media: [{ name: 'logo', id: 'f1' }] } }; };
    const config = { general: { code: { enabled: false, html: '<p>hi</p>' } } };
    const f = await P.run({ call, api: '/stream/bot/api/overlays/4', key: 'raid', config, stage: page.stage, say: (t, k) => said.push([t, k]) });
    assert.deepEqual(calls.map((c) => [c[0], c[1]]), [['POST', '/stream/bot/api/overlays/4/preview-alert']], 'one request, the preview');
    assert.equal(calls[0][2].code, true);
    assert.equal(calls[0][2].alert, 'raid');
    assert.equal(calls[0][2].config, config, 'the unsaved settings');
    assert.equal(f.tag, 'iframe');
    assert.equal(f.attrs.sandbox, 'allow-scripts', 'scripts only: no allow-same-origin, popups, forms or top navigation');
    assert.equal(f.srcdoc, '<!DOCTYPE html><p>hi</p>');
    assert.equal(f.attrs.src, undefined, 'srcdoc, not an address');
    assert.equal(page.stage.children[0], f);
    assert.equal(page.stage.hidden, false);
    assert.equal(said.at(-1)[1], 'ok');
    // a message from anything but its own frame is ignored; its 'ready' gets hello and the sample alert, then alert_end
    const onMsg = page.listeners.message[0];
    onMsg({ source: {}, data: { cf: 1, kind: 'ready' } });
    assert.equal(page.posted.length, 0);
    onMsg({ source: f.contentWindow, data: { cf: 1, kind: 'ready' } });
    assert.deepEqual(page.posted.map((p) => p[0].kind), ['hello', 'alert']);
    assert.deepEqual(page.posted[0][0].media, [{ name: 'logo', id: 'f1' }]);
    assert.equal(page.posted[1][0].alert.title, 'Wren followed');
    assert.equal(page.timers.at(-1)[1], 4000);
    page.timers.at(-1)[0]();
    assert.equal(page.posted.at(-1)[0].kind, 'alert_end');
    // an unknown sample falls back to a follow; a failed build says why and makes no frame
    const page2 = fakePage();
    vm.runInNewContext(read('dashboard/public/js/stream-bot-code-preview.js'), { window: page2.window, String, Number, Math });
    const c2 = [];
    const r2 = await page2.window.SboCodePreview.run({ call: async (m, u, b) => { c2.push(b); return { ok: false, data: { error: 'Alert box custom code: the JS is longer than 64,000 characters.' } }; }, api: '/x', key: 'evil', config: {}, stage: page2.stage, say: () => {} });
    assert.equal(r2, null);
    assert.equal(c2[0].alert, 'follow');
    assert.equal(page2.made.filter((n) => n.tag === 'iframe').length, 0);

    // the source: never allow-same-origin, no markup from strings; the editor wiring calls run() only (no PUT in that handler)
    const src = read('dashboard/public/js/stream-bot-code-preview.js');
    assert.ok(!/allow-same-origin/.test(src.replace(/no allow-same-origin/g, '')));
    assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(src));
    const ed = read('dashboard/public/js/stream-bot-overlays.js');
    const block = ed.slice(ed.indexOf("getElementById('sbo-code-preview')"), ed.indexOf("getElementById('sbo-code-example')"));
    assert.ok(block.includes('SboCodePreview.run'));
    assert.ok(!/'PUT'|\/key'|\/test'/.test(block), 'the preview never saves or tests the live overlay');
    const view = read('dashboard/views/stream-bot/overlay-edit.ejs');
    assert.ok(view.includes('id="sbo-code-preview"') && view.includes('id="sbo-code-sample"') && view.includes('/js/stream-bot-code-preview.js'));
    for (const k of ['follow', 'sub', 'cheer', 'raid', 'tip']) assert.ok(view.includes(`<option value="${k}">`), k);
    // the route: the code document only on request, and that route has no write in it
    const route = read('dashboard/routes/stream-bot-overlays.js');
    const pr = route.slice(route.indexOf("router.post('/stream/bot/api/overlays/:id/preview-alert'"), route.indexOf("router.put('/stream/bot/api/overlays/:id'"));
    assert.ok(pr.includes('codePreviewDocument(') && pr.includes("req.body?.code !== true"));
    assert.ok(!/ostore\.update|invalidate\(|\.test\(o|sendAll|setSettingsKey/.test(pr), 'nothing saved, nothing sent to the overlay');
});
