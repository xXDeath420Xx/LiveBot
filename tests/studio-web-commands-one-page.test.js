/*
 * One Commands page (SBOT-37): Studio Web > Commands has what the stream bot's own commands page had, for Twitch and Kick: the built-in
 * commands that are not ready-made ones, the games' switches, keyword replies, and the word about imported commands that are still off.
 * The API (dashboard/routes/studio-web-basics.js) on the chat bot's tables in memory, and the page with its real scripts.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { chatBotTables } from './fixtures/chat-bot-tables.js';
import { studioPage } from './fixtures/studio-page.js';

process.env.NODE_ENV = 'test';
const { createBasicsRouter } = await import('../dashboard/routes/studio-web-basics.js');
const { listCustomCommands } = await import('../services/certifried-bot/command-edit.js');
const { setActivityLog, detailOf } = await import('../core/stream-bot/activity/log.js');

const TWITCH = '900000001', KICK = '800000001';
const API = '/stream/bot/api/basics/commands';

/** The page's API for somebody with a Twitch and a Kick channel; responders: the keyword replies in the table. */
async function serve(run, { user = { id: '100000000000000001', username: 'juniper' } } = {}) {
    const tables = chatBotTables();
    tables.channels.push({ ...tables.channels[0], id: 32, platform: 'kick', channel_id: KICK, channel_name: 'maplehollow', features_enabled: '{"commands":true}' });
    const responders = [{ id: 1, channel_id: 99, trigger_text: 'not theirs', match_type: 'exact', response: 'x', cooldown: 0, is_enabled: 1, use_count: 0, rule_json: null }];
    const execute = async (sql, p = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (/^SELECT .* FROM tokes_auto_responders WHERE channel_id = \? ORDER BY/.test(s)) return [responders.filter((r) => r.channel_id === p[0]).map((r) => ({ ...r }))];
        if (/^SELECT id, .* FROM tokes_auto_responders WHERE id = \? AND channel_id = \?/.test(s)) return [responders.filter((r) => r.id === Number(p[0]) && r.channel_id === p[1]).map((r) => ({ ...r }))];
        if (/^INSERT INTO tokes_auto_responders/.test(s)) { responders.push({ id: responders.length + 1, channel_id: p[0], trigger_text: p[1], match_type: p[2], response: p[3], cooldown: p[4], created_by: p[5], rule_json: p[6], is_enabled: 1, use_count: 0 }); return [{ insertId: responders.length }]; }
        if (/^UPDATE tokes_auto_responders SET/.test(s)) { Object.assign(responders.find((r) => r.id === Number(p[6])), { trigger_text: p[0], match_type: p[1], response: p[2], cooldown: p[3], is_enabled: p[4], rule_json: p[5] }); return [{ affectedRows: 1 }]; }
        if (/^DELETE FROM tokes_auto_responders WHERE id = \? AND channel_id = \?/.test(s)) { const i = responders.findIndex((r) => r.id === Number(p[0]) && r.channel_id === p[1]); if (i >= 0) responders.splice(i, 1); return [{ affectedRows: i >= 0 ? 1 : 0 }]; }
        return tables.execute(sql, p);
    };
    const profile = { id: 7, settings: {} };
    const store = { prefix: 'stream_bot_', ensureProfile: async () => profile, getProfileByOwner: async () => profile, getProfile: async () => profile, getTwitchGrant: async () => null, listAutomations: async () => [],
        listChannels: async () => [{ platform: 'twitch', platform_user_id: TWITCH, login: 'maplehollow_tv' }, { platform: 'kick', platform_user_id: KICK, login: 'maplehollow' }] };
    const app = express();
    app.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; next(); },
        createBasicsRouter({ getSb: async () => ({ store }), db: { execute, query: execute }, bots: {} }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const call = async (method, path, body) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}${API}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: r.status, ...(await r.json()) };
    };
    try { return await run({ call, tables, responders }); } finally { server.closeAllConnections?.(); server.close(); }
}
const keys = (list) => list.map((c) => c.key);

