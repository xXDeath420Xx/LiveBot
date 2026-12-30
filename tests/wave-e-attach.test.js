import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachAiChat, parseModCommand, questionOf } from '../core/stream-bot/ai-chat/index.js';
import { createAiRouter } from '../core/stream-bot/ai-chat/router.js';
import { createFeed } from '../core/stream-bot/feed.js';
import { actionType } from '../core/stream-bot/actions.js';

/*
 * Wave E wired into a fake stream bot (core/stream-bot/ai-chat/index.js): !ask and @mentions answered through a mocked model chain
 * (which model answered), the output gate holding back a bad answer, the mods' pause and off switch, spoiler / backseat /
 * harassment handling with mocked classifiers, YouTube's gate, and what Gemini is sent. Chat, moderation and models are fakes:
 * nothing is sent, removed or asked anywhere real.
 */
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const OWN = '900000001';
const PC = 'http://127.0.0.1:11434';
const S2 = 'http://127.0.0.1:11435';

async function fakeBox({ settings = {}, live = true, category = 'Elden Ring', down = [], reply = null, guardReply = null, screenReply = null, youtubeAllowed = false, ytLevel = 'normal', now = null } = {}) {
    const calls = { chat: [], models: [], deleted: [], timeouts: [], logs: [], raised: [], screened: [] };
    const profile = { id: 7, enabled: true, ownerDiscordId: '1', settings: { aiChat: settings } };
    const chans = [{ platform: 'twitch', platform_user_id: OWN, login: 'maplehollow_tv' }, { platform: 'kick', platform_user_id: '55', login: 'maple' }, { platform: 'youtube', platform_user_id: 'UCyt', login: 'Maple' }];
    const ollama = async (ep, p) => {
        calls.models.push({ to: ep.url, model: ep.model, system: p.system, user: p.user, json: p.json });
        if (down.includes(ep.url)) throw new Error('connect ECONNREFUSED');
        if (p.json) return typeof guardReply === 'function' ? guardReply(p) : (guardReply ?? '{"spoiler":0,"backseat":0,"reason":"fine"}');
        return typeof reply === 'function' ? reply(p) : (reply ?? 'The next stream is on Friday at 18:00 UTC.');
    };
    const gemini = async (p) => { calls.models.push({ to: 'gemini', system: p.system, user: p.user }); return 'Gemini says Friday.'; };
    const router = createAiRouter({ endpoints: [{ url: PC, model: 'qwen3.6:35b-a3b' }, { url: S2, model: 'qwen2.5:7b' }], ollama, gemini, geminiReady: async () => true });
    const modLog = [];
    const box = {
        store: {
            prefix: 'stream_bot_', getProfile: async (id) => (Number(id) === 7 ? profile : null), listChannels: async () => chans,
            setSettingsKey: async (pid, k, v) => { profile.settings[k] = JSON.parse(JSON.stringify(v)); },
        },
        feed: createFeed(), logger: null, pool: null,
        io: {
            channelsFor: async () => chans,
            sendChat: async (m) => { calls.chat.push({ platform: m.platform, channelId: m.channelId, text: m.text }); return { ok: true }; },
            streamInfo: async () => ({ live, category, title: 'Blind run', startedAt: new Date(Date.now() - 3_600_000).toISOString() }),
        },
        ingest: { internal: (pid, ev) => { calls.raised.push(ev); return 1; }, allowInternal: () => {} },
        moderation: {
            tablesReady: true,
            settings: () => ({ gate: { on: false }, bans: [{ platform: 'twitch', login: 'banned_viewer', features: ['ai'] }] }),
            rules: { gate: async () => ({ blocked: false }) },
            store: { addLog: async (pid, row) => { modLog.push(row); return 1; } },
            modFor: (p, o) => (calls.modFor = [...(calls.modFor || []), o]) && ({
                delete: async (platform, channelId, messageId) => { calls.deleted.push({ platform, messageId }); return { ok: true }; },
                timeout: async (platform, channelId, user, seconds) => { calls.timeouts.push({ platform, login: user.login, seconds }); return { ok: true }; },
            }),
        },
        youtube: { quota: { level: () => ytLevel } },
    };
    const screen = async (a) => { calls.screened.push(a); return typeof screenReply === 'function' ? screenReply(a) : (screenReply || { action: 'none' }); };
    box.ai = await attachAiChat(box, { router, screen, filtersFor: async () => [{ channel: 'maplehollow_tv', settings: { words: ['pineapple'] } }], schedule: async () => [{ start: '2026-11-27T18:00:00Z', title: 'Boss night', category: 'Elden Ring' }],
        commands: async () => [{ name: 'discord', description: 'the server' }], youtubeAllowed, ...(now ? { now } : {}) });
    let n = 0;
    const chat = (text, { login = 'viewer1', name = null, roles = [], platform = 'twitch', id = null } = {}) => box.feed.publish(7, { type: 'chat', platform,
        channelId: platform === 'twitch' ? OWN : platform === 'kick' ? '55' : 'UCyt', message: text, user: { id: id || `id-${login}`, login, name: name || login, roles }, metadata: { messageId: `m${++n}` } });
    return { box, calls, profile, chat, modLog };
}
const on = (extra = {}) => ({ reply: { enabled: true, ...extra } });

