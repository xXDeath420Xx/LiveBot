import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REST, Routes } from 'discord.js';
import { changedBy, changeLabel, changeWords, createNoteStore, emojiKey, noteKeys as K, KEY_PREFIX, ROOM_FEATURE } from '../core/action-notes.js';
import { wrapRestPrototype } from '../core/rest-delete-hook.js';
import { runWithCorrelation, runWithoutCorrelation, getRequester, setRequester, requesterOf, correlationHeaders, acceptRequester, correlationMiddleware, FOR_HEADER } from '../core/correlation.js';
import { asks } from '../core/log-who.js';

/*
 * Discord's audit log names our bot, never the person who asked it to. The bot leaves a note about every change it sends:
 * which feature, why and for whom (core/action-notes.js). The logs read it (core/log-who.js, tests/log-who.test.js).
 */

const G = '100000000000000001', C = '300000000000000001', M = '600000000000000001', U = '400000000000000001', ANA = '400000000000000002', R = '500000000000000001', BOT = '400000000000000099';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('what a request changes, by discord.js\' own routes', () => {
    const cases = [
        ['PUT', Routes.guildMemberRole(G, U, R), null, [K.role(G, U, R, true)]],
        ['DELETE', Routes.guildMemberRole(G, U, R), null, [K.role(G, U, R, false)]],
        ['PATCH', Routes.guildMember(G, U), { roles: [R] }, [K.member(G, U, 'roles')]],
        ['PATCH', Routes.guildMember(G, U), { nick: null }, [K.member(G, U, 'nick')]],
        ['PATCH', Routes.guildMember(G, U), { communication_disabled_until: 'x' }, [K.member(G, U, 'timeout')]],
        ['PATCH', Routes.guildMember(G, U), { channel_id: C, mute: true }, [K.member(G, U, 'mute'), K.member(G, U, 'channel')]],
        ['PATCH', Routes.guildMember(G, '@me'), { nick: 'Recording' }, [K.member(G, BOT, 'nick')]],
        ['DELETE', Routes.guildMember(G, U), null, [K.member(G, U, 'kick')]],
        ['PUT', Routes.guildBan(G, U), {}, [K.member(G, U, 'ban')]],
        ['DELETE', Routes.guildBan(G, U), null, [K.member(G, U, 'unban')]],
        ['PATCH', Routes.guild(G), { name: 'x' }, [K.thing(G)]],
        ['POST', Routes.guildChannels(G), { name: 'Staff Chat!' }, [K.made(G, 'channel', 'staff-chat')]],
        ['POST', Routes.guildRoles(G), { name: 'Helper' }, [K.made(G, 'role', 'Helper')]],
        ['PATCH', Routes.guildRole(G, R), { name: 'x' }, [K.thing(R)]],
        ['DELETE', Routes.guildRole(G, R), null, [K.gone(R)]],
        ['PATCH', Routes.channel(C), { name: 'x' }, [K.thing(C)]],
        ['DELETE', Routes.channel(C), null, [K.gone(C)]],
        ['PUT', Routes.channelPermission(C, R), {}, [K.rule(C, R)]],
        ['POST', Routes.threads(C, M), { name: 'Plans' }, [K.made(C, 'thread', 'plans')]],
        ['POST', Routes.channelInvites(C), {}, [K.made(C, 'invite')]],
        ['DELETE', Routes.invite('abc-12'), null, [K.invite('abc-12')]],
        ['PUT', Routes.channelMessagesPin(C, M), null, [K.pin(C)]],
        ['DELETE', Routes.channelMessageAllReactions(C, M), null, [K.reactions(M)]],
        ['DELETE', Routes.channelMessageReaction(C, M, encodeURIComponent('🎉')), null, [K.reactions(M, '🎉')]],
        ['DELETE', Routes.channelMessageReaction(C, M, `wave:${R}`), null, [K.reactions(M, R)]],
        ['POST', Routes.guildScheduledEvents(G), { name: 'Quiz' }, [K.made(G, 'event', 'quiz')]],
        ['DELETE', Routes.guildAutoModerationRule(G, R), null, [K.gone(R)]],
        ['DELETE', Routes.guildSoundboardSound(G, R), null, [K.gone(R)]],
    ];
    for (const [method, route, body, keys] of cases) assert.deepEqual(changedBy(method, route, body, BOT), keys, `${method} ${route}`);
});

test('what changes nothing the logs tell of leaves no note, and no key holds a token', () => {
    const madeUp = 'x'.repeat(68);
    for (const [method, route, body] of [
        ['GET', Routes.guildMember(G, U)], ['POST', Routes.channelMessages(C), { content: 'hi' }], ['PATCH', Routes.channelMessage(C, M), {}], ['DELETE', Routes.channelMessage(C, M)],
        ['DELETE', Routes.webhookMessage(C, madeUp, M)], ['POST', Routes.interactionCallback(C, madeUp), {}], ['PATCH', Routes.guildMember(G, U), {}], ['PUT', Routes.applicationGuildCommands(BOT, G), []],
        ['DELETE', Routes.channelMessageUserReaction(C, M, encodeURIComponent('🎉'), U)],
    ]) assert.equal(changedBy(method, route, body, BOT), null, `${method} ${route}`);
});

