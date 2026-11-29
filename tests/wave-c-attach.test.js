import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachEffects } from '../core/stream-bot/effects/index.js';
import { createFeed } from '../core/stream-bot/feed.js';
import { createGameVotes, parseVote } from '../core/stream-bot/effects/votes.js';
import { cleanVote } from '../core/stream-bot/effects/settings.js';
import { STUDIO_GAME_ACTIONS, serverSteps } from '../core/stream-bot/effects/steps.js';
import { createYouTubeApi } from '../core/stream-bot/youtube/api.js';
import * as actions from '../core/stream-bot/actions.js';

/*
 * Wave C wired together (core/stream-bot/effects/index.js attachEffects) on a fake stream bot: chat !fx charges loyalty points
 * through the viewer service and runs the effect's automation; Studio's "no" refunds; a linked channel point redemption is
 * fulfilled or cancelled; YouTube chat is answered and never charged; Studio's game-mod menu reports hide effects; moderators
 * switch reward groups from chat; the game vote counts !gamevote and raises poll events. Everything is a fake: nothing reaches
 * Twitch, Kick, YouTube, a chat, a database or a PC.
 */
const OWNER = '111111111111111111';
const tick = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const chat = (id, login, text, platform = 'twitch', roles = []) => ({ platform, type: 'chat', channelId: platform === 'twitch' ? '900000001' : platform === 'kick' ? '700' : 'UCchan',
    user: { id: String(id), login, name: login, roles }, message: text, metadata: { messageId: `m-${id}` } });

function memEffectStore() {
    const rows = new Map();
    let n = 0;
    return {
        rows,
        available: async () => true,
        add: async (pid, r) => { const id = ++n; rows.set(id, { ...r, id, profileId: pid, at: new Date(r.at).toISOString() }); return id; },
        update: async (pid, id, f) => { const r = rows.get(Number(id)); if (r) { if (f.status) r.status = f.status; if (f.detail !== undefined) r.detail = f.detail; } return 1; },
        get: async (pid, id) => rows.get(Number(id)) || null,
        list: async () => [...rows.values()].reverse(),
        interrupted: async () => [...rows.values()].filter((r) => ['queued', 'running'].includes(r.status)),
    };
}