test('the other built-in commands and the games: a game\'s commands are there only while it is on', async () => {
    await serve(async ({ call, tables }) => {
        const { channels } = await call('GET', '');
        assert.deepEqual(channels.map((c) => c.platform), ['twitch', 'kick']);
        for (const ch of channels) {
            assert.deepEqual(keys(ch.others), ['so', 'source']);
            assert.deepEqual(ch.games, { tokes: false, spark: false, sessions: false, strains: false, trivia: false });
            assert.equal(ch.others.some((c) => ch.defaults.some((d) => d.key === c.key)), false, 'no command twice on the page');
        }
        assert.deepEqual([channels[0].others[0].enabled, channels[0].others[0].modOnly, channels[0].others[0].cooldown], [true, true, 10], 'as the chat bot treats it');
        const on = await call('PUT', `/twitch/${TWITCH}`, { games: { trivia: true, nonsense: true } });
        assert.equal(on.games.trivia, true);
        assert.ok(keys(on.others).includes('trivia'));
        assert.deepEqual(JSON.parse(tables.channels[0].features_enabled), { commands: true, trivia: true }, 'nothing else changed, and only a known game');
        assert.deepEqual(JSON.parse(tables.channels[1].features_enabled), { commands: true }, 'the Kick channel is another one');
        const off = await call('PUT', `/twitch/${TWITCH}`, { games: { trivia: false } });
        assert.equal(keys(off.others).includes('trivia'), false);
    });
});

test('a command that is not ready-made: on or off, other names, how often and who; it has no reply of its own', async () => {
    await serve(async ({ call, tables }) => {
        const r = await call('PUT', `/kick/${KICK}/so`, { enabled: false, aliases: ['shout'], cooldown: '45', modOnly: false, broadcasterOnly: true, response: 'ignored', name: 'ignored' });
        assert.equal(r.ok, true);
        assert.deepEqual(r.others.find((c) => c.key === 'so'), { key: 'so', name: 'so', description: 'Shout out another streamer', enabled: false, aliases: ['shout'], cooldown: 45, modOnly: false, broadcasterOnly: true, platforms: ['twitch', 'kick'] });
        const row = tables.overrides.find((o) => o.command_key === 'so');
        assert.deepEqual([row.channel_id, row.custom_name, row.custom_response], [32, null, null]);
        assert.equal((await call('PUT', `/kick/${KICK}/so`, { enabled: true, cooldown: 'soon' })).status, 400);
        for (const key of ['lit', 'cfx', 'nothing', 'phrase']) assert.equal((await call('PUT', `/twitch/${TWITCH}/${key}`, { enabled: true })).status, 404, `${key}: its game is off, or it is no command`);
        assert.equal((await call('PUT', '/twitch/900000002/so', { enabled: true })).status, 404, 'not their channel');
    });
});

test('keyword replies: add, change, switch off and delete, on Twitch and on Kick, and never on somebody else\'s channel', async () => {
    await serve(async ({ call, responders, tables }) => {
        for (const at of [`/twitch/${TWITCH}`, `/kick/${KICK}`]) {
            assert.deepEqual((await call('GET', `${at}/responders`)).responders, [], at);
            const added = await call('POST', `${at}/responders`, { trigger_text: 'discord', match_type: 'word', response: 'Join us', cooldown: 30, rule: { none: ['nitro'] } });
            assert.equal(added.success, true);
            const [r] = (await call('GET', `${at}/responders`)).responders;
            assert.deepEqual([r.trigger_text, r.match_type, r.response, r.cooldown, r.rule], ['discord', 'word', 'Join us', 30, { all: [], any: [], none: ['nitro'] }]);
            assert.equal((await call('PUT', `${at}/responders/${r.id}`, { trigger_text: 'discord', match_type: 'exact', response: 'Come in', cooldown: 5, is_enabled: false })).success, true);
            assert.deepEqual((await call('GET', `${at}/responders`)).responders.map((x) => [x.match_type, x.response, x.is_enabled]), [['exact', 'Come in', 0]]);
            assert.equal((await call('PUT', `${at}/responders/1`, { trigger_text: 'a', response: 'b' })).status, 404, 'a reply of another channel');
            assert.equal((await call('DELETE', `${at}/responders/${r.id}`)).success, true);
        }
        assert.deepEqual(responders.map((r) => r.id), [1]);
        assert.equal((await call('POST', '/twitch/900000002/responders', { trigger_text: 'a', response: 'b' })).status, 404);
        const lists = await call('PUT', `/twitch/${TWITCH}/phrase-lists`, { lists: 'questions: where, how do i' });
        assert.deepEqual(lists.lists, { questions: ['where', 'how do i'] }, 'the lists have their own address, not that of a command');
        assert.deepEqual(JSON.parse(tables.channels[0].features_enabled).phrase_lists, { questions: ['where', 'how do i'] });
    });
    await serve(async ({ call }) => {
        for (const [m, p] of [['GET', `/twitch/${TWITCH}/responders`], ['POST', `/twitch/${TWITCH}/responders`], ['PUT', `/twitch/${TWITCH}/phrase-lists`], ['PUT', `/twitch/${TWITCH}/so`]]) assert.equal((await call(m, p, m === 'GET' ? undefined : {})).status, 401, `${m} ${p}`);
    }, { user: null });
});