test('the keys the logs look for are the keys the notes have', () => {
    const guild = { id: G };
    const member = { id: U, guild, nickname: null, communicationDisabledUntilTimestamp: 1 };
    const has = (ask, method, route, body) => assert.ok([ask].flat().flatMap((a) => a.notes).includes(changedBy(method, route, body, BOT)?.[0]), `${method} ${route}`);
    has(asks.roles(member, [R], []), 'PUT', Routes.guildMemberRole(G, U, R));
    has(asks.roles(member, [], [R]), 'PATCH', Routes.guildMember(G, U), { roles: [] });
    has(asks.nickname(member), 'PATCH', Routes.guildMember(G, U), { nick: '' });
    has(asks.timeout(member), 'PATCH', Routes.guildMember(G, U), { communication_disabled_until: null });
    has(asks.channelCreated({ id: C, name: 'staff-chat', guild }), 'POST', Routes.guildChannels(G), { name: 'Staff Chat' });
    has(asks.channelDeleted({ id: C }), 'DELETE', Routes.channel(C));
    has(asks.channelChanged({ id: C, name: 'x' }, ['name']), 'PATCH', Routes.channel(C), {});
    has(asks.channelChanged({ id: C }, [], [R]), 'PUT', Routes.channelPermission(C, R), {});
    has(asks.roleCreated({ id: R, name: 'Helper', guild }), 'POST', Routes.guildRoles(G), { name: 'Helper' });
    has(asks.roleDeleted({ id: R }), 'DELETE', Routes.guildRole(G, R));
    has(asks.kicked(member), 'DELETE', Routes.guildMember(G, U));
    has(asks.unbanned({ user: member, guild }), 'DELETE', Routes.guildBan(G, U));
    has(asks.inviteDeleted({ code: 'abc' }), 'DELETE', Routes.invite('abc'));
    has(asks.pins({ id: C }), 'PUT', Routes.channelMessagesPin(C, M));
    has(asks.reactionsCleared(M, { id: null, name: '🎉' }), 'DELETE', Routes.channelMessageReaction(C, M, encodeURIComponent('🎉')));
    has(asks.thing(guild, 'event', 'Create', M, { name: 'Quiz' }), 'POST', Routes.guildScheduledEvents(G), { name: 'Quiz' });
    has(asks.stage({ channelId: C, id: M }, 'Create'), 'POST', Routes.stageInstances(), { channel_id: C });
    assert.equal(emojiKey('%F0%9F%8E%89'), '🎉');
});

test('the feature in words; a side effect is not put down to the command it happened in', () => {
    const who = { userId: ANA, via: '/daily' };
    assert.deepEqual(changeWords({ file: 'core/leveling-manager.js', fn: 'applyRewardRoles' }, who), { label: 'level reward', forId: ANA, via: null });
    assert.deepEqual(changeWords({ file: 'core/ticket-manager.js' }, { userId: ANA, via: '/support ticket close' }), { label: 'tickets', forId: ANA, via: '/support ticket close' });
    assert.deepEqual(changeWords({ file: 'core/reaction-role-manager.js' }, null), { label: 'reaction roles', forId: null, via: null });
    assert.equal(changeLabel({ file: 'dashboard/routes/api/features/role-manager.js' }), 'dashboard');
    assert.equal(changeLabel({ file: 'core/voice-room-actions.js' }), ROOM_FEATURE);   // the buttons and /voice alike
    assert.equal(changeLabel({ file: null }), null);
});

/** The calls of ioredis the store makes, shared by two processes. */
function sharedRedis() {
    const data = new Map();
    const does = {
        rpush: (k, v) => { data.set(k, [...(data.get(k) || []), v]); return data.get(k).length; }, ltrim: (k, from) => { data.set(k, data.get(k).slice(from)); return 'OK'; },
        pexpire: () => 1, lrange: (k) => data.get(k) || [],
    };
    const multi = () => {
        const todo = [];
        return { ...Object.fromEntries(Object.keys(does).map((name) => [name, (...args) => { todo.push([name, args]); }])), exec: async () => todo.map(([name, args]) => [null, does[name](...args)]) };
    };
    return { data, client: { multi } };
}