test('parsing: !ask and @mentions of the helper\'s names; the mods\' command', () => {
    assert.equal(questionOf('!ask when do you stream', { command: 'ask', mention: true, names: ['helper'] }), 'when do you stream');
    assert.equal(questionOf('!ask', { command: 'ask', mention: true, names: [] }), null);
    assert.equal(questionOf('@Helper, what PC?', { command: 'ask', mention: true, names: ['helper'] }), 'what PC?');
    assert.equal(questionOf('@someoneelse what PC?', { command: 'ask', mention: true, names: ['helper'] }), null);
    assert.equal(questionOf('@Helper what PC?', { command: 'ask', mention: false, names: ['helper'] }), null);
    assert.deepEqual(parseModCommand('!ai pause 10', 'ai'), { what: 'pause', minutes: 10 });
    assert.deepEqual(parseModCommand('!ai', 'ai'), { what: 'status', minutes: null });
    assert.deepEqual(parseModCommand('!ai stop', 'ai'), { what: 'off', minutes: null });
    assert.equal(parseModCommand('!ai dance', 'ai'), null);
});

test('off by default: nothing is asked or posted until AI replies are switched on', async () => {
    const f = await fakeBox();
    f.chat('!ask when is the next stream?');
    f.chat('@Helper hi');
    await settle();
    assert.equal(f.calls.models.length, 0);
    assert.equal(f.calls.chat.length, 0);
});

test('end to end with mocked models: the PC answers first; with it down server2\'s 7B answers; the answer is posted to the asker', async () => {
    const f = await fakeBox({ settings: on() });
    f.chat('!ask when is the next stream?', { name: 'MapleFan99' });
    await settle();
    assert.equal(f.calls.models[0].to, PC, 'the PC model was asked first');
    assert.deepEqual(f.calls.chat, [{ platform: 'twitch', channelId: OWN, text: '@MapleFan99 The next stream is on Friday at 18:00 UTC.' }]);
    assert.match(f.calls.models[0].system, /Boss night/, 'the schedule is in the channel facts');
    assert.match(f.calls.models[0].system, /!discord/, 'and the commands');
    assert.match(f.calls.models[0].system, /Elden Ring/, 'and the game');
    const rec = f.box.ai.recent(7)[0];
    assert.equal(rec.model, 'qwen3.6:35b-a3b');
    assert.equal(rec.provider, 'ollama');
    assert.equal(f.calls.raised.find((e) => e.type === 'ai.answered').metadata.model, 'qwen3.6:35b-a3b');

    const g = await fakeBox({ settings: on(), down: [PC] });
    g.chat('@Helper what game is this?');
    await settle();
    assert.deepEqual(g.calls.models.map((c) => c.to), [PC, S2]);
    assert.equal(g.box.ai.recent(7)[0].model, 'qwen2.5:7b', 'server2 answered');
    assert.equal(g.calls.chat.length, 1);
    assert.ok(!g.calls.models.some((c) => c.to === 'gemini'), 'Gemini not allowed by default');
});

