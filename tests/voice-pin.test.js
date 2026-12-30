/*
 * /voice join pins the bot to a voice channel (core/voice-pin.js); /joinvc is the same command.
 *
 * The pin state machine: pinning, the reader's idle leave and follow-the-author moves suppressed, music from
 * another channel refused, the last person leaving (30 s grace, a rejoin cancels it), unpinning by someone else
 * refused, the bot moved out, a dropped connection rejoined, and a restart restoring the pin. Then both ways in:
 * the typed text form (`/voice join`, `/voice join #channel`, `/joinvc`) through the chat bridge and the
 * per-server slash shortcut /joinvc, and the bridge's reply for a word that is not a subcommand.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PermissionFlagsBits, Collection } from 'discord.js';
import {
    _setPinDeps, _resetPins, getPin, isPinned, pinChannel, unpin, canPin, canUnpin, pinnedRefusal,
    handlePinVoiceState, installPinGuards, restorePins, PinnedError, EMPTY_GRACE_MS, REJOIN_DELAY_MS, PIN_HOLD,
} from '../core/voice-pin.js';
import { voiceToolHolding, setLeavePolicyDeps, releaseVoice } from '../core/music-leave-policy.js';
import { pinnedTarget, _scheduleIdleLeaveForTests } from '../core/voice-reader-manager.js';
import { buildIndex, resolve, parseOptions, needsSubReply } from '../core/universal-commands.js';
import { MessageContextAdapter } from '../core/message-context-adapter.js';
import { buildShortcutJson, applyShortcut, namesFor, SHORTCUTS } from '../core/guild-shortcuts.js';
import { TEXT_ALIASES } from '../core/command-registration.js';
import { privateValue } from '../core/private-values.js';
import voiceCommand from '../commands/voice/voice.js';

// The real servers stand in config/private, which the public copy does not have: the tests use one of their own.
const REAL_SHORTCUT_GUILDS = SHORTCUTS.joinvc.guilds;
const SHORTCUT_GUILD = '100000000000000042';
SHORTCUTS.joinvc.guilds = [SHORTCUT_GUILD];
setLeavePolicyDeps({ is247: async () => false, transcribing: () => false, reading: () => false });
const flush = () => new Promise(r => setImmediate(r));

// ── fake Discord ───────────────────────────────────────────────────────────────────────────────

function perms(list = []) {
    return { has: (f) => list.includes(f) };
}

function world() {
    const channels = new Collection();
    const guild = {
        id: 'g1', ownerId: 'owner',
        channels: { cache: channels },
        members: { me: { id: 'bot', voice: { channelId: null } }, cache: new Map() },
        voiceStates: { cache: new Map() },   // who is where; as in a large server, without the members themselves
        roles: { cache: new Map() },
    };
    const vc = (id) => {
        const c = { id, name: id, guild, members: new Map(), isVoiceBased: () => true, isTextBased: () => true, permissionsFor: () => perms([PermissionFlagsBits.Connect, PermissionFlagsBits.ViewChannel]) };
        c.toString = () => `<#${id}>`;
        channels.set(id, c);
        return c;
    };
    const client = { user: { id: 'bot' }, guilds: { cache: new Map([['g1', guild]]) } };
    const member = (id, channel = null, permList = []) => {
        const m = { id, user: { id, bot: false }, voice: { channelId: channel?.id ?? null, channel }, permissions: perms(permList) };
        guild.members.cache.set(id, m);
        if (channel) joinChannel(m, channel);
        return m;
    };
    const joinChannel = (m, channel) => { guild.voiceStates.cache.set(m.id, { id: m.id, channelId: channel.id, member: null }); };
    const leaveChannel = (m) => { guild.voiceStates.cache.delete(m.id); m.voice = { channelId: null, channel: null }; };
    const calls = { acquire: [], left: [], sql: [] };
    const conn = new EventEmitter();
    const state = { queue: null, rows: [] };
    _resetPins();
    _setPinDeps({
        acquire: async (_client, channel) => {
            calls.acquire.push(channel.id);
            guild.members.me.voice.channelId = channel.id;
            state.queue = { guild, connection: conn };
            return { connection: conn, created: true };
        },
        getQueue: () => state.queue,
        leaveIfIdle: async (q, opts) => { calls.left.push(opts.reason); return true; },
        db: { execute: async (sql, params) => { calls.sql.push([sql.trim().split(/\s+/)[0], params]); return [state.rows]; } },
        transcriptionChannel: async () => null,
        readerDisown: async () => {},
        readerSkip: async () => {},
    });
    return { guild, client, vc, member, joinChannel, leaveChannel, calls, conn, state };
}

const voiceState = (guild, id, channelId, client) => ({ id, guild, channelId, client, member: { id } });

// ── who may pin and unpin ──────────────────────────────────────────────────────────────────────

test('anyone in the channel with Connect may pin; staff may pin anywhere; others are told why', () => {
    const w = world();
    const a = w.vc('a'), b = w.vc('b');
    assert.deepEqual(canPin(w.member('in', a), a), { ok: true, as: 'member' });
    assert.equal(canPin(w.member('mover', b, [PermissionFlagsBits.MoveMembers]), a).as, 'staff');
    assert.equal(canPin(w.member('admin', null, [PermissionFlagsBits.ManageGuild]), a).as, 'staff');
    const no = canPin(w.member('out', b), a);
    assert.equal(no.ok, false);
    assert.match(no.reason, /Join <#a> first/);
});

test('pin: the bot joins, the connection is held for music, and the pin is saved', async () => {
    const w = world();
    const a = w.vc('a');
    const maple = w.member('maple', a);
    const res = await pinChannel({ client: w.client, channel: a, member: maple });
    assert.equal(res.channelId, 'a');
    assert.deepEqual(w.calls.acquire, ['a']);
    assert.deepEqual(getPin('g1') && { channelId: getPin('g1').channelId, pinnedBy: getPin('g1').pinnedBy }, { channelId: 'a', pinnedBy: 'maple' });
    assert.equal(await voiceToolHolding('g1'), `held by ${PIN_HOLD}`, 'the music leave policy stays (no idle/empty leave)');
    assert.ok(w.calls.sql.some(([verb, p]) => verb === 'INSERT' && p[0] === 'g1' && p[2] === 'a' && p[3] === 'maple'));
    await unpin('g1');
    assert.equal(await voiceToolHolding('g1'), null, 'unpinning releases the hold');
    assert.ok(w.calls.sql.some(([verb, p]) => verb === 'DELETE' && p[0] === 'g1'));
});

test('unpinning by someone else is refused; the pinner and staff may', async () => {
    const w = world();
    const a = w.vc('a');
    const maple = w.member('maple', a);
    await pinChannel({ client: w.client, channel: a, member: maple });
    const pin = getPin('g1');
    assert.equal(canUnpin(w.member('rando', a), pin), false);
    assert.equal(canUnpin(maple, pin), true);
    assert.equal(canUnpin(w.member('mod', null, [PermissionFlagsBits.MoveMembers]), pin), true);
    assert.equal(canUnpin(w.member('admin', null, [PermissionFlagsBits.ManageGuild]), pin), true);
    await unpin('g1');
});

// ── nothing leaves or moves while pinned ───────────────────────────────────────────────────────

test('the reader\'s 5-minute idle leave does nothing while pinned', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world();
    let deleted = 0;
    const queue = { isPlaying: () => false, tracks: { size: 0 }, metadata: {}, delete: () => { deleted++; } };
    const client = { player: { nodes: { get: () => queue } } };
    // Not pinned: the idle timer leaves.
    _scheduleIdleLeaveForTests(client, 'g1', { ownsConnection: true, busy: false, queue: [] });
    t.mock.timers.tick(5 * 60_000 + 1);
    assert.equal(deleted, 1);
    // Pinned: no timer at all.
    return (async () => {
        const a = w.vc('a');
        await pinChannel({ client: w.client, channel: a, member: w.member('maple', a) });
        _scheduleIdleLeaveForTests(client, 'g1', { ownsConnection: true, busy: false, queue: [] });
        t.mock.timers.tick(10 * 60_000);
        assert.equal(deleted, 1, 'no idle leave while pinned');
        await unpin('g1');
    })();
});

test('follow_author: a message from someone in another voice channel is not read there (no move)', async () => {
    const w = world();
    const a = w.vc('a'), b = w.vc('b');
    await pinChannel({ client: w.client, channel: a, member: w.member('maple', a) });
    assert.equal(pinnedTarget(w.guild, b, b), null, 'author sits in b: skipped, the bot stays in a');
    assert.equal(pinnedTarget(w.guild, a, a), a, 'author in the pinned channel: read there');
    assert.equal(pinnedTarget(w.guild, b, null), a, 'author not in voice (server reader channel b): read into a');
    assert.equal(pinnedTarget(w.guild, b, null, b), null, 'posted in b\'s own chat: skipped');
    await unpin('g1');
    assert.equal(pinnedTarget(w.guild, b, b), b, 'unpinned: normal rules');
});

test('music from another voice channel is refused with where the bot is pinned; moves are refused too', async () => {
    const w = world();
    const a = w.vc('a'), b = w.vc('b');
    class FakeQueue {
        constructor(guild) { this.guild = guild; }
        async connect(channel) { return `connected:${channel.id ?? channel}`; }
    }
    let played = 0;
    const player = { play: async () => { played++; return 'ok'; }, events: new EventEmitter() };
    installPinGuards(player, FakeQueue);
    await pinChannel({ client: w.client, channel: a, member: w.member('maple', a) });

    await assert.rejects(player.play(b, 'song'), (err) => {
        assert.ok(err instanceof PinnedError);
        assert.match(err.message, /pinned in <#a>/);
        assert.match(err.message, /\/voice leave/);
        return true;
    });
    assert.equal(played, 0);
    assert.equal(await player.play(a, 'song'), 'ok', 'from the pinned channel it plays');
    const msg = pinnedRefusal('g1', 'b', 'music');
    assert.match(msg, /Join <#a> to use music there/);
    assert.equal(pinnedRefusal('g1', 'a'), null);

    const q = new FakeQueue(w.guild);
    await assert.rejects(q.connect(b), PinnedError, 'camp / reader / transcription cannot move it');
    assert.equal(await q.connect(a), 'connected:a');
    await unpin('g1');
    assert.equal(await q.connect(b), 'connected:b', 'unpinned: moves work again');

    // A queue deleted while pinned (error path, dropped connection) is rejoined after a short delay.
    return { player, FakeQueue };
});

// ── leaving ────────────────────────────────────────────────────────────────────────────────────

test('the last person leaving starts a 30 s grace; a rejoin cancels it; then it leaves', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world();
    const a = w.vc('a');
    const maple = w.member('maple', a);
    await pinChannel({ client: w.client, channel: a, member: maple });

    w.leaveChannel(maple, a);
    handlePinVoiceState(voiceState(w.guild, 'maple', 'a', w.client), voiceState(w.guild, 'maple', null, w.client));
    t.mock.timers.tick(EMPTY_GRACE_MS - 1000);
    await flush();
    assert.ok(isPinned('g1'), 'still pinned inside the grace');

    w.joinChannel(maple, a);   // quick rejoin
    handlePinVoiceState(voiceState(w.guild, 'maple', null, w.client), voiceState(w.guild, 'maple', 'a', w.client));
    t.mock.timers.tick(EMPTY_GRACE_MS * 2);
    await flush();
    assert.ok(isPinned('g1'), 'the rejoin cancelled the leave');
    assert.deepEqual(w.calls.left, []);

    w.leaveChannel(maple, a);
    handlePinVoiceState(voiceState(w.guild, 'maple', 'a', w.client), voiceState(w.guild, 'maple', null, w.client));
    t.mock.timers.tick(EMPTY_GRACE_MS + 1);
    await flush(); await flush();
    assert.equal(isPinned('g1'), false, 'unpinned once everyone was gone for 30 s');
    assert.equal(w.calls.left.length, 1);
    assert.match(w.calls.left[0], /everyone left/);
});

test('someone moving or disconnecting the bot, or deleting the channel, ends the pin', async () => {
    const w = world();
    const a = w.vc('a'); w.vc('b');
    await pinChannel({ client: w.client, channel: a, member: w.member('maple', a) });
    handlePinVoiceState(voiceState(w.guild, 'bot', 'a', w.client), voiceState(w.guild, 'bot', 'b', w.client));
    await flush();
    assert.equal(isPinned('g1'), false, 'moved');

    await pinChannel({ client: w.client, channel: a, member: w.member('maple', a) });
    handlePinVoiceState(voiceState(w.guild, 'bot', 'a', w.client), voiceState(w.guild, 'bot', null, w.client));
    await flush();
    assert.equal(isPinned('g1'), false, 'disconnected');

    await pinChannel({ client: w.client, channel: a, member: w.member('maple', a) });
    w.guild.channels.cache.delete('a');
    handlePinVoiceState(voiceState(w.guild, 'bot', 'a', w.client), voiceState(w.guild, 'bot', null, w.client));
    await flush();
    assert.equal(isPinned('g1'), false, 'channel deleted');
});

test('a dropped connection is rejoined while people are in the channel', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world();
    const a = w.vc('a');
    await pinChannel({ client: w.client, channel: a, member: w.member('maple', a) });
    assert.equal(w.calls.acquire.length, 1);
    // The voice connection dies (network, voice server move); the gateway still shows the bot in `a`.
    w.state.queue = null;
    w.conn.emit('stateChange', { status: 'ready' }, { status: 'destroyed' });
    t.mock.timers.tick(REJOIN_DELAY_MS + 1);
    await flush(); await flush();
    assert.deepEqual(w.calls.acquire, ['a', 'a'], 'rejoined the pinned channel');
    assert.ok(isPinned('g1'));
    await unpin('g1');
});

test('restart: a saved pin is restored when people are still there and dropped when not', async () => {
    const w = world();
    const a = w.vc('a'), b = w.vc('b');
    w.member('maple', a);
    w.state.rows = [
        { guild_id: 'g1', channel_id: 'a', pinned_by: 'maple', pinned_at: new Date('2026-11-21T10:00:00Z') },
    ];
    const res = await restorePins(w.client);
    assert.deepEqual(res, { restored: 1, dropped: 0 });
    assert.equal(getPin('g1').channelId, 'a');
    assert.equal(getPin('g1').pinnedBy, 'maple');
    assert.deepEqual(w.calls.acquire, ['a']);
    await unpin('g1');

    w.state.rows = [{ guild_id: 'g1', channel_id: 'b', pinned_by: 'maple', pinned_at: new Date() }];
    w.calls.sql.length = 0;
    assert.deepEqual(await restorePins(w.client), { restored: 0, dropped: 1 }, 'b is empty');
    assert.ok(w.calls.sql.some(([verb]) => verb === 'DELETE'));
    assert.equal(isPinned('g1'), false);
    releaseVoice('g1', PIN_HOLD);
});

// ── both ways in: typed text through the bridge, and the /joinvc slash shortcut ───────────────────

function chatMessage(w, member, content) {
    const replies = [];
    const message = {
        id: 'm1', content, member, author: member.user, guild: w.guild, guildId: 'g1', client: w.client,
        channel: { id: 'text', sendTyping: async () => {}, send: async (p) => { replies.push(p.content ?? p); return p; }, permissionsFor: () => member.permissions },
        channelId: 'text',
        mentions: { channels: new Map(), users: new Map(), roles: new Map() },
        attachments: new Map(),
        reply: async (p) => { replies.push(p.content ?? p); return { edit: async (x) => { replies.push(x.content ?? x); return x; } }; },
    };
    return { message, replies };
}

/** What core/universal-commands.js runUniversalCommand does with a hit: parse, adapt, execute. */
async function runTyped(w, member, text) {
    const tokens = text.replace(/^\//, '').split(/\s+/);
    const hit = resolve(tokens);
    assert.ok(hit?.entry, `${text} resolves to a command path (got ${hit?.needsSub ? `needsSub ${hit.needsSub}` : 'nothing'})`);
    const { message, replies } = chatMessage(w, member, text);
    const args = parseOptions(hit.entry.options, hit.rest, message);
    const ctx = new MessageContextAdapter(message, hit.entry.command.data.name, args, { subcommand: hit.entry.sub, subcommandGroup: hit.entry.group });
    await hit.entry.command.execute(ctx);
    return { hit, replies };
}

buildIndex({ commands: new Map([['voice', voiceCommand]]) });

test('typed `/voice join` reaches the pin handler and pins the caller\'s channel', async () => {
    const w = world();
    const a = w.vc('a');
    const { hit, replies } = await runTyped(w, w.member('maple', a), '/voice join');
    assert.equal(hit.path, 'voice join');
    assert.equal(getPin('g1')?.channelId, 'a');
    assert.match(replies.at(-1), /📌 Pinned to <#a>/);
    assert.match(replies.at(-1), /\/voice leave/);
    await unpin('g1');
});

test('typed `/voice join #channel` pins the named channel; `/joinvc` is the same command', async () => {
    const w = world();
    const a = w.vc('a'), b = w.vc('2002');
    const staff = w.member('mod', a, [PermissionFlagsBits.ManageGuild]);
    const r1 = await runTyped(w, staff, '/voice join <#2002>');
    assert.equal(getPin('g1')?.channelId, '2002');
    assert.match(r1.replies.at(-1), /Pinned to <#2002>/);
    await unpin('g1');

    assert.equal(TEXT_ALIASES.joinvc, 'voice join');
    const r2 = await runTyped(w, w.member('maple', a), '/joinvc');
    assert.equal(r2.hit.path, 'voice join');
    assert.equal(getPin('g1')?.channelId, 'a');

    // Someone else in the room cannot unpin it; the pinner can (refusal reply checked here, no voice work).
    const r3 = await runTyped(w, w.member('rando', a), '/voice leave');
    assert.equal(r3.hit.path, 'voice leave');
    assert.match(r3.replies.at(-1), /Only they or staff/);
    assert.ok(isPinned('g1'));
    await unpin('g1');
    void b;
});

test('typed `/voice join #channel` by someone not in it and not staff is refused', async () => {
    const w = world();
    const a = w.vc('a'); w.vc('2002');
    const { replies } = await runTyped(w, w.member('rando', a), '/voice join <#2002>');
    assert.match(replies.at(-1), /Join <#2002> first/);
    assert.equal(isPinned('g1'), false);
});

test('slash: /joinvc is registered only in Maple\'s server and arrives as /voice join', async () => {
    assert.deepEqual(REAL_SHORTCUT_GUILDS, privateValue('joinvcServers', []), 'the servers come from config/private, none without it');
    assert.deepEqual(SHORTCUTS.joinvc, { parent: 'voice', sub: 'join', guilds: [SHORTCUT_GUILD] });
    assert.ok(namesFor(SHORTCUT_GUILD, new Map()).includes('joinvc'));
    assert.ok(!namesFor('1', new Map()).includes('joinvc'), 'not in any other server');

    // /voice is text only, so the shortcut is cut from the module itself.
    const [json] = buildShortcutJson([], ['joinvc'], { modules: new Map([['voice', voiceCommand]]) });
    assert.equal(json.name, 'joinvc');
    assert.equal(json.type, 1);
    assert.deepEqual(json.options.map(o => [o.type, o.name, !!o.required]), [[7, 'channel', false]]);
    assert.ok(json.description.length <= 100);
    assert.deepEqual(buildShortcutJson([], ['joinvc']), [], 'no modules: skipped (never a broken command)');

    const w = world();
    const a = w.vc('a');
    const member = w.member('maple', a);
    const replies = [];
    const interaction = {
        commandName: 'joinvc', commandGuildId: SHORTCUT_GUILD, guild: w.guild, guildId: 'g1', member, user: member.user,
        client: w.client, memberPermissions: member.permissions, replied: false, deferred: false,
        options: { getSubcommand: () => null, getSubcommandGroup: () => null, getChannel: () => null },
        reply: async (p) => { replies.push(p.content); },
        deferReply: async () => { interaction.deferred = true; },
        editReply: async (p) => { replies.push(p.content ?? p); },
    };
    assert.equal(applyShortcut(interaction), 'voice');
    assert.equal(interaction.options.getSubcommand(), 'join');
    assert.equal(interaction.options.getSubcommandGroup(false), null);
    await voiceCommand.execute(interaction);
    assert.equal(getPin('g1')?.channelId, 'a');
    assert.match(replies.at(-1), /📌 Pinned to <#a>/);
    await unpin('g1');
});

test('bridge: a word that is not a subcommand is named, with the valid ones listed', () => {
    const unknown = resolve(['voice', 'jion']);
    assert.equal(unknown.needsSub, 'voice');
    assert.equal(unknown.unknown, 'jion');
    const msg = needsSubReply(unknown, '/');
    assert.match(msg, /^`jion` isn't a `\/voice` subcommand\. Try: /);
    for (const w of ['join', 'leave', 'disconnect', 'reader', 'transcribe', 'privacy']) assert.ok(msg.includes(`\`${w}\``), `${w} listed`);
    assert.equal((msg.match(/`reader`/g) || []).length, 1, 'a group is listed once');

    const bare = needsSubReply(resolve(['voice']), '!');
    assert.match(bare, /^`!voice` needs a subcommand\. Try: /);
    assert.match(bare, /\(e\.g\. `!voice /);

    const group = resolve(['voice', 'reader', 'nope']);
    assert.equal(group.needsSub, 'voice reader');
    assert.match(needsSubReply(group, '/'), /^`nope` isn't a `\/voice reader` subcommand\. Try: `enable`, `disable`/);
    assert.equal(resolve(['voice', 'join']).path, 'voice join', '`/voice join` is a real path now');
});
