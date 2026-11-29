import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachMedia } from '../core/stream-bot/media/index.js';
import { createFeed } from '../core/stream-bot/feed.js';
import { actionType, validateActions } from '../core/stream-bot/actions.js';
import { defaultConfig } from '../core/stream-bot/overlays/config.js';

/*
 * Wave D wired into a fake stream bot (core/stream-bot/media/index.js): !gif, the word vote and its chat command, automatic clips when
 * chat floods, clips pasted in chat, the channel bot's !so playing a clip, goal tiers running their automations, the widget API's
 * function call, and the new steps. Twitch, GIPHY and chat are fakes: no clip is created and nothing is sent anywhere real.
 */
const settle = () => new Promise((r) => setTimeout(r, 25));
const OWN = '900000001';

async function fakeBox({ settings = {}, scopes = ['clips:edit'], live = true, overlays = ['clips', 'gif', 'topwords', 'widget'] } = {}) {
    const calls = [];
    const raised = [];
    const profile = { id: 7, enabled: true, ownerDiscordId: '1', settings: { media: settings } };
    const chans = [{ platform: 'twitch', platform_user_id: OWN, login: 'maplehollow_tv' }, { platform: 'kick', platform_user_id: '55', login: 'maple' }];
    const automations = [{ id: 41, name: 'Confetti', actions: [] }];
    const entries = overlays.map((type, i) => ({ overlay: { id: 100 + i, profileId: 7, type, config: defaultConfig(type) }, clients: new Set([{}]) }));
    const sent = [];
    let plugin = null;
    const ovc = {
        use(p) { plugin = p; p.bind({ forProfile: (pid) => entries.filter((e) => e.overlay.profileId === Number(pid)), all: () => entries, sendAll: (e, n, d) => { sent.push({ id: e.overlay.id, type: e.overlay.type, n, d }); return 1; }, entry: (id) => entries.find((e) => e.overlay.id === Number(id)) || null }); return p; },
        status: () => Object.fromEntries(entries.map((e) => [e.overlay.id, { online: 1 }])),
    };
    const clipsById = { OwnClip123: { id: 'OwnClip123', broadcaster_id: OWN, broadcaster_name: 'MapleHollow_TV', title: 'Own', duration: 20, view_count: 3 },
        OtherClip9: { id: 'OtherClip9', broadcaster_id: '111', broadcaster_name: 'BrambleByte', title: 'Not ours', duration: 20, view_count: 3 },
        NewClip777: { id: 'NewClip777', broadcaster_id: OWN, broadcaster_name: 'MapleHollow_TV', title: 'Chat went wild', duration: 30, view_count: 0 } };
    const fetchImpl = async (url) => {
        const u = new URL(String(url));
        calls.push(['fetch', u.hostname + u.pathname]);
        if (u.pathname === '/helix/clips') {
            const ids = u.searchParams.getAll('id');
            const data = ids.length ? ids.map((id) => clipsById[id]).filter(Boolean) : [{ id: 'BrambleTop1', broadcaster_id: u.searchParams.get('broadcaster_id'), broadcaster_name: 'BrambleByte', title: 'Top', duration: 25, view_count: 900, created_at: '2026-11-01T00:00:00Z' }];
            return { ok: true, status: 200, json: async () => ({ data }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    };
    const box = {
        store: {
            prefix: 'stream_bot_', getProfile: async (id) => (Number(id) === 7 ? profile : null), listChannels: async () => chans,
            profilesForChannel: async (pl, id) => (chans.some((c) => c.platform === pl && c.platform_user_id === String(id)) ? [{ profileId: 7 }] : []),
            getTwitchGrant: async () => ({ twitch_user_id: OWN, status: 'active', scopes }),
            setSettingsKey: async (pid, k, v) => { profile.settings[k] = JSON.parse(JSON.stringify(v)); },
            getAutomation: async (pid, id) => automations.find((a) => a.id === Number(id)) || null,
        },
        feed: createFeed(), logger: null, pool: null,
        io: {
            channelsFor: async () => chans, sendChat: async (m) => { calls.push(['chat', m.platform, m.text]); return { ok: true }; },
            streamInfo: async () => ({ live, category: 'Terraria' }),
        },
        ingest: { internal: (pid, ev) => { raised.push(ev); return 1; }, allowInternal: () => {} },
        engine: { runAutomation: async (p, a, ev, o) => { calls.push(['run', a.id, ev.type, o.vars?.['args.tier']]); return { runId: 1, status: 'ok', steps: [] }; } },
        helix: { createClip: async () => { calls.push(['createClip']); if (!scopes.includes('clips:edit')) throw Object.assign(new Error('The Stream bot grant does not include clips:edit.'), { code: 'missing_scope' }); return { id: 'NewClip777', url: 'https://clips.twitch.tv/NewClip777' }; } },
        overlays: { service: ovc, emotes: null },
    };
    const gifs = { available: () => true, find: async (w) => { calls.push(['giphy', w]); return w.includes('nothing') ? { error: 'none' } : { id: 'AbCdEf123', file: '200.webp', title: 'Dance' }; } };
    const steam = { available: () => true, storeInfo: async (name) => ({ appId: '105600', name, short: 'Dig and build.', url: 'https://store.steampowered.com/app/105600/' }), progress: async () => ({}) };
    box.media = await attachMedia(box, { fetchImpl, appToken: async () => 'app-token', lookupUser: async (l) => (l === 'bramblebyte' ? { id: '111', login: 'bramblebyte', display_name: 'BrambleByte' } : null),
        catalog: null, gifs, steam, weather: { current: async () => ({}), geocode: async () => [] }, wait: async () => {} });
    const chat = (text, { login = 'viewer1', roles = [], platform = 'twitch' } = {}) => box.feed.publish(7, { type: 'chat', platform, channelId: platform === 'twitch' ? OWN : '55', message: text,
        user: { id: login, login, name: login, roles } });
    return { box, calls, raised, sent, profile, plugin: () => plugin, chat, entries };
}

test('!gif: off until switched on; who may use it, cooldowns (mods skip them), blocked words, and the GIF reaches the GIFs overlay', async () => {
    const f = await fakeBox();
    f.chat('!gif happy dance');
    await settle();
    assert.equal(f.calls.filter((c) => c[0] === 'giphy').length, 0, 'off by default');
    await f.box.media.saveSettings(f.profile, { gif: { enabled: true, who: 'subs', userCooldownSec: 60, cooldownSec: 0, blocked: 'spoilers' } });
    f.chat('!gif happy dance');
    await settle();
    assert.equal(f.calls.filter((c) => c[0] === 'giphy').length, 0, 'subscribers only');
    f.chat('!gif Happy Dance', { roles: ['subscriber'] });
    await settle();
    const gif = f.sent.find((s) => s.type === 'gif');
    assert.equal(gif.d.gif.src, 'img/giphy/AbCdEf123/200.webp');
    assert.equal(gif.d.gif.name, 'viewer1');
    f.chat('!gif again', { roles: ['subscriber'] });
    await settle();
    assert.equal(f.calls.filter((c) => c[0] === 'giphy').length, 1, 'the viewer waits a minute');
    f.chat('!gif cat', { login: 'mod1', roles: ['moderator'] });
    await settle();
    assert.equal(f.calls.filter((c) => c[0] === 'giphy').length, 2, 'mods do not wait');
    f.chat('!gif big spoilers', { login: 'mod1', roles: ['moderator'] });
    await settle();
    assert.equal(f.calls.filter((c) => c[0] === 'giphy').length, 2, 'blocked words are never searched');
    assert.ok(f.calls.some((c) => c[0] === 'chat' && /not allowed/.test(c[2])));
    f.chat('!gif cat', { login: 'yt1', roles: ['broadcaster'], platform: 'youtube' });
    await settle();
    assert.equal(f.calls.filter((c) => c[0] === 'giphy').length, 2, 'YouTube is not ticked by default');
});

test('the word vote: a mod starts it from chat, lines count, the ranking reaches the overlay, stop announces and raises "A word vote ended"', async () => {
    const f = await fakeBox();
    f.chat('!words start', { login: 'viewer9' });
    await settle();
    assert.equal(f.box.media.wordView(7).open, false, 'viewers cannot start it');
    f.chat('!words start', { login: 'mod1', roles: ['moderator'] });
    await settle();
    assert.equal(f.box.media.wordView(7).open, true);
    assert.ok(f.calls.some((c) => c[0] === 'chat' && /Word vote open/.test(c[2])));
    f.chat('Cozy please', { login: 'a' });
    f.chat('spooky', { login: 'b' });
    f.chat('spooky', { login: 'c', platform: 'kick' });
    f.chat('!gif cat', { login: 'd' });
    await settle();
    assert.deepEqual(f.box.media.wordView(7).words, [{ word: 'spooky', count: 2 }, { word: 'cozy', count: 1 }], 'Twitch and Kick together; commands do not count');
    await new Promise((r) => setTimeout(r, 1100));
    assert.ok(f.sent.some((s) => s.type === 'topwords' && s.d.words.words.length === 2), 'pushed at most once a second');
    f.chat('!words stop', { login: 'mod1', roles: ['moderator'] });
    await settle();
    const end = f.raised.find((e) => e.type === 'words.end');
    assert.equal(end.message, 'spooky');
    assert.deepEqual(end.metadata.words[0], { word: 'spooky', count: 2 });
    assert.ok(f.calls.some((c) => c[0] === 'chat' && /Top words: spooky \(2\), cozy \(1\)/.test(c[2])));
    const r = await f.box.media.words(f.profile, 'stop');
    assert.equal(r.ok, false);
    assert.equal((await f.box.media.words(f.profile, 'clear')).ok, true);
    assert.deepEqual(f.box.media.wordView(7).words, []);
    await f.box.media.words(f.profile, 'start', { seconds: 0 });
    f.box.feed.publish(7, { type: 'stream.offline', platform: 'twitch' });
    await settle();
    assert.equal(f.box.media.wordView(7).open, false, 'the stream ending stops it');
});

test('automatic clips: a flood of chosen emotes clips once (live only), posts the link, raises the trigger and replays it; a missing scope says reconnect', async () => {
    const f = await fakeBox({ settings: { autoClip: { enabled: true, emotes: ['PogChamp'], count: 4, windowSec: 10, people: 3 } } });
    for (const who of ['a', 'b', 'c']) f.chat('PogChamp', { login: who });
    await settle();
    assert.equal(f.calls.filter((c) => c[0] === 'createClip').length, 0, 'three lines are not enough');
    f.chat('PogChamp PogChamp', { login: 'd' });
    await settle();
    assert.equal(f.calls.filter((c) => c[0] === 'createClip').length, 1);
    assert.ok(f.calls.some((c) => c[0] === 'chat' && c[1] === 'twitch' && c[2] === 'Clipped it: https://clips.twitch.tv/NewClip777'));
    const ev = f.raised.find((e) => e.type === 'clip.auto');
    assert.deepEqual([ev.message, ev.metadata.clipId, ev.metadata.count, ev.metadata.people], ['https://clips.twitch.tv/NewClip777', 'NewClip777', 4, 4]);
    await settle();
    const replay = f.sent.find((s) => s.type === 'clips' && s.d.play?.reason === 'replay');
    assert.equal(replay.d.play.id, 'NewClip777', 'replayed once Twitch lists it');
    for (const who of ['e', 'f', 'g', 'h']) f.chat('PogChamp', { login: who });
    await settle();
    assert.equal(f.calls.filter((c) => c[0] === 'createClip').length, 1, 'three-minute cooldown');
    assert.equal(f.box.media.autoClips(7).recent[0].id, 'NewClip777');

    const off = await fakeBox({ live: false, settings: { autoClip: { enabled: true, emotes: ['PogChamp'], count: 3, people: 3 } } });
    for (const who of ['a', 'b', 'c']) off.chat('PogChamp', { login: who });
    await settle();
    assert.equal(off.calls.filter((c) => c[0] === 'createClip').length, 0, 'never while offline');

    const noScope = await fakeBox({ scopes: [], settings: { autoClip: { enabled: true, emotes: ['PogChamp'], count: 3, people: 3 } } });
    for (const who of ['a', 'b', 'c']) noScope.chat('PogChamp', { login: who });
    await settle();
    assert.equal(noScope.box.media.autoClips(7).error, 'Reconnect Twitch to enable automatic clips.');
    assert.equal(noScope.raised.filter((e) => e.type === 'clip.auto').length, 0);
    const kick = await fakeBox({ settings: { autoClip: { enabled: true, emotes: ['PogChamp'], count: 3, people: 3 } } });
    for (const who of ['a', 'b', 'c']) kick.chat('PogChamp', { login: who, platform: 'kick' });
    await settle();
    assert.equal(kick.calls.filter((c) => c[0] === 'createClip').length, 0, 'Twitch chat only');
});

test('pasted clips replay only this channel\'s clips, from mods and VIPs by default; !so plays the channel\'s top clip on players with shoutouts on', async () => {
    const f = await fakeBox();
    f.chat('look https://clips.twitch.tv/OwnClip123', { login: 'viewer1' });
    await settle();
    assert.equal(f.sent.filter((s) => s.d.play).length, 0, 'a viewer: mods and VIPs only by default');
    f.chat('look https://clips.twitch.tv/OtherClip9', { login: 'vip1', roles: ['vip'] });
    await settle();
    assert.equal(f.sent.filter((s) => s.d.play).length, 0, 'another channel\'s clip is not replayed');
    await new Promise((r) => setTimeout(r, 5));
    const f2 = await fakeBox();
    f2.chat('https://www.twitch.tv/maplehollow_tv/clip/OwnClip123', { login: 'vip1', roles: ['vip'] });
    await settle();
    const p = f2.sent.find((s) => s.d.play);
    assert.equal(p.d.play.id, 'OwnClip123');
    assert.equal(p.d.play.line, 'Shared by vip1');

    const r = await f2.box.media.shoutout({ platform: 'twitch', channelId: OWN, login: 'bramblebyte' });
    assert.equal(r.ok, true, r.error);
    const so = f2.sent.filter((s) => s.d.play?.reason === 'shoutout').pop();
    assert.equal(so.d.play.id, 'BrambleTop1');
    assert.equal(so.d.play.name, 'BrambleByte');
    assert.deepEqual(await f2.box.media.shoutout({ platform: 'kick', channelId: '55', login: 'x' }), { ok: false, skipped: true }, 'Twitch only');
    assert.equal((await f2.box.media.shoutout({ platform: 'twitch', channelId: OWN, login: 'nobody_at_all' })).skipped, true);
    await f2.box.media.saveSettings(f2.profile, { shoutout: { enabled: false } });
    f2.box.media.forget(7);
    assert.deepEqual(await f2.box.media.shoutout({ platform: 'twitch', channelId: OWN, login: 'bramblebyte' }), { ok: false, skipped: true }, 'switched off');
});

test('goal tiers run their automation once on the way up and raise "A goal reached a tier"; the widget call reaches the widget', async () => {
    const f = await fakeBox();
    const tiers = [{ at: 25, label: 'Quarter', automationId: 41 }, { at: 50, label: 'Half', automationId: '' }];
    f.plugin().onGoal(7, { id: 3, config: { title: 'Follower goal', target: 100, tiers }, current: 60 }, 10);
    await settle();
    assert.deepEqual(f.raised.filter((e) => e.type === 'goal.tier').map((e) => [e.message, e.metadata.at, e.metadata.goal]), [['Quarter', 25, 'Follower goal'], ['Half', 50, 'Follower goal']]);
    assert.deepEqual(f.calls.filter((c) => c[0] === 'run'), [['run', 41, 'goal.tier', 'Quarter']], 'only the tier with an automation runs one');
    f.plugin().onGoal(7, { id: 3, config: { title: 'Follower goal', target: 100, tiers }, current: 70 }, 60);
    await settle();
    assert.equal(f.calls.filter((c) => c[0] === 'run').length, 1, 'already past both');

    const widget = f.entries.find((e) => e.overlay.type === 'widget').overlay.id;
    assert.deepEqual(f.box.media.widgetCall(7, widget, 'flash', 'hello'), { ok: true, detail: 'flash() called on 1 page(s)' });
    assert.deepEqual(f.sent.pop().d, { cf: 1, kind: 'call', call: { name: 'flash', value: 'hello' } });
    assert.equal(f.box.media.widgetCall(7, 999, 'flash', '').ok, false);
    f.box.wave4 = { wave4b: { moderation: { blockedNow: () => true } } };
    assert.match(f.box.media.widgetCall(7, widget, 'flash', '').error, /switched off/);
});

test('the new steps validate and run (dry runs touch nothing), and !gameinfo answers with the Steam store line', async () => {
    const f = await fakeBox({ settings: { gameInfo: { enabled: true } } });
    for (const t of ['media.clip', 'media.emote_burst', 'media.gif', 'media.words', 'overlay.widget_call']) assert.ok(actionType(t), t);
    const bad = validateActions([{ type: 'overlay.widget_call', overlay: '', name: '1bad name' }, { type: 'media.gif', words: '' }]);
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => /custom widget/.test(e)) && bad.errors.some((e) => /function name/.test(e)) && bad.errors.some((e) => /what to search for/.test(e)), bad.errors.join(' | '));
    const ctx = { profile: f.profile, dryRun: true, render: async (s) => String(s).replace('{user.login}', 'bramblebyte'), ev: { user: { name: 'Juniper' } }, vars: {} };
    assert.equal((await actionType('media.clip').execute({ source: 'channel', channel: '{user.login}', pick: 'top' }, ctx)).status, 'dry');
    assert.equal(f.sent.length, 0, 'a dry run plays nothing');
    const live = { ...ctx, dryRun: false };
    assert.equal((await actionType('media.clip').execute({ source: 'channel', channel: '{user.login}', pick: 'top' }, live)).status, 'ok');
    assert.equal((await actionType('media.clip').execute({ source: 'link', link: 'https://clips.twitch.tv/OwnClip123' }, live)).status, 'ok');
    assert.equal((await actionType('media.gif').execute({ words: 'nothing here' }, live)).status, 'skipped');
    assert.equal((await actionType('media.words').execute({ what: 'start', seconds: 0 }, live)).status, 'ok');
    assert.equal((await actionType('media.emote_burst').execute({ count: 40 }, live)).status, 'skipped', 'no Emote rain overlay is open');

    f.chat('!gameinfo', { login: 'viewer1' });
    await settle();
    assert.ok(f.calls.some((c) => c[0] === 'chat' && c[2] === 'Terraria: Dig and build. https://store.steampowered.com/app/105600/'));
});