test('the output gate: an answer with a banned word or a link is never posted; the fallback line is', async () => {
    const f = await fakeBox({ settings: on(), reply: 'Sure! Pineapple is the answer, see https://example.com' });
    f.chat('!ask favourite fruit?');
    await settle();
    assert.deepEqual(f.calls.chat.map((c) => c.text), ['@viewer1 I had better not answer that one.']);
    assert.equal(f.box.ai.recent(7)[0].blocked, true);
    assert.equal(f.box.ai.counters(7).blocked, 1);
    const g = await fakeBox({ settings: on({ sayFallback: false }), reply: 'Go to example dot com for the schedule' });
    g.chat('!ask schedule?');
    await settle();
    assert.equal(g.calls.chat.length, 0, 'nothing at all without the fallback line');
    assert.equal(g.box.ai.recent(7)[0].reason, 'the answer contained a link');
    const bad = await g.box.ai.saveSettings(g.profile, { reply: { fallback: 'pineapple time' } });
    assert.equal(bad.ok, false, 'a fallback line must pass the same checks');
    assert.match(bad.errors[0], /Fallback line/);
});

test('rate limits in chat: the same viewer waits, a second viewer waits for the channel gap; who may ask; feature bans; offline', async () => {
    const f = await fakeBox({ settings: on({ userCooldownSec: 60, globalCooldownSec: 10 }) });
    f.chat('!ask one?');
    await settle();
    f.chat('!ask two?', { login: 'viewer2' });
    f.chat('!ask three?');
    await settle();
    assert.equal(f.calls.chat.length, 1);
    assert.ok(f.box.ai.counters(7).limited >= 1);
    f.chat('!ask may I?', { login: 'banned_viewer' });
    await settle();
    assert.equal(f.calls.chat.length, 1, 'banned from AI replies (Wave B feature ban)');
    const m = await fakeBox({ settings: on({ who: 'mods' }) });
    m.chat('!ask hi?');
    m.chat('!ask hi?', { login: 'mod1', roles: ['moderator'] });
    await settle();
    assert.deepEqual(m.calls.chat.map((c) => c.text.split(' ')[0]), ['@mod1']);
    const o = await fakeBox({ settings: on(), live: false });
    o.chat('!ask hi?');
    await settle();
    assert.equal(o.calls.models.length, 0, 'only while live by default');
});

test('the mods\' pause and off switch: !ai pause from a moderator stops replies and the guard; a viewer cannot; resume and on', async () => {
    const f = await fakeBox({ settings: { ...on({ globalCooldownSec: 3, userCooldownSec: 10 }), guard: { enabled: true, backseat: { on: true, action: 'delete' } } }, guardReply: '{"spoiler":0,"backseat":0.95,"reason":"x"}' });
    f.chat('!ai pause 5');
    await settle();
    assert.equal(f.profile.settings.aiChatState, undefined, 'a viewer cannot pause it');
    f.chat('!ai pause 5', { login: 'mod1', roles: ['moderator'] });
    await settle();
    assert.ok(f.profile.settings.aiChatState.pausedUntil);
    assert.match(f.calls.chat.at(-1).text, /@mod1 The AI is paused for 5 minutes/);
    const before = f.calls.models.length;
    f.chat('!ask still there?', { login: 'viewer9' });
    f.chat('go left, you missed the lever', { login: 'viewer8' });
    await settle();
    assert.equal(f.calls.models.length, before, 'no model asked while paused');
    assert.equal(f.calls.deleted.length, 0, 'the guard is paused too');
    f.chat('!ai off', { login: 'owner', roles: ['broadcaster'] });
    await settle();
    assert.equal(f.box.ai.state(f.profile).off, true);
    f.chat('!ai resume', { login: 'mod1', roles: ['moderator'] });
    await settle();
    assert.match(f.calls.chat.at(-1).text, /still switched off/);
    f.chat('!ai on', { login: 'mod1', roles: ['moderator'] });
    await settle();
    f.chat('!ask back?', { login: 'viewer7' });
    await settle();
    assert.match(f.calls.chat.at(-1).text, /^@viewer7 /, 'answers again');
    const step = actionType('ai.pause');
    const r = await step.execute({ what: 'pause', minutes: 2 }, { profile: f.profile });
    assert.equal(r.status, 'ok');
    assert.equal(f.box.ai.state(f.profile).paused, true, 'the automation step uses the same switch');
});

