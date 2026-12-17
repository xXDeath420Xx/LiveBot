// H-877: `!cat packs open <pack>` reached the bot as a pack named "open paper" and always failed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolvePackId, PACK_IDS } from '../core/catbot/packs.js';
import { parseOptions } from '../core/universal-commands.js';

test('what members type resolves to the pack', () => {
    const cases = {
        'open paper': 'paper', 'Paper': 'paper', 'Paper Pack': 'paper', 'open Paper Pack': 'paper',
        'paper': 'paper', 'OPEN GOLDEN': 'golden', 'gold': 'golden', 'wood': 'wooden', '🥈 Silver Pack': 'silver',
        'cosmic packs': 'cosmic', 'open cloth': 'cloth',
    };
    for (const [typed, id] of Object.entries(cases)) assert.equal(resolvePackId(typed), id, typed);
});

test('every pack id resolves to itself (the slash autocomplete value)', () => {
    for (const id of PACK_IDS) assert.equal(resolvePackId(id), id);
});

test('nothing, the bare word open, and non-packs resolve to null', () => {
    for (const typed of ['', 'open', '   ', 'open pack', 'banana', 'ab']) assert.equal(resolvePackId(typed), null, typed);
});

test('the real text parser hands "open paper" to the option, and it now resolves', () => {
    const args = parseOptions([{ name: 'open', type: 3, required: false }], ['open', 'paper']);
    assert.equal(args.open, 'open paper');
    assert.equal(resolvePackId(args.open), 'paper');
});

test('the command resolves the typed value before opening', () => {
    const src = readFileSync(new URL('../commands/games/cat.js', import.meta.url), 'utf8');
    assert.match(src, /const toOpen = raw \? resolvePackId\(raw\) : null;/);
    assert.match(src, /openPack\(guildId, interaction\.user\.id, toOpen\)/);
});