test('the old addresses lead to Studio Web > Commands, on the same channel', async () => {
    const { default: router, ownCommandsHref } = await import('../dashboard/routes/stream-bot-channel.js');
    const app = express();
    app.use(router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const to = async (p) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { redirect: 'manual' }); return [r.status, r.headers.get('location')]; };
    try {
        assert.deepEqual(await to('/stream/bot/commands'), [302, '/studio/web/commands#swo']);
        assert.deepEqual(await to('/stream/bot/commands/900000001'), [302, '/studio/web/commands?channel=twitch:900000001#swo']);
        assert.deepEqual(await to('/stream/bot/commands/%2F%2Fevil.example'), [302, '/studio/web/commands#swo'], 'only a channel id is carried over');
    } finally { server.closeAllConnections?.(); server.close(); }
    assert.equal(ownCommandsHref({ platform: 'kick', channelId: '800000001' }), '/studio/web/commands?channel=kick:800000001#swo');
});

test('ownership: only a Twitch channel linked to the user\'s own profile that the channel bot serves', async () => {
    const { twitchChannelBots } = await import('../dashboard/routes/stream-bot-channel.js');
    const store = {
        getProfileByOwner: async (id) => (id === 'owner' ? { id: 7 } : null),
        listChannels: async () => [{ platform: 'twitch', platform_user_id: '700000001', login: 'maplehollow_tv' }, { platform: 'twitch', platform_user_id: '700000009', login: 'no_bot_there' }, { platform: 'kick', platform_user_id: '700000002' }],
    };
    const db = { execute: async (sql, [cid]) => [[cid === '700000001' ? { id: 2, channel_id: '700000001', channel_name: 'maplehollow_tv' } : undefined].filter(Boolean)] };
    assert.deepEqual(await twitchChannelBots({ store, db, ownerId: 'owner' }), [{ id: 2, channelId: '700000001', name: 'maplehollow_tv' }]);
    assert.deepEqual(await twitchChannelBots({ store, db, ownerId: 'someone-else' }), [], 'not your profile');
});

test('what is changed here is in the activity log: who switched, changed, added or deleted what, and nothing when nothing changed', async () => {
    const log = [];
    setActivityLog({ record: async (e) => { log.push(e); return true; } });
    const last = () => { const e = log.pop(); return [e.profileId, e.area, e.action, e.target, JSON.parse(detailOf(e.before, e.after) || 'null')]; };
    try {
        await serve(async ({ call }) => {
            const at = `/twitch/${TWITCH}`;
            const { id } = await call('POST', `${at}/responders`, { trigger_text: 'discord', match_type: 'word', response: 'Join us', cooldown: 30 });
            assert.deepEqual(last(), [7, 'commands', 'add', 'Keyword reply "discord" on maplehollow_tv', { after: { trigger: 'discord', match: 'word', reply: 'Join us', cooldown: 30, on: true, rule: null } }]);
            const same = { trigger_text: 'discord', match_type: 'word', response: 'Join us', cooldown: 30 };
            await call('PUT', `${at}/responders/${id}`, { ...same, is_enabled: false });
            assert.deepEqual(last(), [7, 'commands', 'off', 'Keyword reply "discord" on maplehollow_tv', { before: { on: true }, after: { on: false } }]);
            await call('PUT', `${at}/responders/${id}`, { ...same, is_enabled: false });
            await call('PUT', `${at}/responders/${id}`, { ...same, is_enabled: false, response: 'Come in' });
            assert.deepEqual([log.length, last().at(-1)], [1, { before: { reply: 'Join us' }, after: { reply: 'Come in' } }], 'a save that changes nothing is no change');
            await call('PUT', `${at}/phrase-lists`, { lists: 'questions: where' });
            assert.deepEqual(last().slice(2, 4), ['set', 'Phrase lists on maplehollow_tv']);
            await call('DELETE', `${at}/responders/${id}`);
            assert.deepEqual(last().slice(2, 4), ['delete', 'Keyword reply "discord" on maplehollow_tv']);
            const so = { aliases: [], cooldown: 10, modOnly: true, broadcasterOnly: false };
            await call('PUT', `${at}/so`, { ...so, enabled: false });
            assert.deepEqual(last(), [7, 'commands', 'off', '!so on maplehollow_tv', { before: { enabled: true }, after: { enabled: false } }]);
            await call('PUT', `${at}/so`, { ...so, enabled: false });
            assert.equal(log.length, 0, 'saved again as it was');
            await call('PUT', `${at}/so`, { ...so, enabled: false, cooldown: 60 });
            assert.deepEqual(last().slice(2), ['edit', '!so on maplehollow_tv', { before: { cooldown: 10 }, after: { cooldown: 60 } }]);
            await call('PUT', `${at}/uptime`, { enabled: true, aliases: [], name: 'howlong' });
            assert.deepEqual(last().slice(2, 4), ['edit', '!howlong on maplehollow_tv'], 'a ready-made command too');
            await call('POST', `${at}/starter`, {});
            assert.deepEqual(last().slice(2, 4), ['on', 'The starter set on maplehollow_tv']);
            assert.equal(log.length, 0);
        });
    } finally { setActivityLog(null); }
});