test('spoiler detection with a mocked classifier: delete, warn and timeout handled like the chat filters; mods and VIPs never', async () => {
    const guard = { enabled: true, spoilers: { on: true, games: [{ game: 'Elden Ring', topics: 'Malenia\nwho Ranni really is' }], action: 'warn' } };
    const f = await fakeBox({ settings: { guard }, guardReply: '{"spoiler":0.95,"backseat":0,"reason":"reveals Ranni"}' });
    f.chat('ranni is actually a doll btw', { login: 'spoilerguy' });
    await settle();
    assert.deepEqual(f.calls.deleted.map((d) => d.platform), ['twitch']);
    assert.deepEqual(f.calls.modFor, [{ protection: true }]);
    assert.match(f.calls.chat[0].text, /^@spoilerguy no spoilers here, please\.$/);
    assert.equal(f.modLog[0].kind, 'ai_guard');
    assert.equal(f.modLog[0].detail.kind, 'spoilers');
    assert.equal(f.calls.raised.find((e) => e.type === 'ai.guard').message, 'spoilers');
    const guardAsk = f.calls.models.find((m) => m.json);
    assert.ok(!/spoilerguy/.test(guardAsk.system + guardAsk.user), 'no viewer name reaches the guard model');
    assert.ok(!f.calls.models.some((m) => m.to === 'gemini'), 'the guard never uses Gemini');

    f.chat('ranni is a doll lol', { login: 'mod1', roles: ['moderator'] });
    f.chat('ranni is a doll lol', { login: 'vip1', roles: ['vip'] });
    await settle();
    assert.equal(f.calls.deleted.length, 1, 'moderators and VIPs (by default) are never touched');

    const t = await fakeBox({ settings: { guard: { ...guard, spoilers: { ...guard.spoilers, action: 'escalate', seconds: 120 } } }, guardReply: '{"spoiler":0.9,"backseat":0,"reason":"x"}' });
    t.chat('ranni is a doll', { login: 'repeat' });
    await settle();
    assert.equal(t.calls.timeouts.length, 0, 'first time: removed only');
    t.chat('malenia dies to waterfowl dance at the end', { login: 'repeat' });
    await settle();
    assert.deepEqual(t.calls.timeouts, [{ platform: 'twitch', login: 'repeat', seconds: 120 }], 'a repeat is timed out');

    const q = await fakeBox({ settings: { guard }, guardReply: '{"spoiler":0.4,"backseat":0,"reason":"a question"}' });
    q.chat('does malenia die?', { login: 'curious' });
    q.chat('nice dodge!', { login: 'curious2' });
    await settle();
    assert.equal(q.calls.deleted.length, 0, 'below the threshold nothing happens');
    assert.equal(q.calls.models.filter((m) => m.json).length, 1, 'a line with no cue is never sent to a model');
});

test('harassment: the shared classifier (screenChat) now acts live; sexual only when ticked; YouTube is not screened', async () => {
    const f = await fakeBox({ settings: { guard: { enabled: true, harassment: { on: true, action: 'timeout', seconds: 600 } } },
        screenReply: (a) => (/idiot/.test(a.text) ? { action: 'detected', category: 'harassment', confidence: 0.9, reason: 'insult' } : /lewd/.test(a.text) ? { action: 'detected', category: 'sexual', confidence: 0.95 } : { action: 'none' }) });
    f.chat('you are an idiot streamer', { login: 'rude' });
    f.chat('something lewd', { login: 'lewd1', platform: 'kick' });
    await settle();
    assert.deepEqual(f.calls.timeouts, [{ platform: 'twitch', login: 'rude', seconds: 600 }]);
    assert.equal(f.calls.deleted.length, 1, 'sexual is off unless ticked');
    const tw = f.calls.screened.find((s) => s.platform === 'twitch');
    assert.equal(tw.mode, 'detect', 'the guard decides; screenChat only classifies');
    assert.equal(tw.text, 'you are an idiot streamer');
    const y = await fakeBox({ settings: { guard: { enabled: true, platforms: { twitch: true, kick: true, youtube: true }, harassment: { on: true } } }, youtubeAllowed: true });
    y.chat('you are an idiot', { platform: 'youtube' });
    await settle();
    assert.equal(y.calls.screened.length, 0, 'harassment screening covers Twitch and Kick');
});

