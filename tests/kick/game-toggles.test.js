/**
 * Twitch/Kick chat bot smoke games (Tokes, Daily spark, Smoke sessions, Strains, Trivia) are OFF until the channel
 * switches them on: features_enabled[game] === true. services/certifried-bot/game-switches.js decides;
 * command-registry.js (resolveBuiltin) skips off-game commands while matching names, so `!commands` reaches the
 * ready-made command; command-handler.js passes the channel switches to getCommand.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GAME_FEATURE_BY_COMMAND, SMOKE_GAMES, HELP_KEY, isGameOn, isGameSwitchedOff } from '../../services/certifried-bot/game-switches.js';
import { resolveBuiltin } from '../../services/certifried-bot/command-registry.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('absent switches mean off', () => {
    for (const k of Object.keys(GAME_FEATURE_BY_COMMAND)) {
        for (const feats of [{ commands: true }, null, undefined, {}]) assert.equal(isGameSwitchedOff(feats, k), true, `${JSON.stringify(feats)} ${k}`);
    }
    assert.equal(isGameSwitchedOff({ commands: true }, HELP_KEY), true);
});

test('explicit true means on; explicit false or anything else off', () => {
    assert.equal(isGameSwitchedOff({ tokes: true }, 'lit'), false);
    assert.equal(isGameSwitchedOff({ trivia: false }, 'trivia'), true);
    assert.equal(isGameOn({ tokes: 'true' }, 'tokes'), false);
    assert.equal(isGameOn({ tokes: 1 }, 'tokes'), false);
    assert.equal(isGameOn({ tokes: true }, 'tokes'), true);
});

test('every command maps to one of SMOKE_GAMES; strains cover !strain !lineage !elevated', () => {
    assert.deepEqual([...SMOKE_GAMES], ['tokes', 'spark', 'sessions', 'strains', 'trivia']);
    for (const g of Object.values(GAME_FEATURE_BY_COMMAND)) assert.ok(SMOKE_GAMES.includes(g), g);
    for (const k of ['strain', 'lineage', 'elevated']) assert.equal(GAME_FEATURE_BY_COMMAND[k], 'strains', k);
    for (const k of ['lit', 'fireboard', 'embers']) assert.equal(GAME_FEATURE_BY_COMMAND[k], 'tokes', k);
    assert.equal(HELP_KEY, 'tokes');
});

test('help is on only when some smoke game is on', () => {
    assert.equal(isGameSwitchedOff({}, 'tokes'), true);
    assert.equal(isGameSwitchedOff({ spark: true }, 'tokes'), false);
    assert.equal(isGameSwitchedOff({ strains: true }, 'tokes'), false);
    assert.equal(isGameSwitchedOff({ tokes: false, spark: false }, 'tokes'), true);
});

test('commands outside the games are never affected (so, cfx, prototype keys)', () => {
    for (const key of ['so', 'cfx', 'commands', 'uptime', 'toString', '__proto__']) assert.equal(isGameSwitchedOff({}, key), false, key);
});

test('!commands reaches the ready-made command when smoke games are off', () => {
    const g = new Map([['tokes', { aliases: ['tokes', 'help', 'commands'], handler() {} }], ['commands', { aliases: ['cmds'], handler() {} }]]);
    assert.equal(resolveBuiltin({ globalCommands: g, channelOverrides: new Map(), cmdLower: 'commands', feats: { commands: true } }).key, 'commands');
    assert.equal(resolveBuiltin({ globalCommands: g, channelOverrides: new Map(), cmdLower: 'commands', feats: { commands: true, tokes: true } }).key, 'tokes');
    assert.equal(resolveBuiltin({ globalCommands: g, channelOverrides: new Map(), cmdLower: 'help', feats: {} }), null);
});

test('resolveBuiltin skips an off game by key, by alias and by channel alias', () => {
    const g = new Map([['lit', { aliases: ['blaze'], handler() {} }], ['so', { aliases: ['shoutout'], handler() {} }]]);
    const none = { globalCommands: g, channelOverrides: new Map(), feats: {} };
    assert.equal(resolveBuiltin({ ...none, cmdLower: 'lit' }), null);
    assert.equal(resolveBuiltin({ ...none, cmdLower: 'blaze' }), null);
    assert.equal(resolveBuiltin({ ...none, cmdLower: 'shoutout' }).key, 'so');
    const ov = new Map([['lit', { aliases: ['smoke'] }]]);
    assert.equal(resolveBuiltin({ ...none, channelOverrides: ov, cmdLower: 'smoke' }), null);
    assert.equal(resolveBuiltin({ ...none, channelOverrides: ov, feats: { tokes: true }, cmdLower: 'smoke' }).key, 'lit');
    const renamed = new Map([['lit', { name: 'puff' }]]);
    assert.equal(resolveBuiltin({ ...none, channelOverrides: renamed, cmdLower: 'puff' }), null);
    assert.equal(resolveBuiltin({ ...none, channelOverrides: renamed, feats: { tokes: true }, cmdLower: 'puff' }).key, 'lit');
});

test('Kick page offers exactly SMOKE_GAMES and draws them off unless true', () => {
    const page = read('dashboard/views/kick/channel.ejs');
    const keys = [...page.matchAll(/\{ key: '([a-z_]+)', label: '[^']+', desc: '!/g)].map(m => m[1]).sort();
    assert.deepEqual(keys, [...SMOKE_GAMES].sort());
    assert.match(page, /feats\[g\.key\] === true/);
    assert.doesNotMatch(page, /feats\[g\.key\] !== false/);
    assert.match(page, /Off until you switch it on\./);
    assert.match(page, /key: 'strains', label: 'Strains', desc: '!strain, !lineage and !elevated\./);
});

test('Twitch switch endpoint accepts only commands + SMOKE_GAMES', () => {
    const src = read('dashboard/routes/stream-bot-channel.js');
    assert.match(src, /import \{ SMOKE_GAMES \} from '\.\.\/\.\.\/services\/certifried-bot\/game-switches\.js';/);
    assert.match(src, /new Set\(\['commands', \.\.\.SMOKE_GAMES\]\)/);
    assert.match(src, /key = 'commands'/);
    assert.match(src, /status\(400\)/);
    assert.match(src, /JSON_SET\(COALESCE\(features_enabled, '\{\}'\), '\$\." \+ key \+ "', JSON_EXTRACT/);
});

test('Twitch page offers one switch per smoke game, posting { key, on }', () => {
    const page = read('dashboard/views/stream-bot/channel-commands.ejs');
    const keys = [...page.matchAll(/\{ key: '([a-z_]+)', label: '[^']+', desc: '/g)].map(m => m[1]).sort();
    assert.deepEqual(keys, [...SMOKE_GAMES].sort());
    assert.match(page, /Cannabis games/);
    assert.match(page, /\{ key: /);
    assert.match(page, /feats\[g\.key\] === true|_feats\[g\.key\] === true/);
    assert.match(page, /\{ key: [^}]*on: /);
});

test('command-handler passes the channel switches to getCommand', () => {
    const src = read('services/certifried-bot/command-handler.js');
    assert.match(src, /getCommand\(channel\.id, commandName, \{ feats: channelFeats \}\)/);
    assert.match(src, /import \{ isGameSwitchedOff \} from '\.\/game-switches\.js';/);
    const lookup = src.indexOf('getCommand(channel.id, commandName, { feats: channelFeats })');
    const check = src.indexOf('isGameSwitchedOff(channelFeats, command.key)');
    const run = src.indexOf('await command.handler(cmdContext)');
    assert.ok(lookup > 0 && check > lookup && run > check, 'backstop check stays between lookup and handler');
});

test('help lists only categories whose game is on', () => {
    const src = read('services/certifried-bot/commands/help.js');
    assert.match(src, /ctx\.channel\??\.features_enabled|channel\.features_enabled/);
    assert.match(src, /isGameOn/);
});