test('a note reaches the process that logs the change, and only the bot that made it is believed', async () => {
    const { data, client } = sharedRedis();
    let now = 1_000_000;
    const [dashboard, bot] = [1, 2].map(() => createNoteStore({ getRedis: async () => client, now: () => now }));
    const key = K.role(G, U, R, true);
    await dashboard.put([key], { botId: BOT, label: 'dashboard', forId: ANA, via: 'dashboard', reason: 'Asked for it' });
    assert.deepEqual([...data.keys()], [KEY_PREFIX + key]);
    assert.deepEqual(await bot.find(['other', key], { botId: BOT }), { b: BOT, l: 'dashboard', r: 'Asked for it', q: ANA, v: 'dashboard', t: now });
    assert.equal(await bot.find([key], { botId: ANA }), null, 'another bot did this one');
    assert.equal(await bot.find([]), null);
    // Standing for a change on its own: soon after, and once.
    now += 10_000;
    assert.ok(await bot.find([key], { freshMs: 15_000 }));
    assert.equal(await bot.find([key], { freshMs: 15_000 }), null, 'the same note does not stand for a second change');
    await dashboard.put([key], { botId: BOT, label: 'x' });
    now += 20_000;
    assert.equal(await bot.find([key], { freshMs: 15_000 }), null, 'too long ago');
    now += 11 * 60_000;
    assert.equal(await dashboard.find([key]), null, 'after ten minutes nobody remembers it');
});

test('the newest note counts, whichever key it is under and whichever process wrote it', async () => {
    const { client } = sharedRedis();
    let now = 1_000_000;
    const [dashboard, bot] = [1, 2].map(() => createNoteStore({ getRedis: async () => client, now: () => now }));
    const [one, all] = [K.role(G, U, R, true), K.member(G, U, 'roles')];
    await bot.put([one], { botId: BOT, label: 'roles', forId: ANA });
    now += 60_000;
    await bot.put([all], { botId: BOT, label: 'sticky roles' });
    assert.equal((await bot.find([one, all])).l, 'sticky roles', 'the first key has a note as well, of another request');
    now += 60_000;
    await dashboard.put([one], { botId: BOT, label: 'dashboard', forId: '300000000000000077' });
    assert.equal((await bot.find([one])).q, '300000000000000077', 'this process knows an older one of its own');
    now += 11 * 60_000;
    assert.equal(await bot.find([one, all]), null, 'Redis keeps the list as long as its newest note; each is still only good for ten minutes');
});

test('two people who do the same at the same moment: the reason tells them apart, else neither is named', async () => {
    const BEN = '300000000000000077';
    let now = 1_000_000;
    const store = createNoteStore({ now: () => now });
    const ask = (reason) => store.find(['k'], { botId: BOT, reason });
    await store.put(['k'], { botId: BOT, label: 'member page', via: '/timeout', forId: ANA, reason: 'Spam ' });
    now += 300;
    await store.put(['k'], { botId: BOT, label: 'member page', via: '/timeout', forId: BEN, reason: 'Raid' });
    assert.deepEqual([(await ask('Spam')).q, (await ask('Raid')).q], [ANA, BEN]);
    assert.equal(await ask('Something else'), null, 'neither of them: Discord writes back the reason it was sent');
    assert.equal(await ask(null), null);
    now += 300;
    await store.put(['k'], { botId: BOT, label: 'member page', via: 'dashboard', forId: ANA, reason: 'Raid' });
    assert.deepEqual(await ask('Raid'), { b: BOT, l: 'member page', r: 'Raid', q: null, v: null, t: now }, 'what they agree on is still said');
    now += 20_000;
    await store.put(['k'], { botId: BOT, label: 'member page', via: '/timeout', forId: BEN, reason: 'Raid' });
    assert.equal((await ask('Raid')).q, BEN, 'twenty seconds later it can only be the last one');
    // A request whose reason nobody saw may belong to any entry.
    await store.put(['x'], { botId: BOT, forId: ANA });
    assert.equal((await store.find(['x'], { botId: BOT, reason: 'Spam' })).q, ANA);
});

test('without an entry two such notes name nobody, now or for the change after it', async () => {
    let now = 1_000_000;
    const store = createNoteStore({ now: () => now });
    for (const forId of [ANA, '300000000000000077']) { await store.put(['k'], { botId: BOT, label: 'purge', forId }); now += 100; }
    assert.deepEqual([(await store.find(['k'], { freshMs: 15_000 })).q, await store.find(['k'], { freshMs: 15_000 })], [null, null]);
});

test('a key keeps the last five notes, no more', async () => {
    const { data, client } = sharedRedis();
    const store = createNoteStore({ getRedis: async () => client });
    for (let i = 0; i < 8; i++) await store.put(['k'], { botId: BOT, reason: `r${i}` });
    assert.equal(data.get(`${KEY_PREFIX}k`).length, 5);
    assert.equal(store._local.get('k').notes.length, 5);
    assert.equal((await store.find(['k'], { reason: 'r3' })).r, 'r3');
    assert.equal(await store.find(['k'], { reason: 'r2' }), null);
});