test('YouTube: off on this server (the Google promise); when allowed, strict limits and the quota level apply', async () => {
    const f = await fakeBox({ settings: on({ platforms: { twitch: true, kick: true, youtube: true } }) });
    f.chat('!ask hi?', { platform: 'youtube' });
    await settle();
    assert.equal(f.calls.models.length, 0, 'YouTube chat never reaches a model unless the server allows it');
    let t = Date.now();
    const y = await fakeBox({ settings: on({ platforms: { twitch: true, kick: true, youtube: true }, globalCooldownSec: 3, userCooldownSec: 10, youtube: { gapSec: 120, perHour: 2 } }), youtubeAllowed: true, now: () => t });
    y.chat('!ask one?', { platform: 'youtube', login: 'a' });
    await settle();
    t += 30_000;
    y.chat('!ask two?', { platform: 'youtube', login: 'b' });
    await settle();
    assert.equal(y.calls.chat.filter((c) => c.platform === 'youtube').length, 1, 'two minutes between YouTube answers');
    t += 120_000;
    y.chat('!ask three?', { platform: 'youtube', login: 'c' });
    await settle();
    t += 130_000;
    y.chat('!ask four?', { platform: 'youtube', login: 'd' });
    await settle();
    assert.equal(y.calls.chat.filter((c) => c.platform === 'youtube').length, 2, 'two an hour');
    const z = await fakeBox({ settings: on({ platforms: { twitch: true, kick: true, youtube: true } }), youtubeAllowed: true, ytLevel: 'slow' });
    z.chat('!ask hi?', { platform: 'youtube' });
    await settle();
    assert.equal(z.calls.models.length, 0, 'not while the YouTube quota is past normal');
    const w = await fakeBox({ settings: on({ platforms: { twitch: true, kick: true, youtube: true } }), youtubeAllowed: true });
    const asked = [];
    w.box.youtube.quota.allow = (method, pid) => { asked.push([method, pid]); return { ok: false, reason: 'share' }; };
    w.chat('!ask hi?', { platform: 'youtube' });
    await settle();
    assert.deepEqual([w.calls.models.length, asked[0]], [0, ['liveChatMessages.insert', 7]], 'no model is asked for an answer that cannot be sent');
});

test('privacy: with names stripped (the default) no viewer name or id reaches any model, and Gemini never gets them', async () => {
    const f = await fakeBox({ settings: on({ cloud: true }), down: [PC, S2] });
    f.chat('!ask hey @BrambleByte says MapleFan99 should ask when the next stream is', { login: 'maplefan99', name: 'MapleFan99', id: '123456789' });
    await settle();
    const g = f.calls.models.find((m) => m.to === 'gemini');
    assert.ok(g, 'Gemini answered when allowed and both local models were down');
    const sent = f.calls.models.map((m) => m.system + m.user).join('\n');
    for (const s of ['MapleFan99', 'maplefan99', 'BrambleByte', '123456789']) assert.ok(!sent.includes(s), `${s} was not sent`);
    assert.match(g.system, /Boss night/, 'Gemini gets only the facts the question needs: a "when" question needs the schedule');
    assert.doesNotMatch(g.system, /!discord/, 'not the commands');
    assert.equal(f.box.ai.recent(7)[0].provider, 'gemini');

    const k = await fakeBox({ settings: on({ cloud: true, stripNames: false }), down: [PC, S2] });
    k.chat('!ask is MapleFan99 here?', { login: 'maplefan99', name: 'MapleFan99' });
    await settle();
    const gem = k.calls.models.find((m) => m.to === 'gemini');
    assert.ok(!gem.user.includes('MapleFan99'), 'Gemini never gets names, even with stripping off');
    assert.ok(k.calls.models.filter((m) => m.to !== 'gemini').some((m) => m.user.includes('MapleFan99')), 'the local models may, when the streamer turned stripping off');
});

test('the "Ask the AI helper" step answers into {args.ai_answer}; the dashboard try sends nothing', async () => {
    const f = await fakeBox({ settings: on() });
    const step = actionType('ai.ask');
    const r = await step.execute({ question: '{message}', send: 'variable' }, { profile: f.profile, ev: { platform: 'twitch', channelId: OWN, user: null }, render: async () => 'when is the next stream?' });
    assert.equal(r.status, 'ok');
    assert.equal(r.vars['args.ai_answer'], 'The next stream is on Friday at 18:00 UTC.');
    assert.equal(f.calls.chat.length, 0, 'variable only');
    const t = await f.box.ai.tryAnswer(f.profile, 'what PC?');
    assert.equal(t.text, 'The next stream is on Friday at 18:00 UTC.');
    assert.equal(f.calls.chat.length, 0, 'a dashboard try never posts');
    const g = await f.box.ai.tryGuard(f.profile, { text: 'go left you missed it', game: 'Hades' });
    assert.equal(g.kind, null);
    assert.equal(f.calls.deleted.length, 0);
});
