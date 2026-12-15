import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findOwnDigimon } from '../core/digimon-logic.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { MessageContextAdapter } = await import('../core/message-context-adapter.js');

// --- `!digimon start` egg menu (2026-12-14): the chat bridge must answer `withResponse` like a slash command ---

function fakeMessage() {
    const sent = [];
    const message = {
        id: '1582063667812376678', guildId: '1', channelId: '2', author: { id: '9', async send(p) { sent.push({ dm: p }); return { id: 'dm', dm: true }; } },
        guild: null, member: null, client: {}, createdTimestamp: 0, mentions: {},
        channel: { async send(p) { sent.push({ channel: p }); return { id: 'c', payload: p }; }, async sendTyping() {} },
        async reply(p) { sent.push({ reply: p }); return { id: 'menu', payload: p, createMessageComponentCollector() {} }; },
    };
    return { message, sent };
}

test('a chat reply asked withResponse comes back as { resource: { message } }, the shape the egg menu reads', async () => {
    const { message, sent } = fakeMessage();
    const ctx = new MessageContextAdapter(message, 'digimon', {}, { subcommand: 'start' });
    // The exact call commands/games/digimon.js makes for the egg menu.
    const msg = await ctx.reply({ embeds: [], components: [{ menu: true }], withResponse: true }).then(r => r.resource?.message);
    assert.ok(msg, 'the menu message is handed back, so the collector gets attached');
    assert.equal(msg.id, 'menu');
    assert.equal(typeof msg.createMessageComponentCollector, 'function');
    assert.equal('withResponse' in sent[0].reply, false, 'the interaction-only option is not passed to message.reply');
    assert.equal(await ctx.fetchReply(), msg, 'fetchReply still gives the same message');
});

test('a chat reply without withResponse still returns the message itself', async () => {
    const { message } = fakeMessage();
    const ctx = new MessageContextAdapter(message, 'digimon', {}, {});
    const msg = await ctx.reply({ content: 'hi' });
    assert.equal(msg.id, 'menu');
    assert.equal(msg.resource, undefined);
});

test('a second reply (followUp) asked withResponse is wrapped too and strips the option', async () => {
    const { message, sent } = fakeMessage();
    const ctx = new MessageContextAdapter(message, 'digimon', {}, {});
    await ctx.reply({ content: 'one' });
    const r = await ctx.reply({ content: 'two', withResponse: true });
    assert.equal(r.resource.message.id, 'c');
    assert.equal('withResponse' in sent[1].channel, false);
});

test('every reply-with-response in /digimon reads resource.message, so the adapter shape covers them all', () => {
    const src = fs.readFileSync(path.join(root, 'commands/games/digimon.js'), 'utf8');
    const calls = src.match(/withResponse: true[\s\S]{0,40}?\)\s*(\.then\(r => r\??\.resource\?\.message\))?/g) ?? [];
    assert.ok(calls.length >= 4);
    for (const c of calls) assert.match(c, /resource\?\.message/, c);
});

// --- Partner picks by name (`!digimon partner Jazamon`, 2026-12-14) ---

const team = [
    { id: 150, nickname: null, name: 'Peacockmon', team_slot: 1 },
    { id: 151, nickname: null, name: 'Starmons', team_slot: 2 },
    { id: 152, nickname: null, name: 'Jazamon', team_slot: 3 },
];

test('findOwnDigimon: the autocomplete number, with or without #', () => {
    assert.equal(findOwnDigimon(team, '152').id, 152);
    assert.equal(findOwnDigimon(team, '#152').id, 152);
    assert.equal(findOwnDigimon(team, ' # 151 ').id, 151);
    assert.equal(findOwnDigimon(team, '999'), null, 'a number that is not theirs is not guessed from a name');
});

test('findOwnDigimon: the species name in any case or spacing, as typed in chat', () => {
    assert.equal(findOwnDigimon(team, 'Jazamon').id, 152);
    assert.equal(findOwnDigimon(team, 'jazamon').id, 152);
    assert.equal(findOwnDigimon(team, '  JAZA mon ').id, 152);
    assert.equal(findOwnDigimon(team, 'jazamons').id, 152, 'a stray plural s still finds it');
    assert.equal(findOwnDigimon(team, 'starmons').id, 151, 'a species whose name ends in s matches exactly first');
    assert.equal(findOwnDigimon(team, 'Agumon'), null);
    assert.equal(findOwnDigimon(team, ''), null);
    assert.equal(findOwnDigimon(team, null), null);
});

test('findOwnDigimon: a pasted autocomplete label, a nickname, a bracketed variant', () => {
    assert.equal(findOwnDigimon(team, '#152 Jazamon · Child · Lv 6').id, 152);
    assert.equal(findOwnDigimon(team, '#999 Jazamon · Child · Lv 6').id, 152, 'a stale number in a pasted label falls back to the name');
    const rows = [{ id: 1, nickname: 'Sparky', name: 'Agumon' }, { id: 2, nickname: null, name: 'Agumon (Black)' }];
    assert.equal(findOwnDigimon(rows, 'sparky').id, 1);
    assert.equal(findOwnDigimon(rows, 'Agumon').id, 1, 'first in the caller\'s order wins');
    assert.equal(findOwnDigimon(rows, 'agumon black').id, 2);
    assert.equal(findOwnDigimon([rows[1]], 'Agumon').id, 2, 'the name without its variant');
});

test('findOwnDigimon also picks a DNA form by name for `into`', () => {
    const shared = [{ id: 501, name: 'Paildramon' }, { id: 502, name: 'Dinobeemon' }];
    assert.equal(findOwnDigimon(shared, '502').id, 502);
    assert.equal(findOwnDigimon(shared, 'dinobeemon').id, 502);
});

test('/digimon no longer reads "which Digimon" options as digits only', () => {
    const src = fs.readFileSync(path.join(root, 'commands/games/digimon.js'), 'utf8');
    assert.doesNotMatch(src, /parseNumber/, 'parseNumber turned "Jazamon" into null, so a name never matched');
    assert.match(src, /findOwnDigimon\(team, raw\)/, 'pickPartner matches by number or name');
});
