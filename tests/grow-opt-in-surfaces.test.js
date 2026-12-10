import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/*
 * Grow surfaces that were found by channel name or hard-coded server id: the daily tip goes to the chosen channel,
 * journal threads, weekly polls and the welcome card need Grow switched on. No database, no Discord.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => readFileSync(path.join(root, f), 'utf8');

function fakeGuild(channels) {
    const map = new Map(channels.map(c => [c.id, { isTextBased: () => c.text !== false, type: 0, ...c }]));
    return { id: 'g1', name: 'G', channels: { cache: { get: id => map.get(id), find: fn => [...map.values()].find(fn) } } };
}

test('grow spec has a tips_channel_id channel field', async () => {
    const { FEATURE_SPECS } = await import('../core/feature-config-spec.js');
    const f = FEATURE_SPECS.grow.fields.find(x => x.key === 'tips_channel_id');
    assert.ok(f, 'tips_channel_id field');
    assert.equal(f.type, 'channel');
    assert.equal(f.channelKind, 'text');
    assert.equal(f.label, 'Daily grow tips channel');
    assert.match(f.hint, /14:00 UTC/);
});

test('tipChannelFor never matches by name', async () => {
    const { tipChannelFor } = await import('../events/scheduledGrowTips.js');
    const g = fakeGuild([{ id: '1', name: 'grow-tips' }]);
    assert.equal(tipChannelFor(g, {}), null);
    assert.equal(tipChannelFor(g, null), null);
});

test('tipChannelFor uses the stored channel when it is text-based', async () => {
    const { tipChannelFor } = await import('../events/scheduledGrowTips.js');
    const g = fakeGuild([{ id: '1', name: 'grow-tips' }, { id: '2', name: 'general' }, { id: '3', name: 'vc', text: true, type: 2 }]);
    assert.equal(tipChannelFor(g, { tips_channel_id: '2' }).id, '2');
    assert.equal(tipChannelFor(g, { tips_channel_id: '3' }), null);
    assert.equal(tipChannelFor(g, { tips_channel_id: '99' }), null);
});

test('scheduledGrowTips: no name matching, only guilds with Grow on', () => {
    const src = read('events/scheduledGrowTips.js');
    assert.ok(!src.includes("c.name.includes('grow-tips')"));
    assert.ok(!src.includes("c.name.includes('daily-tips')"));
    assert.ok(!src.includes("c.name.includes('grow-help')"));
    assert.ok(src.includes("listGuildsWithFeatureOn('grow')"));
    assert.ok(!/for \(const guild of client\.guilds\.cache\.values\(\)\)/.test(src));
});

test('journal threads, weekly polls and the welcome card ask the Grow switch', () => {
    assert.ok(read('events/autoThreadJournals.js').includes("isFeatureOn('grow'"));
    assert.ok(read('events/weeklyPolls.js').includes("isFeatureOn('grow'"));
    assert.ok(read('core/reaction-role-manager.js').includes("isFeatureOn('grow'"));
});

test('journal threads: the name check runs before the switch lookup', () => {
    const src = read('events/autoThreadJournals.js');
    assert.ok(src.indexOf('if (!isJournalChannel) return') < src.indexOf('await growOn('));
});

test('tipChannelFor accepts only text and announcement channels', async () => {
    const { tipChannelFor } = await import('../events/scheduledGrowTips.js');
    const g = fakeGuild([{ id: '5', name: 'news', type: 5 }, { id: '13', name: 'stage', type: 13 }]);
    assert.equal(tipChannelFor(g, { tips_channel_id: '5' }).id, '5');
    assert.equal(tipChannelFor(g, { tips_channel_id: '13' }), null);
});

test('botCanPostIn needs View, Send and Embed', async () => {
    const { botCanPostIn } = await import('../events/scheduledGrowTips.js');
    const guild = { members: { me: {} } };
    const make = granted => ({ permissionsFor: () => ({ has: need => need.every(n => granted.includes(n)) }) });
    const { PermissionFlagsBits: P } = await import('discord.js');
    assert.equal(botCanPostIn(make([P.ViewChannel, P.SendMessages, P.EmbedLinks]), guild), true);
    assert.equal(botCanPostIn(make([P.ViewChannel, P.SendMessages]), guild), false);
    assert.equal(botCanPostIn({ permissionsFor: () => null }, guild), false);
});

test('journal auto-archive only touches guilds with Grow on', async () => {
    const { checkAllThreads } = await import('../events/autoArchiveJournals.js');
    const seen = [];
    const mk = id => ({ id, name: id, channels: { cache: { filter: () => { seen.push(id); return new Map(); } } } });
    const client = { guilds: { cache: new Map([['1', mk('1')], ['2', mk('2')]]) } };
    await checkAllThreads(client, async () => new Set(['2']));
    assert.deepEqual(seen, ['2']);
    seen.length = 0;
    await checkAllThreads(client, async () => new Set());
    assert.deepEqual(seen, []);
});

test('Grow switch reads in timers are wrapped (a failed read is off)', () => {
    assert.match(read('events/weeklyPolls.js'), /try \{\s*growOn = await isFeatureOn\('grow'/);
    assert.match(read('events/autoThreadJournals.js'), /try \{\s*on = await isFeatureOn\('grow'/);
});