test('without Redis, or with a broken one, notes still work in the process and nothing throws', async () => {
    const alone = createNoteStore();
    await alone.put(['k'], { botId: BOT });
    assert.equal((await alone.find(['k'])).b, BOT);
    const broken = createNoteStore({ getRedis: async () => ({ multi: () => { throw new Error('down'); } }), timeoutMs: 20 });
    await broken.put(['k'], { botId: BOT });
    assert.equal((await broken.find(['k'])).b, BOT);
    assert.equal(await broken.find(['nothing']), null);
});

test('the hook: noted before the request goes out, without holding it up, and never with the bot\'s token', async () => {
    const kept = [];
    let sent = null;
    class Rest {
        async resolveRequest(request) { sent = request; return { fetchOptions: { headers: { Authorization: `Bot ${Buffer.from(BOT).toString('base64')}.abc.def` } } }; }
    }
    wrapRestPrototype(Rest.prototype, { root, notes: { put: (keys, did) => { kept.push([keys, did]); return new Promise(() => {}); } }, store: { record: async () => { throw new Error('no deletion'); } } });
    const rest = new Rest();
    const request = { method: 'PATCH', fullRoute: Routes.channel(C), body: { name: 'new' }, reason: 'Theme' };
    const resolved = await runWithCorrelation(null, () => rest.resolveRequest(request), { userId: ANA, via: 'dashboard' });
    assert.equal(sent, request, 'the request itself is not touched');
    assert.ok(resolved.fetchOptions);
    assert.deepEqual(kept[0][0], [K.thing(C)]);
    const { botId, forId, via, reason } = kept[0][1];
    assert.deepEqual({ botId, forId, via, reason }, { botId: BOT, forId: ANA, via: 'dashboard', reason: 'Theme' });
    assert.ok(!JSON.stringify(kept).includes('abc.def'));
    await rest.resolveRequest({ method: 'POST', fullRoute: Routes.channelMessages(C), body: { content: 'hi' } });
    assert.equal(kept.length, 1, 'a message is no change');
    assert.equal(typeof REST.prototype.resolveRequest, 'function', 'the method this hangs on is still there in discord.js');
});

test('for whom: the person of the request, for ten minutes, never carried into another event', async () => {
    assert.equal(getRequester(), null);
    runWithCorrelation(null, () => {
        assert.deepEqual(getRequester(), { userId: ANA, via: '/qotd post' });
        assert.equal(getRequester(Date.now() + 11 * 60_000), null, 'a timer that goes on is not their doing any more');
        assert.equal(runWithoutCorrelation(() => getRequester()), null);
        assert.equal(runWithCorrelation(null, () => getRequester()), null, 'a request of its own starts with nobody');
        setRequester(U, '/ban');
        assert.deepEqual(getRequester(), { userId: U, via: '/ban' });
        setRequester('not an id');
        assert.equal(getRequester().userId, U);
    }, { userId: ANA, via: '/qotd post' });
    runWithCorrelation(null, () => assert.equal(getRequester(), null), { userId: 'x' });
});

test('for whom: a command as it was typed, a button, and the bridge between processes', async () => {
    const command = { user: { id: ANA }, commandName: 'fun', isChatInputCommand: () => true, options: { getSubcommandGroup: () => null, getSubcommand: () => 'imagine' } };
    assert.deepEqual(requesterOf(command), { userId: ANA, via: '/fun imagine' });
    assert.deepEqual(requesterOf({ user: { id: ANA }, isChatInputCommand: () => false }), { userId: ANA, via: null });
    assert.equal(requesterOf(undefined), null);
    const headers = runWithCorrelation('dash-req-1', () => correlationHeaders(), { userId: ANA, via: '/mod temp role' });
    assert.deepEqual(acceptRequester(headers[FOR_HEADER]), { userId: ANA, via: '/mod temp role' });
    assert.deepEqual([acceptRequester(undefined), acceptRequester('x|y'), acceptRequester(`${ANA}|%`)], [null, null, { userId: ANA, via: null }]);
    // A visitor cannot say who they are with a header: only the bridge reads it, after its secret.
    const seen = await new Promise((resolve) => { correlationMiddleware()({ headers: { [FOR_HEADER]: ANA } }, { headersSent: true }, () => resolve(getRequester())); });
    assert.equal(seen, null);
});

test('a role that many people earned together is given for nobody, a level reward still says for whom', () => {
    const ana = { userId: ANA, via: '/counting' };
    for (const file of ['core/community-goals-manager.js', 'core/word-game-results.js']) assert.equal(changeWords({ file }, ana).forId, null, file);
    assert.deepEqual(changeWords({ file: 'core/leveling-manager.js' }, ana), { label: 'level reward', forId: ANA, via: null });
});