async function setup({ studio = true, ack = 'acked', automationSteps = [{ type: 'game.rcon', server: 'mc', command: 'say hi' }], balance = 1000 } = {}) {
    const calls = [];
    const raised = [];
    const profile = { id: 7, enabled: true, ownerDiscordId: OWNER, settings: {} };
    const chans = [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv' }, { platform: 'kick', platform_user_id: '700', login: 'maplehollow' }, { platform: 'youtube', platform_user_id: 'UCchan', login: 'Maple' }];
    const automations = [{ id: 41, name: 'Say hi in Minecraft', enabled: true, trigger_type: 'manual', actions: automationSteps }];
    const balances = new Map();
    const feed = createFeed();
    let handlers = { onRequest: async () => { throw Object.assign(new Error('Unknown method'), { code: 'unknown_method' }); } };
    const box = {
        store: {
            prefix: 'stream_bot_', getProfile: async (id) => (Number(id) === 7 ? profile : null),
            setSettingsKey: async (pid, k, v) => { profile.settings[k] = v == null ? null : JSON.parse(JSON.stringify(v)); },
            getAutomation: async (pid, id) => automations.find((a) => a.id === Number(id)) || null, listAutomations: async () => automations,
        },
        feed, logger: null, pool: { query: async () => [[]] },
        hub: {
            use: (h) => { handlers = { ...handlers, ...h }; },
            handler: (n) => handlers[n] || null,
            hasDevice: (pid, target, cap) => studio && target === 'studio' && (!cap || ['gameserver', 'emulator', 'gameconnector', 'obs'].includes(cap)),
            onAck: (id, fn) => { setImmediate(() => fn({ id, status: ack, error: ack === 'acked' ? null : 'rcon_auth_failed' })); return () => {}; },
        },
        io: { channelsFor: async () => chans, sendChat: async (m) => { calls.push(['chat', m.platform, m.text]); return { ok: true }; }, streamInfo: async () => ({ live: true, category: 'Minecraft', title: 'chill' }) },
        ingest: { internal: async (pid, ev) => { raised.push(ev); return 1; }, allowInternal: () => {} },
        engine: {
            runAutomation: async (p, a, ev, o) => {
                calls.push(['run', a.id, o.source, o.manual, o.vars['args.option'], o.vars['args.quantity']]);
                return { runId: 501, status: 'ok', steps: a.actions.map((s, i) => ({ at: String(i + 1), type: s.type, status: 'sent', dispatchId: `d-${i}` })) };
            },
        },
        viewers: { service: {
            ensureViewer: async (pid, ev) => (ev.platform === 'youtube' ? null : { id: Number(ev.user.id) + 100 }),
            changePoints: async (pid, vid, amount, o) => {
                const b = balances.has(vid) ? balances.get(vid) : balance;
                if (o.strict && b + amount < 0) return { ok: false, error: 'not_enough', balance: b };
                balances.set(vid, b + amount);
                calls.push(['points', vid, amount, o.kind]);
                return { ok: true, balance: b + amount };
            },
        } },
        control: {
            twitch: { updateRedemption: async (pid, o) => { calls.push(['twitch.redemption', o.redemptionId, o.status]); }, updateReward: async (pid, id, b) => { calls.push(['twitch.reward', id, b.is_enabled]); } },
            kick: { redemption: async (ch, id, ok) => { calls.push(['kick.redemption', id, ok]); }, updateReward: async (ch, id, b) => { calls.push(['kick.reward', id, b.is_enabled]); } },
        },
        youtube: null,
    };
    const estore = memEffectStore();
    const fx = await attachEffects(box, { estore });
    box.effects = fx;
    await fx.saveEffects(profile, [{ name: 'Say hi', key: 'hi', automationId: 41, price: 200, twitchRewardId: 'rw-tw', kickRewardId: 'rw-kick', connectorCode: 'say_hi' }]);
    await fx.saveBoard(profile, { on: true, gapSeconds: 0, userCooldownSeconds: 0 });
    const publish = async (ev) => { feed.publish(7, { occurredAt: new Date().toISOString(), metadata: {}, ...ev }); await tick(); };
    return { box, fx, calls, raised, profile, balances, estore, publish, request: (m, p = {}) => handlers.onRequest({ profileId: 7 }, m, p) };
}

test('!fx in Twitch chat holds the points, runs the effect\'s automation with the choice and number, and keeps the points when Studio says yes', async () => {
    const t = await setup();
    await t.publish(chat(1, 'viewer1', '!fx hi'));
    assert.deepEqual(t.calls.filter((c) => c[0] === 'points'), [['points', 101, -200, 'effect']]);
    assert.deepEqual(t.calls.find((c) => c[0] === 'run'), ['run', 41, 'effect', true, '', '1']);
    assert.equal([...t.estore.rows.values()][0].status, 'done');
    assert.ok(t.calls.some((c) => c[0] === 'chat' && c[1] === 'twitch' && /Say hi is queued for 200 points/.test(c[2])));
    assert.ok(t.raised.some((e) => e.type === 'effect.done' && e.metadata.status === 'done'));
});

test('Studio answering "no" (or not connected) refunds the viewer', async () => {
    const t = await setup({ ack: 'failed' });
    await t.publish(chat(2, 'viewer2', '!fx hi'));
    assert.deepEqual(t.calls.filter((c) => c[0] === 'points').map((c) => c[2]), [-200, 200]);
    const row = [...t.estore.rows.values()][0];
    assert.equal(row.status, 'refunded');
    assert.match(row.detail, /rcon_auth_failed/);
    const off = await setup({ studio: false });
    await off.publish(chat(3, 'viewer3', '!fx hi', 'kick'));
    assert.deepEqual(off.calls.filter((c) => c[0] === 'points').map((c) => c[2]), [-200, 200]);
    assert.equal(off.calls.filter((c) => c[0] === 'run').length, 0, 'not even started without Studio');
    assert.match([...off.estore.rows.values()][0].detail, /CertiFried Studio is not connected/);
});

test('YouTube chat: the viewer is told points are Twitch and Kick only; nothing is charged or run', async () => {
    const t = await setup();
    await t.publish(chat('UCviewer', 'ytviewer', '!fx hi', 'youtube'));
    assert.equal(t.calls.filter((c) => c[0] === 'points' || c[0] === 'run').length, 0);
    const reply = t.calls.find((c) => c[0] === 'chat');
    assert.equal(reply[1], 'youtube');
    assert.match(reply[2], /YouTube viewers do not earn or spend/);
    assert.equal(t.estore.rows.size, 0);
    await t.publish(chat('UCother', 'another', '!fx hi', 'youtube'));
    assert.equal(t.calls.filter((c) => c[0] === 'chat').length, 1, 'YouTube is answered at most once a minute (quota)');
});

test('a linked channel point redemption runs the effect: Twitch fulfilled on success; Kick rejected (refunded) when it fails', async () => {
    const t = await setup();
    await t.publish({ platform: 'twitch', type: 'redemption', channelId: '900000001', user: { id: '9', login: 'nine', name: 'nine', roles: [] }, message: null,
        metadata: { reward: 'Say hi', rewardId: 'rw-tw', redemptionId: 'red-1', status: 'unfulfilled' } });
    assert.deepEqual(t.calls.filter((c) => c[0] === 'twitch.redemption'), [['twitch.redemption', 'red-1', 'FULFILLED']]);
    assert.equal(t.calls.filter((c) => c[0] === 'points').length, 0, 'loyalty points untouched');
    const k = await setup({ ack: 'failed' });
    await k.publish({ platform: 'kick', type: 'redemption', channelId: '700', user: { id: '8', login: 'eight', name: 'eight', roles: [] }, metadata: { reward: 'Say hi', rewardId: 'rw-kick', redemptionId: 'red-2' } });
    assert.deepEqual(k.calls.filter((c) => c[0] === 'kick.redemption'), [['kick.redemption', 'red-2', false]]);
    // A reward that is not linked to an effect is left alone.
    await t.publish({ platform: 'twitch', type: 'redemption', channelId: '900000001', user: { id: '9', login: 'nine' }, metadata: { rewardId: 'other', redemptionId: 'red-3' } });
    assert.equal(t.calls.filter((c) => c[0] === 'twitch.redemption').length, 1);
});

test('Studio\'s game connector reports: an effect the mod marks not selectable is refused; game events become triggers', async () => {
    const t = await setup();
    const r = await t.request('games.menu', { items: [{ code: 'say_hi', status: 0x83 }] });
    assert.equal(r.updated, 1);
    await t.publish(chat(4, 'viewer4', '!fx hi'));
    assert.equal(t.calls.filter((c) => c[0] === 'run').length, 0);
    assert.ok(t.calls.some((c) => c[0] === 'chat' && /cannot be used in the game right now/.test(c[2])));
    const e = await t.request('games.event', { game: 'Some mod', name: 'boss_defeated', value: 3 });
    assert.equal(e.ok, true);
    const ev = t.raised.find((x) => x.type === 'game.event');
    assert.equal(ev.platform, 'studio');
    assert.equal(ev.metadata.value, '3');
    const list = await t.request('games.effects', {});
    assert.deepEqual(list.effects, [{ key: 'hi', name: 'Say hi', code: 'say_hi' }]);
    for (let i = 0; i < 30; i++) await t.request('games.event', { name: 'spam' });
    assert.ok(t.raised.filter((x) => x.type === 'game.event').length <= 20, 'at most 20 game events in 10 s');
    await assert.rejects(t.request('nope.method', {}), /Unknown method/);
});

test('moderators switch a reward group from chat; viewers cannot', async () => {
    const t = await setup();
    await t.fx.saveRules(t.profile, { rules: [{ platform: 'twitch', rewardId: 'rw-tw', title: 'Say hi', mode: 'group', group: 'boss' }, { platform: 'kick', rewardId: 'rw-kick', title: 'Say hi', mode: 'group', group: 'boss' }] });
    await t.publish(chat(5, 'viewer5', '!rewards on boss'));
    assert.equal(t.calls.filter((c) => c[0].endsWith('.reward')).length, 0);
    await t.publish(chat(6, 'mod6', '!rewards on boss', 'twitch', ['moderator']));
    assert.deepEqual(t.calls.filter((c) => c[0].endsWith('.reward')), [['twitch.reward', 'rw-tw', true], ['kick.reward', 'rw-kick', true]]);
    assert.equal(t.profile.settings.rewardRules.groups.boss, true);
    assert.ok(t.calls.some((c) => c[0] === 'chat' && /boss: 2 reward\(s\) switched on/.test(c[2])));
});

test('the board\'s own steps: open, pause and close from an automation', async () => {
    const t = await setup();
    const step = actions.actionType('effects.board');
    assert.ok(step, 'registered');
    let r = await step.execute({ what: 'pause' }, { profile: t.profile, dryRun: false });
    assert.equal(r.status, 'ok');
    assert.equal(t.fx.settingsFor(t.profile).board.paused, true);
    r = await step.execute({ what: 'close' }, { profile: t.profile, dryRun: false });
    assert.equal(t.fx.settingsFor(t.profile).board.on, false);
    await t.publish(chat(7, 'viewer7', '!fx hi'));
    assert.equal(t.calls.filter((c) => c[0] === 'points').length, 0, 'a closed board ignores !fx');
});

test('Studio steps are validated: a server name, a command; emulator memory in hex; a game code', () => {
    const v = actions.validateActions([{ type: 'game.rcon', server: 'My MC server', command: 'weather rain' }]);
    assert.equal(v.ok, true, v.errors.join());
    assert.equal(actions.actionType('game.rcon').capability, 'gameserver');
    assert.equal(actions.validateActions([{ type: 'game.rcon', server: '', command: '' }]).errors.length, 2);
    assert.equal(actions.validateActions([{ type: 'game.emulator', emulator: 'retroarch', command: 'write_memory', address: '7E0DBE', bytes: '09 0x63' }]).ok, true);
    assert.equal(actions.validateActions([{ type: 'game.emulator', emulator: 'retroarch', command: 'write_memory', address: 'zz', bytes: 'hello' }]).errors.length, 2);
    assert.equal(actions.validateActions([{ type: 'game.effect', code: 'spawn_creeper', duration: 30 }]).ok, true);
    assert.equal(actions.validateActions([{ type: 'game.effect', code: 'bad code!' }]).ok, false);
    assert.ok(STUDIO_GAME_ACTIONS.every((d) => d.target === 'studio' && d.capability.length <= 20));
    const yt = serverSteps({ board: () => null, youtube: () => null }).find((d) => d.type === 'youtube.poll');
    const errs = [];
    const out = {};
    yt.validate({ question: 'Next game?', choices: 'A\nB\nC\nD\nE' }, out, (m) => errs.push(m));
    assert.match(errs[0], /2 to 4 choices/);
});

test('the game vote: !gamevote by number or name on every platform, one vote each, poll events for the overlay, the winner', async () => {
    const raised = [];
    const said = [];
    const store = { setSettingsKey: async (pid, k, v) => { profile.settings[k] = JSON.parse(JSON.stringify(v)); } };
    const profile = { id: 7, settings: {} };
    const votes = createGameVotes({ store, raise: (pid, ev) => raised.push(ev), say: async (p, text) => said.push(text) });
    const v = cleanVote({ games: 'Hollow Knight\nCeleste\nTerraria\nFortnite', blacklist: 'fortnite', minutes: 60 });
    assert.equal(v.ok, true);
    assert.deepEqual(v.value.games, ['Hollow Knight', 'Celeste', 'Terraria'], 'the never list is left out');
    assert.equal(cleanVote({ games: 'One' }).ok, false);
    assert.equal((await votes.start(profile, v.value)).ok, true);
    assert.match(said[0], /!gamevote/);
    assert.equal(raised[0].type, 'poll.begin');
    assert.equal(parseVote('!gamevote 2', 'gamevote', v.value.games), 1);
    assert.equal(parseVote('!gamevote hollow', 'gamevote', v.value.games), 0);
    assert.equal(parseVote('!gamevote 9', 'gamevote', v.value.games), null);
    votes.onChat(profile, chat(1, 'a', '!gamevote 2'));
    votes.onChat(profile, chat(2, 'b', '!gamevote celeste', 'kick'));
    votes.onChat(profile, chat('UC3', 'c', '!gamevote terraria', 'youtube'));
    votes.onChat(profile, chat(1, 'a', '!gamevote 3'));   // a changes their vote
    const view = votes.view(profile);
    assert.deepEqual(view.choices.map((c) => c.votes), [0, 1, 2]);
    assert.equal(view.total, 3);
    const end = await votes.end(profile, 'completed');
    assert.equal(end.winner, 'Terraria');
    const last = raised[raised.length - 1];
    assert.equal(last.type, 'poll.end');
    assert.equal(last.metadata.gameVote, true);
    assert.equal(profile.settings.gameVote.open, false);
    assert.equal(votes.view({ ...profile }).last.winner, 'Terraria');
});

test('YouTube polls (mocked): a pollEvent insert with 2 to 4 choices, and transition to closed', async () => {
    const seen = [];
    const api = createYouTubeApi({ fetchImpl: async (url, o) => { seen.push({ url, method: o.method, body: o.body ? JSON.parse(o.body) : null }); return { ok: true, status: 200, json: async () => ({ id: 'poll-msg-1' }) }; } });
    const r = await api.createPoll('tok', 'chat-1', 'Next game?', ['A', 'B', 'C'], 7);
    assert.equal(r.id, 'poll-msg-1');
    assert.equal(seen[0].method, 'POST');
    assert.match(seen[0].url, /\/youtube\/v3\/liveChat\/messages\?part=snippet$/);
    assert.deepEqual(seen[0].body, { snippet: { liveChatId: 'chat-1', type: 'pollEvent', pollDetails: { metadata: { questionText: 'Next game?', options: [{ optionText: 'A' }, { optionText: 'B' }, { optionText: 'C' }] } } } });
    await api.closePoll('tok', 'poll-msg-1', 7);
    const u = new URL(seen[1].url);
    assert.equal(u.pathname, '/youtube/v3/liveChat/messages/transition');
    assert.deepEqual(Object.fromEntries(u.searchParams), { id: 'poll-msg-1', status: 'closed', part: 'snippet' });
});
