import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Client, Partials } from 'discord.js';
import pool from '../utils/db.js';
import { LOG_CATEGORIES, OPT_IN_CATEGORIES, categoriesOn } from '../core/log-actions.js';
import { resolveLogTarget } from '../core/log-manager.js';
import { logsSetupPlan } from '../core/logs-setup-plan.js';
import { logged, G, ANA, VOICE, LOG } from './fixtures/audit-entry.js';

/*
 * Voice channel statuses and Discord's own "Prune members" had a log line and no switch: servers that saved the Logging page
 * never got them, the others could not stop them. Now they have one, the page shows what the bot really does, and
 * tests/log-actions.test.js fails when a log line has no switch.
 */

const status = (text, o) => logged({ action_type: text ? 192 : 193, target_id: VOICE, options: { channel_id: VOICE, ...(text ? { status: text } : {}) } }, o);
const prune = (removed, o) => logged({ action_type: 21, options: { members_removed: String(removed), delete_member_days: '30' } }, o);
const fields = (embed) => Object.fromEntries(embed.fields.map(f => [f.name, f.value]));

test('a voice channel status that is set or cleared: which channel, who, and the text', async () => {
    const [set] = await status('Movie night', { events: ['voiceChannelStatus'] });
    assert.equal(set.title, 'Voice channel status set');
    assert.deepEqual(fields(set), { Channel: '#Lounge', 'Set By': `ana (${ANA})`, Status: 'Movie night' });
    const [cleared] = await status(null, { events: ['voiceChannelStatus'] });
    assert.equal(cleared.title, 'Voice channel status cleared');
    assert.deepEqual(fields(cleared), { Channel: '#Lounge', 'Cleared By': `ana (${ANA})` });
});

test('its text comes from a member: no link and no formatting out of it', async () => {
    const [set] = await status('[free gift](https://bad.example) **now**', { events: ['voiceChannelStatus'] });
    assert.doesNotMatch(fields(set).Status, /(?<!\\)\[free gift\]\(/);
    assert.match(fields(set).Status, /\\\*\\\*now/);
});

test('off for a server that saved the page before, on where nothing was ever chosen', async () => {
    const saved = { events: ['voiceUpdate', 'memberKick', 'memberLeave'] };
    const off = await status('Movie night', { ...saved, cached: false });
    assert.deepEqual([[...off], off.lookups], [[], []], 'and nobody is looked up for it');
    assert.deepEqual([...await prune(3, saved)], [], 'kicks being logged does not start it');
    assert.equal((await status('Movie night', { events: null })).length, 1);
    assert.equal((await prune(3, { events: null })).length, 1);
    assert.deepEqual([...await status('Movie night', { events: null, off: ['voiceChannelStatus'] })], [], 'and there it can be switched off now');
    assert.deepEqual([...await prune(3, { events: null, off: ['memberPrune'] })], []);
});

test('a prune says how many, and who did it even when the bot has only the id in memory', async () => {
    const [small] = await prune(3, { events: ['memberPrune'], cached: false, partials: [Partials.User] });
    assert.deepEqual([fields(small).Removed, fields(small).Executor], ['3', `ana (${ANA})`]);
    assert.match((await prune(25, { events: ['memberPrune'] }))[0].title, /Large/);
});

test('discord.js hands over the packet by name, before it makes the event', () => {
    const client = new Client({ intents: [] });
    const seen = [];
    client.ws.on('GUILD_AUDIT_LOG_ENTRY_CREATE', (d) => seen.push(d.options.status));
    client.ws.emit('GUILD_AUDIT_LOG_ENTRY_CREATE', { options: { status: 'Movie night' } }, 0);
    assert.deepEqual(seen, ['Movie night']);
    const manager = fs.readFileSync(path.join(import.meta.dirname, '../node_modules/discord.js/src/client/websocket/WebSocketManager.js'), 'utf8');
    assert.ok(manager.indexOf('this.emit(data.t, data.d, shardId)') < manager.indexOf('this.handlePacket(data, shard)'));
    assert.match(fs.readFileSync(path.join(import.meta.dirname, '../index.js'), 'utf8'), /event\.default\.packets .*client\.ws\.on\(type, read\)/, 'attached for every bot');
});

test('the page shows what the bot does, however the server is stored', async () => {
    const some = ['ban', 'xp', 'reactionAdd', 'voiceUpdate'];
    const cases = [[null, null], ['', null], ['[]', null], ['[]', new Date()], [JSON.stringify(some), null], [JSON.stringify(some), new Date()], ['not json', null], [some, new Date()]];
    const real = pool.execute;
    try {
        for (const [enabled_events, events_saved_at] of cases) {
            for (const rows of [[], [{ event_type: 'reactionAdd', enabled: 0 }, { event_type: 'voiceStream', enabled: 0 }, { event_type: 'ban', enabled: 1 }]]) {
                const config = { enabled: 1, log_channel_id: LOG, enabled_events, events_saved_at };
                pool.execute = async (sql, [, type]) => (/FROM logging_config/.test(sql) ? [[config]] : [rows.filter(r => r.event_type === type)]);
                const posts = [];
                for (const c of LOG_CATEGORIES) if (await resolveLogTarget(G, c)) posts.push(c);
                assert.deepEqual(categoriesOn(config, rows), posts, `${enabled_events} ${events_saved_at && 'saved'} ${rows.length} rows`);
            }
        }
    } finally { pool.execute = real; }
    // Everything on: these seven were shown as off, and the next save really switched them off.
    const all = categoriesOn({ enabled_events: null });
    for (const c of ['voiceServerMute', 'voiceServerDeaf', 'voiceSelfMute', 'voiceStream', 'voiceVideo', 'owoRareCatch', 'owoAdminAction']) assert.ok(all.includes(c), c);
    assert.ok(!all.some(c => OPT_IN_CATEGORIES.includes(c)));
});

test('the setup of all logs puts them where people look for them', () => {
    const where = Object.fromEntries(logsSetupPlan().flatMap(g => g.categories.map(c => [c, g.name])));
    assert.deepEqual([where.voiceChannelStatus, where.memberPrune], ['cf-voice-log', 'cf-mod-log']);
});
