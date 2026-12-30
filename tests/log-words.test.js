import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection, PermissionFlagsBits as P } from 'discord.js';
import { world, G, ROOM, ANA, BEN, RED, BLUE } from './fixtures/log-world.js';
import { PERMISSION_WORDS, channelChanges, roleChanges, serverChanges, threadChanges, ruleChanges, listOf } from '../core/log-words.js';

/*
 * A log says what changed in words: whose permission and which, what the content filter was and is. It used to say
 * "role override", "permissions changed" and "content filter changed".
 */

const w = world();
const rule = (id, allow = 0n, deny = 0n, type = 0) => [id, { id, type, allow: { bitfield: allow }, deny: { bitfield: deny } }];
const rules = (...list) => new Collection(list);
const said = (before, after) => ruleChanges(w.guild, rules(...before), rules(...after)).lines;

test('every permission Discord has is said in words', () => {
    const missing = Object.keys(P).filter((name) => !PERMISSION_WORDS[name] && name !== 'ManageEmojisAndStickers');
    assert.deepEqual(missing, [], 'add words for these to core/log-words.js');
    assert.equal(P.ManageEmojisAndStickers, P.ManageGuildExpressions, 'the one left out is the same permission under its older name');
    for (const words of Object.values(PERMISSION_WORDS)) assert.match(words, /^[a-z].*[a-z)]$/, words);
});

test('permissions in a channel: who may do what now', () => {
    assert.deepEqual(said([], [rule(RED, P.SendMessages)]), ['**Permissions:** @Red may send messages now']);
    assert.deepEqual(said([rule(RED, P.SendMessages)], [rule(RED, 0n, P.SendMessages)]), ['**Permissions:** @Red may no longer send messages']);
    assert.deepEqual(said([rule(RED, 0n, P.ViewChannel)], []), ['**Permissions:** back to what their roles allow for @Red: see the channel']);
    assert.deepEqual(said([rule(G, 0n, 0n)], [rule(G, P.ViewChannel | P.SendMessages, P.AddReactions)]), [
        '**Permissions:** @everyone may see the channel and send messages now', '**Permissions:** @everyone may no longer add reactions']);
    assert.deepEqual(said([], [rule(BEN, P.Connect, 0n, 1)]), ['**Permissions:** ben may join the channel now']);
    assert.deepEqual(said([], [rule('500000000000000099', P.Connect)]), ['**Permissions:** a deleted role may join the channel now']);
    assert.deepEqual(said([], [rule(RED)]), ['**Permissions:** an empty rule for @Red was added']);
    assert.deepEqual(said([rule(RED, P.Speak)], [rule(RED, P.Speak)]), [], 'nothing changed');
    assert.deepEqual(said([], [rule(RED, 1n << 62n)]), ['**Permissions:** @Red may something new in Discord now'], 'a permission nobody has words for yet does not break the log');
});

test('many roles at once are not a wall of text', () => {
    const many = Array.from({ length: 11 }, (_, i) => rule(`5000000000000001${String(i).padStart(2, '0')}`, P.Speak));
    const { lines, ids } = ruleChanges(w.guild, rules(), rules(...many));
    assert.equal(lines.length, 9);
    assert.equal(lines.at(-1), '**Permissions:** and for 3 more roles or members');
    assert.equal(ids.length, 11, 'who did it is asked for all of them');
});

test('a channel: every setting, and the names Discord has for them', () => {
    const before = { ...w.channel(ROOM, 'room'), topic: null, bitrate: 64000, userLimit: 0, defaultAutoArchiveDuration: null };
    const after = { ...before, name: 'cinema', topic: 'Films', nsfw: true, rateLimitPerUser: 10, bitrate: 96000, userLimit: 5, defaultAutoArchiveDuration: 1440 };
    const { lines, keys } = channelChanges(before, after);
    assert.deepEqual(lines, ['**Name:** room → cinema', '**Topic:** (none) → Films', '**NSFW:** No → Yes', '**Slowmode:** off → 10s', '**Bitrate:** 64kbps → 96kbps', '**User Limit:** Unlimited → 5', '**Auto-Archive:** default → 1440min']);
    assert.deepEqual(keys, ['name', 'topic', 'nsfw', 'rate_limit_per_user', 'bitrate', 'user_limit', 'default_auto_archive_duration']);
    assert.deepEqual(channelChanges(before, { ...before, topic: '', parentId: '1', position: 4 }).lines, [], 'moving a channel is no line here');
});

test('a role: which permissions it gained and lost', () => {
    const role = (extra) => ({ name: 'Helper', hexColor: '#000000', permissions: { bitfield: P.BanMembers }, ...extra });
    assert.deepEqual(roleChanges(role(), role({ permissions: { bitfield: P.ManageMessages | P.ModerateMembers } })).lines, [
        '**Permissions:** may manage messages and time out members now', '**Permissions:** may no longer ban members']);
    assert.deepEqual(roleChanges(role(), role({ name: 'Mod', hexColor: '#ff0000' })).lines, ['**Name:** Helper → Mod', '**Color:** #000000 → #ff0000']);
    assert.deepEqual(roleChanges(role(), role({ position: 9 })).lines, []);
});

test('the server: from what to what', () => {
    const server = (extra) => ({ name: 'Test', iconURL: () => null, verificationLevel: 0, explicitContentFilter: 1, ...extra });
    assert.deepEqual(serverChanges(server(), server({ explicitContentFilter: 2, verificationLevel: 3, iconURL: () => 'https://cdn.example/i.png' })).lines, [
        '**Icon:** added', '**Verification level:** none → high', '**Content filter:** members without a role → all members']);
    assert.deepEqual(serverChanges(server({ iconURL: () => 'a' }), server()).lines, ['**Icon:** removed']);
    assert.deepEqual(serverChanges(server(), server()).lines, []);
});

test('threads, and lists that read like a sentence', () => {
    const thread = { name: 'plans', archived: false, locked: false };
    assert.deepEqual(threadChanges(thread, { name: 'plans', archived: true, locked: true }).lines, ['**Archived:** No → Yes', '**Locked:** No → Yes']);
    assert.deepEqual([[], ['a'], ['a', 'b'], ['a', 'b', 'c']].map(listOf), ['', 'a', 'a and b', 'a, b and c']);
    assert.ok(ANA && BLUE);
});
