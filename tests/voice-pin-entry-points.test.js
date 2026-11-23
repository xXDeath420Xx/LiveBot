/*
 * /voice join follow-ups (2026-11-22):
 *  - typed `/voice join <name with spaces>` finds the channel by name among voice and stage channels: the exact
 *    name, then any case, then a unique prefix (core/voice-pin.js matchVoiceChannel; parseOptions keeps every word
 *    for a voice-only channel option), as well as by #mention or ID; ambiguous or unknown names get a reply;
 *  - while the bot is pinned, the music panel buttons and its "add a song" menu, the panel's song and AI DJ forms,
 *    and the song request channel answer with where the bot is pinned (pinnedRefusalForMember) instead of acting.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { PermissionFlagsBits, Collection } from 'discord.js';
import {
    _setPinDeps, _resetPins, getPin, pinChannel, unpin, pinnedRefusalForMember, isPinnedError, matchVoiceChannel,
    PinnedError,
} from '../core/voice-pin.js';
import { setLeavePolicyDeps } from '../core/music-leave-policy.js';
import { buildIndex, resolve, parseOptions } from '../core/universal-commands.js';
import { MessageContextAdapter } from '../core/message-context-adapter.js';
import MusicPanel from '../core/music-panel.js';
import voiceCommand from '../commands/voice/voice.js';

setLeavePolicyDeps({ is247: async () => false, transcribing: () => false, reading: () => false });

const perms = (list = []) => ({ has: (f) => list.includes(f) });

function world() {
    const channels = new Collection();
    const guild = {
        id: 'g1', ownerId: 'owner',
        channels: { cache: channels },
        members: { me: { id: 'bot', voice: { channelId: null } }, cache: new Map() },
        roles: { cache: new Map() },
    };
    const channel = (id, name, voice = true) => {
        const c = {
            id, name, guild, type: voice ? 2 : 0, members: new Map(), isVoiceBased: () => voice, isTextBased: () => true,
            permissionsFor: () => perms([PermissionFlagsBits.Connect, PermissionFlagsBits.ViewChannel]),
        };
        c.toString = () => `<#${id}>`;
        channels.set(id, c);
        return c;
    };
    const client = { user: { id: 'bot' }, guilds: { cache: new Map([['g1', guild]]) } };
    const member = (id, ch = null, permList = []) => {
        const m = { id, user: { id, bot: false, tag: id }, voice: { channelId: ch?.id ?? null, channel: ch }, permissions: perms(permList) };
        guild.members.cache.set(id, m);
        if (ch) ch.members.set(id, m);
        return m;
    };
    const conn = new EventEmitter();
    const state = { queue: null };
    _resetPins();
    _setPinDeps({
        acquire: async (_client, ch) => { guild.members.me.voice.channelId = ch.id; state.queue = { guild, connection: conn }; return { connection: conn, created: true }; },
        getQueue: () => state.queue,
        leaveIfIdle: async () => true,
        db: { execute: async () => [[]] },
        transcriptionChannel: async () => null,
        readerDisown: async () => {},
        readerSkip: async () => {},
    });
    return { guild, client, channel, member };
}

buildIndex({ commands: new Map([['voice', voiceCommand]]) });

/** What core/universal-commands.js runUniversalCommand does with a hit: parse, adapt, execute. */
async function runTyped(w, member, text) {
    const tokens = text.replace(/^\//, '').split(/\s+/);
    const hit = resolve(tokens);
    assert.ok(hit?.entry, `${text} resolves to a command`);
    const replies = [];
    const message = {
        id: 'm1', content: text, member, author: member.user, guild: w.guild, guildId: 'g1', client: w.client,
        channel: { id: 'text', sendTyping: async () => {}, send: async (p) => { replies.push(p.content ?? p); return p; }, permissionsFor: () => member.permissions },
        channelId: 'text',
        mentions: { channels: new Map(), users: new Map(), roles: new Map() },
        attachments: new Map(),
        reply: async (p) => { replies.push(p.content ?? p); return { edit: async (x) => { replies.push(x.content ?? x); return x; } }; },
    };
    const args = parseOptions(hit.entry.options, hit.rest, message);
    const ctx = new MessageContextAdapter(message, hit.entry.command.data.name, args, { subcommand: hit.entry.sub, subcommandGroup: hit.entry.group });
    await hit.entry.command.execute(ctx);
    return { args, replies };
}

// ── names ──────────────────────────────────────────────────────────────────────────────────────

test('matchVoiceChannel: exact, then any case, then a unique prefix; voice and stage channels only', () => {
    const w = world();
    const lounge = w.channel('1', 'Chill Lounge');
    const loungeLower = w.channel('2', 'chill lounge');
    const gaming = w.channel('3', 'Gaming 1');
    w.channel('4', 'Gaming 2');
    const stage = w.channel('5', 'Town Hall');
    w.channel('6', 'music requests', false);
    const all = w.guild.channels.cache;

    assert.equal(matchVoiceChannel(all, 'Chill Lounge').channel, lounge, 'exact name wins over another case');
    assert.equal(matchVoiceChannel(all, 'chill lounge').channel, loungeLower);
    assert.equal(matchVoiceChannel(all, 'CHILL LOUNGE').channel, null, 'two channels differ only by case: ambiguous');
    assert.equal(matchVoiceChannel(all, 'CHILL LOUNGE').matches.length, 2);
    assert.equal(matchVoiceChannel(all, 'town').channel, stage, 'unique prefix, any case');
    assert.equal(matchVoiceChannel(all, '#Town  Hall').channel, stage, 'leading # and doubled spaces ignored');
    assert.equal(matchVoiceChannel(all, '"Gaming 1"').channel, gaming, 'quotes ignored');
    const amb = matchVoiceChannel(all, 'gaming');
    assert.equal(amb.channel, null);
    assert.deepEqual(amb.matches.map((c) => c.id), ['3', '4']);
    assert.deepEqual(matchVoiceChannel(all, 'music requests'), { channel: null, matches: [] }, 'text channels are never matched');
    assert.deepEqual(matchVoiceChannel(all, ''), { channel: null, matches: [] });
});

test('parseOptions keeps every word of a voice channel name, positional or channel:', () => {
    const hit = resolve(['voice', 'join']);
    assert.deepEqual(parseOptions(hit.entry.options, ['Chill', 'Lounge']), { channel: 'Chill Lounge' });
    assert.deepEqual(parseOptions(hit.entry.options, ['channel:Chill', 'Lounge']), { channel: 'Chill Lounge' });
    assert.deepEqual(parseOptions(hit.entry.options, ['<#123456789012345678>']), { channel: '<#123456789012345678>' });
});

test('typed `/voice join Chill Lounge` pins the channel by name; case, prefix and ID work too', async () => {
    const w = world();
    const here = w.channel('100000000000000001', 'General');
    const lounge = w.channel('100000000000000002', 'Chill Lounge');
    const staff = w.member('mod', here, [PermissionFlagsBits.ManageGuild]);

    const r1 = await runTyped(w, staff, '/voice join Chill Lounge');
    assert.equal(r1.args.channel, 'Chill Lounge');
    assert.equal(getPin('g1')?.channelId, lounge.id);
    assert.match(r1.replies.at(-1), new RegExp(`Pinned to <#${lounge.id}>`));
    await unpin('g1');

    await runTyped(w, staff, '/voice join chill lounge');
    assert.equal(getPin('g1')?.channelId, lounge.id, 'any case');
    await unpin('g1');

    await runTyped(w, staff, '/voice join chi');
    assert.equal(getPin('g1')?.channelId, lounge.id, 'unique prefix');
    await unpin('g1');

    await runTyped(w, staff, `/voice join ${lounge.id}`);
    assert.equal(getPin('g1')?.channelId, lounge.id, 'by ID');
    await unpin('g1');

    await runTyped(w, staff, '/voice join');
    assert.equal(getPin('g1')?.channelId, here.id, 'no channel given: the one the caller is in');
    await unpin('g1');
});

test('typed `/voice join` with an unknown, ambiguous or non-voice channel says so and pins nothing', async () => {
    const w = world();
    const here = w.channel('100000000000000001', 'General');
    w.channel('100000000000000003', 'Gaming 1');
    w.channel('100000000000000004', 'Gaming 2');
    const text = w.channel('100000000000000005', 'chat', false);
    const staff = w.member('mod', here, [PermissionFlagsBits.ManageGuild]);

    const none = await runTyped(w, staff, '/voice join Nowhere Room');
    assert.match(none.replies.at(-1), /can't find a voice channel called `Nowhere Room`/);
    const amb = await runTyped(w, staff, '/voice join gaming');
    assert.match(amb.replies.at(-1), /More than one voice channel matches `gaming`: <#100000000000000003>, <#100000000000000004>/);
    const notVoice = await runTyped(w, staff, `/voice join ${text.id}`);
    assert.match(notVoice.replies.at(-1), /isn't a voice channel/);
    assert.equal(getPin('g1'), null);
});

// ── pinned: every music entry point answers with where the bot is pinned ───────────────────────────────

test('pinnedRefusalForMember: someone in another voice channel or in none is told where; the pinned room is not', async () => {
    const w = world();
    const a = w.channel('a', 'A'), b = w.channel('b', 'B');
    assert.equal(pinnedRefusalForMember('g1', w.member('x', b)), null, 'not pinned: nothing to say');
    await pinChannel({ client: w.client, channel: a, member: w.member('crispy', a) });
    assert.match(pinnedRefusalForMember('g1', w.member('y', b), 'music'), /📌 I'm pinned in <#a> \(by <@crispy>\).*Join <#a> to use music there/);
    assert.match(pinnedRefusalForMember('g1', w.member('z', null), 'music'), /pinned in <#a>/);
    assert.equal(pinnedRefusalForMember('g1', w.member('w', a), 'music'), null);
    assert.ok(isPinnedError(new PinnedError(getPin('g1'), 'music')));
    assert.equal(isPinnedError(new Error('x')), false);
    await unpin('g1');
});

function button(member, customId) {
    const calls = { replies: [], deferred: 0 };
    const interaction = {
        guildId: 'g1', customId, member, replied: false, deferred: false,
        isButton: () => customId !== 'music-add-song', isStringSelectMenu: () => customId === 'music-add-song',
        values: ['add_song_modal'],
        reply: async (p) => { calls.replies.push(p); interaction.replied = true; },
        deferUpdate: async () => { calls.deferred++; interaction.deferred = true; },
        followUp: async (p) => { calls.replies.push(p); },
        showModal: async () => { calls.modal = true; },
    };
    return { interaction, calls };
}

test('music panel: while pinned, buttons and the add-song menu from outside the pinned room get the pinned reply', async () => {
    const w = world();
    const a = w.channel('a', 'A'), b = w.channel('b', 'B');
    let paused = null;
    const queue = { currentTrack: { title: 't' }, node: { isPaused: () => false, setPaused: (v) => { paused = v; } } };
    const client = { player: { nodes: { get: () => queue } } };
    const panel = new MusicPanel(client, 'g1');
    panel.updatePanel = async () => {};
    await pinChannel({ client: w.client, channel: a, member: w.member('crispy', a) });

    const outside = button(w.member('rando', b), 'music-play-pause');
    await panel.handleInteraction(outside.interaction);
    assert.equal(outside.calls.deferred, 0);
    assert.equal(outside.calls.replies.length, 1);
    assert.equal(outside.calls.replies[0].ephemeral, true);
    assert.match(outside.calls.replies[0].content, /pinned in <#a>.*Join <#a> to use the music controls there/);
    assert.equal(paused, null, 'nothing was paused');

    const nowhere = button(w.member('lurker', null), 'music-skip');
    await panel.handleInteraction(nowhere.interaction);
    assert.match(nowhere.calls.replies[0].content, /pinned in <#a>/, 'not in voice at all: told where the bot is');

    const menu = button(w.member('rando2', b), 'music-add-song');
    await panel.handleInteraction(menu.interaction);
    assert.equal(menu.calls.modal, undefined, 'no song form');
    assert.match(menu.calls.replies[0].content, /pinned in <#a>/);

    const inside = button(w.member('friend', a), 'music-play-pause');
    await panel.handleInteraction(inside.interaction);
    assert.equal(inside.calls.deferred, 1);
    assert.equal(paused, true, 'someone in the pinned room still controls the music');
    await unpin('g1');

    const unpinned = button(w.member('rando3', b), 'music-play-pause');
    await panel.handleInteraction(unpinned.interaction);
    assert.equal(unpinned.calls.deferred, 1, 'unpinned: the panel works as before');
});

test('the song request channel and the panel forms check the pin before searching (source order)', () => {
    const mc = fs.readFileSync(new URL('../events/messageCreate.js', import.meta.url), 'utf8');
    const req = mc.slice(mc.indexOf('// Handle song request channel'));
    assert.ok(req.indexOf("pinnedRefusalForMember(message.guild.id, message.member, 'music')") > 0, 'request channel asks the pin');
    assert.ok(req.indexOf('pinnedRefusalForMember(') < req.indexOf('player.search('), 'before searching');
    assert.ok(req.indexOf('pinnedRefusalForMember(') < req.indexOf('queue.connect('), 'before connecting');
    assert.match(req, /isPinnedError\(playerError\)\s*\?\s*`\$\{message\.author\} \$\{playerError\.message\}`/, 'a PinnedError is the whole reply');

    const ic = fs.readFileSync(new URL('../events/interactionCreate.js', import.meta.url), 'utf8');
    const add = ic.slice(ic.indexOf("if (interaction.customId === 'add-song-modal') {"));
    assert.ok(add.indexOf('pinnedRefusalForMember(interaction.guildId, interaction.member') < add.indexOf('player.play('), 'song form: before play');
    const dj = ic.slice(ic.indexOf("} else if (interaction.customId === 'ai-dj-modal') {"));
    assert.ok(dj.indexOf('pinnedRefusalForDj(interaction.guildId, interaction.member') > 0, 'AI DJ form asks the pin');
    assert.ok(dj.indexOf('pinnedRefusalForDj(') < dj.indexOf('player.search('), 'AI DJ form: before searching');
});
