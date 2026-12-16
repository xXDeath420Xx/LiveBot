import test from 'node:test';
import assert from 'node:assert/strict';
import { SlashCommandBuilder } from 'discord.js';
import { buildIndex, resolve, singularsOf, parseOptions, validateOptions } from '../core/universal-commands.js';

/*
 * `!fish shop rods` runs /fish shop rod: a plural subcommand word finds the singular one when that is the only match.
 */
const fish = {
    data: new SlashCommandBuilder().setName('fish').setDescription('Fish')
        .addSubcommand(s => s.setName('stats').setDescription('Stats'))
        .addSubcommandGroup(g => g.setName('shop').setDescription('Shop')
            .addSubcommand(s => s.setName('view').setDescription('All'))
            .addSubcommand(s => s.setName('rod').setDescription('Rod').addStringOption(o => o.setName('rod').setDescription('Which')))
            .addSubcommand(s => s.setName('bait').setDescription('Bait'))
            .addSubcommand(s => s.setName('location').setDescription('Spot'))
            .addSubcommand(s => s.setName('pet').setDescription('Pet'))),
    execute() {},
};

test('singularsOf: plural spellings back to the singular, short and -ss words left alone', () => {
    assert.deepEqual(singularsOf('rods'), ['rod']);
    assert.deepEqual(singularsOf('boxes'), ['box', 'boxe']);
    assert.deepEqual(singularsOf('entries'), ['entry', 'entri', 'entrie']);
    assert.deepEqual(singularsOf('class'), []);
    assert.deepEqual(singularsOf('pets'), ['pet']);
    assert.deepEqual(singularsOf('ups'), []);
});

test('!fish shop rods / baits / locations / pets run the singular subcommands', () => {
    buildIndex({ commands: new Map([['fish', fish]]) });
    for (const [typed, path] of [['rods', 'fish shop rod'], ['baits', 'fish shop bait'], ['locations', 'fish shop location'], ['pets', 'fish shop pet'], ['rod', 'fish shop rod']]) {
        const hit = resolve(['fish', 'shop', typed]);
        assert.equal(hit?.path, path, typed);
    }
    // Words after it are still the arguments.
    assert.deepEqual(resolve(['fish', 'shop', 'rods', 'Carbon', 'Rod']).rest, ['Carbon', 'Rod']);
    // A real path ending in s is never cut down.
    assert.equal(resolve(['fish', 'stats']).path, 'fish stats');
    // And the command's own name is not singularised.
    assert.equal(resolve(['fishs', 'shop', 'rod']), null);
});

test('a choice can be typed by its plain name: "carbon rod" for "Carbon Rod — 5,000 🪙"', () => {
    const defs = [{ name: 'rod', type: 3, choices: [{ name: 'Carbon Rod — 5,000 🪙', value: 'carbon' }, { name: 'Bamboo Rod — 500 🪙', value: 'bamboo' }] }];
    const args = parseOptions(defs, ['Carbon', 'Rod']);
    assert.equal(validateOptions(defs, args), null);
    assert.equal(args.rod, 'carbon');
    for (const typed of ['bamboo', 'BAMBOO ROD', 'bamboo-rod']) {
        const a = { rod: typed };
        assert.equal(validateOptions(defs, a), null, typed);
        assert.equal(a.rod, 'bamboo');
    }
    assert.match(validateOptions(defs, { rod: 'golden rod' }), /must be one of/);
});