test('a command that was imported says where it came from', async () => {
    const db = chatBotTables({ custom: [{ command_name: 'lurk', created_by: 'Imported from Firebot', is_enabled: 0 }, { command_name: 'rules', created_by: 'Juniper' }] });
    assert.deepEqual((await listCustomCommands(db, 31)).map((c) => [c.name, c.importedFrom]), [['lurk', 'Firebot'], ['rules', null]]);
});

// ── the page ──
const plain = (over) => ({ key: 'so', name: 'so', description: 'Shout out another streamer', enabled: true, aliases: [], cooldown: 10, modOnly: true, broadcasterOnly: false, platforms: ['twitch', 'kick'], ...over });
const channel = (platform, channelId, over = {}) => ({ platform, channelId, name: 'maplehollow', prefix: '!', commandsOn: true, cooldownChannel: 0, cooldownViewer: 0, welcome: '', defaults: [], others: [plain()],
    games: { tokes: false, spark: false, sessions: false, strains: false, trivia: false }, ...over });
const own = (id, platform, channelId, commands = []) => ({ id, platform, channelId, name: 'maplehollow', commandsOn: true, chatEdit: 'off', commands: commands.map((c) => ({ response: 'hi', cooldown: 5, options: {}, enabled: true, importedFrom: null, ...c })), builtins: [] });
const responder = (id, trigger_text) => ({ id, trigger_text, match_type: 'contains', response: 'Hello', cooldown: 5, is_enabled: 1, rule: null, use_count: 0 });
const open = ({ search = '', list = [channel('twitch', TWITCH), channel('kick', KICK)], ownList = [own(31, 'twitch', TWITCH), own(32, 'kick', KICK)], api = {} } = {}) => studioPage('studio-web-commands', { search,
    scripts: ['kick-dashboard.js', 'channel-responders.js', 'studio-web/commands-own.js', 'studio-web/common.js', 'studio-web/commands.js'],
    api: { [`GET ${API}`]: { channels: list, publicPage: {} }, 'GET /stream/bot/api/commands': { channels: ownList, variables: [], choices: {} },
        [`GET ${API}/twitch/${TWITCH}/responders`]: { responders: [responder(1, 'on twitch')], phraseLists: { hi: ['hello', 'hey'] } }, [`GET ${API}/kick/${KICK}/responders`]: { responders: [responder(2, 'on kick')], phraseLists: {} }, ...api } });
const said = (n) => n.textContent.replace(/\s+/g, ' ').trim();

test('the page shows the keyword replies of the channel that is chosen, and saves to that one', async () => {
    const p = await open({ api: { [`POST ${API}/kick/${KICK}/responders`]: { success: true, id: 3 } } });
    assert.match(said(p.$('ar-list')), /on twitch/);
    assert.equal(p.$('ar-lists').value, 'hi: hello, hey');
    await p.set('swc-channel', `kick:${KICK}`);
    assert.match(said(p.$('ar-list')), /on kick/);
    assert.doesNotMatch(said(p.$('ar-list')), /on twitch/);
    assert.equal(p.$('ar-lists').value, '');
    p.$('ar-trigger').value = 'socials'; p.$('ar-resp').value = 'Here'; p.$('ar-cd').value = '10';
    await p.click('ar-add');
    const sent = p.calls.find((c) => c.method === 'POST');
    assert.equal(sent.url, `${API}/kick/${KICK}/responders`);
    assert.deepEqual([sent.body.trigger_text, sent.body.response], ['socials', 'Here']);
});

test('phrase lists of one channel never wait in the box to be saved to another', async () => {
    const p = await open({ api: { [`GET ${API}/kick/${KICK}/responders`]: { status: 500, error: 'Failed to load auto-responders' } } });
    assert.equal(p.$('ar-lists').value, 'hi: hello, hey');
    await p.set('swc-channel', `kick:${KICK}`);
    assert.equal(p.$('ar-lists').value, '');
});

