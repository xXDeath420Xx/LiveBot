import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelFlagsBitField, Collection } from 'discord.js';
import {
    CHANNEL_OBFUSCATED, HIDDEN_LABEL, PLACEHOLDER_NAME, channelName, channelTag, hiddenChannels, isHiddenChannel,
    isPlaceholderCopy, pickable, visibilityChanged, visibleChannels,
} from '../core/hidden-channels.js';

/*
 * MKT-1: since 16 November 2026 a channel the bot cannot see arrives as "___hidden___" with the flag 1 << 17 and one
 * View Channel deny. Everything that copies, changes, lists or names channels goes through core/hidden-channels.js.
 */

const G = '100000000000000001';
const channel = (id, name, extra = {}) => ({ id, name, type: 0, flags: new ChannelFlagsBitField(0), ...extra });
const hidden = (id, extra = {}) => channel(id, PLACEHOLDER_NAME, { flags: new ChannelFlagsBitField(CHANNEL_OBFUSCATED), ...extra });
const guildOf = (...list) => ({ id: G, channels: { cache: new Collection(list.map(c => [c.id, c])) } });

test('a hidden channel is told by its flag, as Discord asks, never by its name', () => {
    assert.equal(isHiddenChannel(hidden('1')), true);
    assert.equal(isHiddenChannel(channel('1', PLACEHOLDER_NAME)), false, 'a channel may really be called that');
    assert.equal(isHiddenChannel({ flags: CHANNEL_OBFUSCATED | 16 }), true, 'a gateway payload, with other flags set');
    assert.equal(isHiddenChannel({ name: 'general' }), false);
    assert.equal(isHiddenChannel(null), false);
});

test('visibleChannels leaves hidden ones out and stays the same kind of collection', () => {
    const g = guildOf(channel('1', 'general'), hidden('2'), channel('3', 'chat'));
    const seen = visibleChannels(g);
    assert.ok(seen instanceof Collection);
    assert.deepEqual([...seen.keys()], ['1', '3']);
    assert.deepEqual([...hiddenChannels(g).keys()], ['2']);
    const plain = { channels: { cache: new Map([['1', channel('1', 'a')], ['2', hidden('2')]]) } };
    assert.deepEqual([...visibleChannels(plain).keys()], ['1']);
});

test('names for people never show the placeholder', () => {
    assert.equal(channelTag(channel('1', 'general')), '#general');
    assert.equal(channelName(channel('1', 'general')), 'general');
    assert.equal(channelTag(hidden('1')), 'a private channel');
    assert.equal(channelName(hidden('1', { type: 4 })), 'a private category');
    assert.equal(channelTag(undefined, 'deleted channel'), 'deleted channel');
});

test('an update in which a channel appears or disappears has nothing to compare', () => {
    const c = channel('1', 'staff');
    assert.equal(visibilityChanged(hidden('1'), c), true);
    assert.equal(visibilityChanged(c, hidden('1')), true);
    assert.equal(visibilityChanged(c, channel('1', 'team')), false);
});

test('a list offers what the bot can see, and keeps a hidden channel only when a setting already uses it', () => {
    class Channel { constructor(o) { Object.assign(this, o); } isTextBased() { return this.type === 0; } }
    const used = new Channel(hidden('3'));
    const list = pickable([channel('1', 'b'), hidden('2'), used, channel('4', 'a')], new Set(['3']));
    assert.deepEqual(list.map(c => [c.id, c.name]), [['1', 'b'], ['4', 'a'], ['3', HIDDEN_LABEL]]);
    assert.equal(list[2].isTextBased(), true, 'it still behaves like the channel');
    assert.equal(used.name, PLACEHOLDER_NAME, 'the cached channel itself is not touched');
    assert.deepEqual(pickable(new Collection([['1', channel('1', 'b')], ['2', hidden('2')]])).map(c => c.id), ['1']);
});

test('a stored placeholder is told by its name and its one deny', () => {
    const deny = [{ id: G, type: 0, allow: '0', deny: '1024' }];
    assert.equal(isPlaceholderCopy({ id: '1', name: PLACEHOLDER_NAME, permissionOverwrites: deny }), true);
    assert.equal(isPlaceholderCopy({ id: '1', name: 'staff', permissionOverwrites: deny }), false);
    assert.equal(isPlaceholderCopy({ id: '1', name: PLACEHOLDER_NAME, permissionOverwrites: [] }), false);
    assert.equal(isPlaceholderCopy({ id: '1', name: PLACEHOLDER_NAME, permissionOverwrites: [...deny, { id: '2', type: 0, allow: '1024', deny: '0' }] }), false);
    assert.equal(isPlaceholderCopy(null), false);
});
