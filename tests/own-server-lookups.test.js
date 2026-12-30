import './fixtures/test-log-dir.js';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Client } from 'discord.js';
import { guildChannel, channelIn, fetchChannelIn, isChannelGone } from '../utils/guild-channel.js';

/*
 * A channel, thread or forum post is only looked up in its own server (utils/guild-channel.js). Here: the lookup itself, with
 * discord.js as it is. What the bot did with an id of another server before is tested in own-server-dashboard, own-server-commands
 * and own-server-posters.
 */
const HERE = '200000000000000001', THERE = '200000000000000002';
const OURS = '400000000000000001', THEIRS = '400000000000000002', GONE = '400000000000000003', POST = '400000000000000004', THEIR_THREAD = '400000000000000005';

/** A real client in two servers. What it has not heard of it asks `rest` for, like an archived thread. */
function bot() {
    const client = new Client({ intents: [] });
    const guild = client.guilds._add({ id: HERE, name: 'Here', channels: [{ id: OURS, type: 0, name: 'general' }] });
    client.guilds._add({ id: THERE, name: 'There', channels: [{ id: THEIRS, type: 0, name: 'secret' }] });
    const asked = [];
    const known = {
        [THEIRS]: { id: THEIRS, type: 0, name: 'secret', guild_id: THERE },
        [POST]: { id: POST, type: 11, name: 'an old post', guild_id: HERE, parent_id: OURS, thread_metadata: { archived: true } },
        [THEIR_THREAD]: { id: THEIR_THREAD, type: 11, name: 'their old thread', guild_id: THERE, parent_id: THEIRS, thread_metadata: { archived: true } },
    };
    client.rest.get = async (route) => {
        const id = route.split('/').at(-1);
        asked.push(id);
        if (!known[id]) throw Object.assign(new Error('Unknown Channel'), { code: 10003 });
        return known[id];
    };
    return { client, guild, asked };
}

test('a server finds its own channels, threads and forum posts, and none of another server', async () => {
    const { client, guild, asked } = bot();
    assert.equal((await client.channels.fetch(THEIR_THREAD)).name, 'their old thread', 'the bot itself finds it, which is what made this possible');
    asked.length = 0;
    for (const find of [(id) => guildChannel(guild, id), (id) => channelIn(client, HERE, id), (id) => fetchChannelIn(client, HERE, id).catch(() => null)]) {
        assert.equal((await find(OURS)).name, 'general');
        assert.equal((await find(POST)).name, 'an old post', 'an archived thread of this server');
        for (const id of [THEIRS, THEIR_THREAD, GONE]) assert.equal(await find(id), null, id);
    }
    asked.length = 0;
    for (const bad of [null, undefined, '', 'general', `${THEIRS}/messages`, '../users/@me', 12]) {
        assert.equal(await guildChannel(guild, bad), null);
        await assert.rejects(fetchChannelIn(client, HERE, bad), { code: 10003 });
    }
    assert.deepEqual(asked, [], 'only an id is ever asked for');
    assert.equal(await guildChannel(null, OURS), null);
    assert.equal(await channelIn(client, GONE, OURS), null);
    assert.equal(await channelIn(null, HERE, OURS), null);
});

test('why a lookup did not work: a channel of another server answers like a deleted one', async () => {
    const { client, guild } = bot();
    for (const id of [THEIRS, THEIR_THREAD, GONE]) await assert.rejects(fetchChannelIn(client, HERE, id), (err) => err.code === 10003 && isChannelGone(err), id);
    await assert.rejects(guild.channels.fetch(THEIRS), (err) => isChannelGone(err));
    client.rest.get = async () => { throw Object.assign(new Error('Service Unavailable'), { status: 503, code: 0 }); };
    await assert.rejects(fetchChannelIn(client, HERE, GONE), (err) => err.status === 503 && !isChannelGone(err), 'Discord not answering is not a deleted channel');

    // A server the bot does not have: still connecting, or it left.
    assert.equal(await fetchChannelIn(client, GONE, OURS), null);
    client.isReady = () => true;
    await assert.rejects(fetchChannelIn(client, GONE, OURS), { code: 50001 });
});

// Lookups across all servers of a bot that stay, each with the reason. How many a file has is part of it: one more is a new one.
const KNOWN = {
    'core/catbot/spawn-manager.js': [1, 'compares the server right after, and removes a row that is wrong'],
    'core/feed-target.js': [2, 'the feeds\' own lookup: compares the server and says so in words'],
    'core/stream-manager.js': [1, 'only asks the memory whether a saved channel is another server\'s, to leave it out'],
    'core/twitch-schedule-manager.js': [1, 'compares the server right after, and tells the server\'s log to choose another channel'],
    'dashboard/middleware/same-server.js': [1, 'finds out whose channel a request names, to refuse it'],
    'events/globalBanReportWatcher.js': [1, 'the audit bot reads the channel of our own reports'],
    'jobs/cross-network-scheduler.js': [1, 'compares the server right after'],
    'utils/announcer.js': [1, 'only asks the memory whether a saved channel is another server\'s, for a line in the log'],
};

test('nothing new looks a channel up across all servers', () => {
    const root = path.join(import.meta.dirname, '..');
    const found = {};
    for (const dir of ['commands', 'core', 'dashboard', 'events', 'handlers', 'interactions', 'jobs', 'services', 'utils']) {
        for (const entry of fs.readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true })) {
            const file = path.relative(root, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/');
            if (!entry.isFile() || !file.endsWith('.js') || /node_modules|\/public\//.test(file)) continue;
            const code = fs.readFileSync(path.join(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
            // What stands before ".channels.": a server is called ...guild, g or existing, or comes out of guilds.cache.get().
            for (const [, who] of code.matchAll(/([\w$]+(?:\([^()]*\))?)\??\.channels\??\.(?:fetch|cache\??\.get)\??\.?\(/g)) {
                if (!/guild(Object|Of\(.*\))?$/i.test(who) && !/^(g|existing|get\(.*\))$/.test(who)) found[file] = (found[file] ?? 0) + 1;
            }
        }
    }
    const known = Object.fromEntries(Object.entries(KNOWN).map(([file, [n]]) => [file, n]));
    assert.deepEqual(found, known, 'ask the server for its channel: guildChannel(guild, id) or channelIn(client, guildId, id) in utils/guild-channel.js');
});
