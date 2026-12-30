import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankCommands, suggestOptions, mentionIdsOf, editablePayload, descriptionOf, messageShim } from '../commands/tools/run.js';

const entries = [
    { form: 'voice stay', description: 'Keep the bot in a voice channel' },
    { form: 'voice join', description: 'Join your voice channel' },
    { form: 'tools translate my-language', description: 'Set the language captions translate into' },
    { form: 'pokemon catch', description: 'Catch the wild Pokemon' },
];

test('rankCommands: prefix match first, then word match, then description', () => {
    assert.deepEqual(rankCommands(entries, 'voice').map(e => e.form), ['voice join', 'voice stay']);
    assert.equal(rankCommands(entries, 'translate')[0].form, 'tools translate my-language');
    assert.equal(rankCommands(entries, 'captions')[0].form, 'tools translate my-language');
    assert.deepEqual(rankCommands(entries, '/voice st').map(e => e.form), ['voice stay']);
    assert.equal(rankCommands(entries, 'nothing here').length, 0);
    assert.equal(rankCommands(entries, '').length, 4);
});

test('suggestOptions: typed text first, then options not given yet', () => {
    const defs = [
        { name: 'channel', type: 7, description: 'The voice channel' },
        { name: 'off', type: 5, description: 'Stop staying' },
        { name: 'mode', type: 3, choices: [{ name: 'Fast', value: 'fast' }, { name: 'Two words', value: 'two words' }] },
        { name: 'pdf', type: 11 },
    ];
    const blank = suggestOptions(defs, '');
    assert.equal(blank[0].value, 'channel:');
    assert.equal(blank[1].value, 'off:true');
    assert.deepEqual(blank.slice(2).map(c => c.value), ['mode:fast', 'mode:"two words"']);
    assert.ok(!blank.some(c => c.value.startsWith('pdf')), 'file options are never suggested');
    const typed = suggestOptions(defs, 'channel:#lounge');
    assert.equal(typed[0].value, 'channel:#lounge');
    assert.ok(typed[0].name.startsWith('Run with:'));
    assert.ok(!typed.slice(1).some(c => c.value.includes('channel:#lounge channel:')));
    assert.equal(typed[1].value, 'channel:#lounge off:true');
    for (const c of [...blank, ...typed]) assert.ok(c.name.length <= 100 && c.value.length >= 1);
});

test('mentionIdsOf finds users, channels and roles', () => {
    const ids = mentionIdsOf('<@123456789012345678> <@!223456789012345678> <#323456789012345678> <@&423456789012345678>');
    assert.deepEqual(ids.users, ['123456789012345678', '223456789012345678']);
    assert.deepEqual(ids.channels, ['323456789012345678']);
    assert.deepEqual(ids.roles, ['423456789012345678']);
});

test('editablePayload strips what an edited reply cannot take', () => {
    assert.deepEqual(editablePayload('hi'), { content: 'hi' });
    assert.deepEqual(editablePayload({ content: 'x', ephemeral: true, fetchReply: true, flags: 64 }), { content: 'x' });
    assert.deepEqual(editablePayload({ content: 'x', flags: 64 | 4 }), { content: 'x', flags: 4 });
});

test('descriptionOf walks groups and subcommands', () => {
    const json = { name: 'voice', description: 'Voice tools', options: [
        { type: 1, name: 'stay', description: 'Keep the bot here' },
        { type: 2, name: 'reader', description: 'Reader', options: [{ type: 1, name: 'on', description: 'Turn it on' }] },
    ] };
    assert.equal(descriptionOf(json, 'voice stay'), 'Keep the bot here');
    assert.equal(descriptionOf(json, 'voice reader on'), 'Turn it on');
    assert.equal(descriptionOf(json, 'voice'), 'Voice tools');
});

test('messageShim: first reply fills the slash reply, later ones follow up', async () => {
    const calls = [];
    const interaction = {
        id: '1', user: { id: 'u' }, member: {}, guild: { members: { cache: new Map() }, channels: { cache: new Map() }, roles: { cache: new Map() } },
        guildId: 'g', channel: {}, channelId: 'c', client: { users: { cache: new Map() } }, createdTimestamp: 0,
        editReply: async p => { calls.push(['edit', p]); return { id: 'm1' }; },
        followUp: async p => { calls.push(['follow', p]); return { id: 'm2' }; },
        deleteReply: async t => { calls.push(['delete', t]); },
    };
    const shim = messageShim(interaction, 'voice stay', []);
    assert.equal(shim.content, '/voice stay');
    const m1 = await shim.reply({ content: 'a', ephemeral: true, allowedMentions: { repliedUser: false } });
    const m2 = await shim.reply('b');
    assert.deepEqual(calls[0], ['edit', { content: 'a', allowedMentions: {} }]);
    assert.deepEqual(calls[1], ['follow', { content: 'b' }]);
    await m1.edit('c');
    await m2.delete();
    assert.deepEqual(calls[2], ['edit', { content: 'c', message: '@original' }]);
    assert.deepEqual(calls[3], ['delete', 'm2']);
});