test('what is typed for a keyword reply stays while something else on the page is saved', async () => {
    const p = await open({ api: { [`PUT ${API}/twitch/${TWITCH}`]: { ...channel('twitch', TWITCH, { games: { trivia: true } }), message: 'Saved.' } } });
    const asked = () => p.calls.filter((c) => c.url.endsWith('/responders')).length;
    p.$('ar-trigger').value = 'half typed';
    const before = asked();
    await p.submit('swc-chat-form');
    assert.deepEqual([p.$('ar-trigger').value, asked()], ['half typed', before]);
});

test('a link opens the page on its channel, for your own commands too', async () => {
    const p = await open({ search: `?channel=kick:${KICK}` });
    assert.deepEqual([p.$('swc-channel').value, p.$('swo-channel').value], [`kick:${KICK}`, '32']);
    assert.match(said(p.$('ar-list')), /on kick/);
    const wrong = await open({ search: '?channel=twitch:1' });
    assert.deepEqual([wrong.$('swc-channel').value, wrong.$('swo-channel').value], [`twitch:${TWITCH}`, '31'], 'not a channel of theirs: the first one');
});

test('games and other commands wait behind a fold; switching a game on brings its commands', async () => {
    const p = await open({ api: {
        [`PUT ${API}/twitch/${TWITCH}`]: (url, body) => ({ ...channel('twitch', TWITCH, { games: { trivia: body.games.trivia }, others: [plain(), plain({ key: 'trivia', name: 'trivia', modOnly: false })] }), message: 'Saved.' }),
        [`PUT ${API}/twitch/${TWITCH}/so`]: { ...channel('twitch', TWITCH), message: 'Saved.' } } });
    const fold = p.$('swc-more');
    assert.deepEqual([fold.hidden, fold.hasAttribute('open')], [false, false]);
    fold.remove();
    assert.doesNotMatch(p.document.body.textContent + said(fold.querySelector('summary')), /cannabis|smoke|toke|strain/i, 'no word about it for whoever has the games off and leaves the fold closed');
    assert.match(fold.textContent, /about cannabis/, 'said to whoever opens it');
    p.document.body.append(fold);
    assert.deepEqual(p.all('#swc-others .cf-row-label').map(said), ['!so']);
    assert.deepEqual(p.all('#swc-others label').map(said), ['!so', 'Other names, separated by spaces', 'Cooldown per viewer (seconds)', 'Who can use it'], 'no name, reply or options: it has none of its own');
    await p.click(p.all('#swc-others button')[0]);
    assert.deepEqual(p.calls.at(-1), { method: 'PUT', url: `${API}/twitch/${TWITCH}/so`, body: { enabled: true, aliases: [], cooldown: '10', modOnly: true, broadcasterOnly: false } });
    p.$('swc-game-trivia').checked = true;
    await p.change('swc-game-trivia');
    assert.deepEqual(p.calls.at(-1).body, { games: { trivia: true } });
    assert.deepEqual(p.all('#swc-others .cf-row-label').map(said), ['!so', '!trivia']);
    assert.equal(p.text('swc-games-status'), 'Trivia is on.');
    const none = await open({ list: [], ownList: [] });
    assert.deepEqual([none.$('swc-more').hidden, none.$('keyword-replies').hidden], [true, true], 'nothing to set without a channel');
});

test('while chat commands are off, your own commands say where the switch is: on this page', async () => {
    const p = await open({ ownList: [{ ...own(31, 'twitch', TWITCH), commandsOn: false }] });
    const label = p.document.querySelector('label[for="swc-chat-on"]').textContent;
    assert.equal(p.text('swo-status'), `Chat commands are switched off on maplehollow. Switch on "${label}" above for that channel.`);
});

test('imported commands that are still off are counted, with the way to switch them on together', async () => {
    const hint = async (commands) => { const p = await open({ ownList: [own(31, 'twitch', TWITCH, commands)] }); return p.$('swo-imported').hidden ? null : said(p.$('swo-imported')); };
    const imported = (name, enabled) => ({ name, enabled, importedFrom: 'Nightbot' });
    assert.equal(await hint([imported('a', false), imported('b', false), { name: 'c', enabled: false }]), '2 imported commands are still off. Switch them on below, or all at once with the switchover.');
    assert.match(await hint([imported('a', false), imported('b', true)]), /^1 imported command is still off\. Switch it on below/);
    assert.equal(await hint([imported('a', true), { name: 'c', enabled: false }]), null);
});
