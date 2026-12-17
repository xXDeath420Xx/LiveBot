import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';

/*
 * `!rpg character create ...` typed in chat. It used to answer only "class must be one of ... Usage: ..." for a
 * quoted race with a multi-line backstory, and for an unquoted one: the chat word splitter put every word after the
 * name into the required `class` option (it swallows the rest of the words), which failed its choice check.
 * Now the create command reads the raw text: name, class, race (a word or "quoted phrase"), then everything is the
 * backstory with its newlines and inner quotes kept. Uses the real rpg command schema and the real chat bridge.
 */
const { default: rpg } = await import('../commands/games/rpg.js');
const { parseCreateText, MAX_BACKSTORY, MAX_RACE, CREATE_USAGE } = await import('../commands/games/rpg/create-args.js');
const { parseOptions, rawAfter, buildIndex, runUniversalCommand } = await import('../core/universal-commands.js');

const STORY = [
    'Patch grew up in a small logging town where nobody noticed the bear in the lumber crew.',
    '',
    '## Abilities',
    '- "Bumble" - a swarm of bees that follows Patch and hums when danger is near',
    '- Honey-brewing: heals a little when shared',
    '',
    "## Notes",
    "- Known to the loggers as 'Niedźwiedź' (the bear), which Patch finds funny.",
    '- Class: gentle giant. Race: bear. Name: Patch. Background: lumberjack.',
    '',
    'He apologises to trees when they break.',
].join('\n');

const A = `!rpg character create Patch cleric "Anthropomorphic Bear" "${STORY}"`;
const B = `!rpg character create Patch cleric Bear ${STORY}`;

const create = rpg.data.toJSON().options.find(o => o.name === 'character').options.find(o => o.name === 'create');

/** What the prefix handler hands the bridge: words split on any whitespace. */
const tokensOf = text => text.slice(1).split(/\s+/).filter(Boolean);

function fakeMessage(client, content) {
    const replies = [];
    return {
        replies, client, guildId: 'G1', guild: null, member: null, channelId: 'C1', id: 'M1',
        author: { id: 'U1', bot: false }, content,
        mentions: { users: new Map() }, attachments: new Map(),
        reply: async m => { replies.push(typeof m === 'string' ? m : m.content); return { delete: async () => {} }; },
    };
}

/** The real rpg command with execute replaced by a recorder of what the handler would read. */
function harness() {
    const seen = [];
    const command = {
        ...rpg,
        execute: async ctx => {
            seen.push(Object.fromEntries(['name', 'class', 'species', 'background', 'backstory']
                .map(k => [k, ctx.options.getString(k)])));
        },
    };
    const commands = new Collection([['rpg', command]]);
    const client = { commands, managersReady: true, user: { id: 'BOT' } };
    buildIndex(client);
    return { seen, client };
}

test('Attempt A: quoted race + quoted multi-line backstory reaches the command intact', async () => {
    const { seen, client } = harness();
    const msg = fakeMessage(client, A);
    assert.equal(await runUniversalCommand(msg, tokensOf(A), '!'), true);
    assert.deepEqual(msg.replies, [], 'no usage / error reply');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].name, 'Patch');
    assert.equal(seen[0].class, 'cleric');
    assert.equal(seen[0].species, 'Anthropomorphic Bear');
    assert.equal(seen[0].backstory, STORY, 'newlines, headings, bullets, inner quotes and non-ASCII kept');
    assert.equal(seen[0].background, null);
});

test('Attempt B: unquoted one-word race + unquoted multi-line backstory reaches the command intact', async () => {
    const { seen, client } = harness();
    const msg = fakeMessage(client, B);
    assert.equal(await runUniversalCommand(msg, tokensOf(B), '!'), true);
    assert.deepEqual(msg.replies, []);
    assert.equal(seen[0].species, 'Bear');
    assert.equal(seen[0].backstory, STORY);
    assert.equal(seen[0].class, 'cleric');
});

test('class is case-insensitive; "Class:" and "Name:" lines inside the backstory do not hijack the options', async () => {
    const { seen, client } = harness();
    const text = `!rpg character create Patch CLERIC Bear\n${STORY}`;
    assert.equal(await runUniversalCommand(fakeMessage(client, text), tokensOf(text), '!'), true);
    assert.equal(seen[0].class, 'cleric');
    assert.equal(seen[0].name, 'Patch');
    assert.equal(seen[0].backstory, STORY);
});

test('the old word splitter, given these words, no longer lets the class option swallow them', () => {
    // (Words like "Name:" inside a story would still be read as options by the generic splitter, which is why
    // the create command reads the raw text itself; this checks the class-swallowing fix on its own.)
    const plain = STORY.split('\n').filter(l => !l.startsWith('- Class:')).join('\n');
    const rest = tokensOf(`!rpg character create Patch cleric Bear ${plain}`).slice(3);
    const args = parseOptions(create.options, rest);
    assert.equal(args.name, 'Patch');
    assert.equal(args.class, 'cleric');
    assert.equal(args.species, 'Bear');
    assert.ok(args.backstory.includes('Honey-brewing'), 'the long text lands in the last option, not in class');
});

test('a multi-line backstory that starts on the next line has no race; plain short forms still work', () => {
    assert.deepEqual(parseCreateText('Patch cleric\nOnce upon a time.\nThe end.').args,
        { name: 'Patch', class: 'cleric', backstory: 'Once upon a time.\nThe end.' });
    assert.deepEqual(parseCreateText('Patch cleric').args, { name: 'Patch', class: 'cleric' });
    assert.deepEqual(parseCreateText('Patch Cleric elf').args, { name: 'Patch', class: 'cleric', species: 'elf' });
    assert.deepEqual(parseCreateText('"Patch the Bold" rogue "Half Elf"').args,
        { name: 'Patch the Bold', class: 'rogue', species: 'Half Elf' });
    // A quoted backstory with no race: the quoted block is the story, not a race.
    assert.deepEqual(parseCreateText(`Patch cleric "${STORY}"`).args, { name: 'Patch', class: 'cleric', backstory: STORY });
    // Smart quotes from a phone keyboard.
    assert.deepEqual(parseCreateText('Patch cleric “Dark Elf” “He waits.”').args,
        { name: 'Patch', class: 'cleric', species: 'Dark Elf', backstory: 'He waits.' });
});

test('background:key is read only when written with no space after the colon', () => {
    assert.deepEqual(parseCreateText('Patch cleric Bear background:soldier He fights.').args,
        { name: 'Patch', class: 'cleric', species: 'Bear', background: 'soldier', backstory: 'He fights.' });
    assert.equal(parseCreateText('Patch cleric Bear Background: raised by wolves.').args.backstory, 'Background: raised by wolves.');
});

test('too-long input gets a specific message with the limit and the length, never the generic usage', async () => {
    const long = 'x'.repeat(MAX_BACKSTORY + 25);
    const r = parseCreateText(`Patch cleric Bear ${long}`);
    assert.match(r.error, new RegExp(`up to ${MAX_BACKSTORY} characters and yours was ${MAX_BACKSTORY + 25}`));
    assert.ok(!r.error.includes('Usage'));
    const race = parseCreateText(`Patch cleric ${'y'.repeat(MAX_RACE + 1)} story`);
    assert.match(race.error, new RegExp(`up to ${MAX_RACE} characters and yours was ${MAX_RACE + 1}`));

    // Through the bridge: one reply, the specific one, and the command does not run.
    const { seen, client } = harness();
    const text = `!rpg character create Patch cleric Bear ${long}`;
    const msg = fakeMessage(client, text);
    assert.equal(await runUniversalCommand(msg, tokensOf(text), '!'), true);
    assert.equal(msg.replies.length, 1);
    assert.match(msg.replies[0], /too long/);
    assert.equal(seen.length, 0);
});

test('a backstory exactly at the limit is accepted', () => {
    const ok = parseCreateText(`Patch cleric Bear ${'z'.repeat(MAX_BACKSTORY)}`);
    assert.equal(ok.args.backstory.length, MAX_BACKSTORY);
});

test('an unknown class says which classes exist; missing pieces ask for them; usage matches the parser', async () => {
    const r = parseCreateText('Patch jester Bear story');
    assert.match(r.error, /isn't a class I know\. Pick one of: barbarian, bard, cleric/);
    assert.match(parseCreateText('').error, /name and a class/);
    assert.match(parseCreateText('Patch').error, /Pick a class for \*\*Patch\*\*/);
    // The usage line describes what the parser accepts.
    assert.match(CREATE_USAGE, /<name> <class> \[race\] \[backstory\]/);
    assert.match(CREATE_USAGE, /quotes/);
    assert.equal(rpg.textUsage('rpg character create'), `Usage: ${CREATE_USAGE}`);
    assert.equal(rpg.textUsage('rpg roll dice'), null);
    assert.equal(rpg.parseTextArgs('rpg roll dice', 'x'), null);

    const { client } = harness();
    const text = '!rpg character create Patch';
    const msg = fakeMessage(client, text);
    await runUniversalCommand(msg, tokensOf(text), '!');
    assert.match(msg.replies[0], /Pick a class for \*\*Patch\*\*/);
});

test('the slash command offers the same fields with Discord-side limits', () => {
    const byName = Object.fromEntries(create.options.map(o => [o.name, o]));
    assert.deepEqual(create.options.map(o => o.name), ['name', 'class', 'species', 'stats', 'background', 'backstory']);
    assert.equal(byName.backstory.max_length, MAX_BACKSTORY);
    assert.equal(byName.species.max_length, MAX_RACE);
    assert.equal(byName.name.max_length, 100);
    assert.equal(byName.backstory.required ?? false, false);
});

test('rawAfter keeps newlines and falls back to joined words when the path is not in the text', () => {
    assert.equal(rawAfter('!rpg character create A b\nC', ['rpg', 'character', 'create', 'A', 'b', 'C'], 3), 'A b\nC');
    assert.equal(rawAfter('!RPG Character Create x', ['rpg', 'character', 'create', 'x'], 3), 'x');
    assert.equal(rawAfter('!zzz something', ['rpg', 'character', 'create', 'x', 'y'], 3), 'x y');
});
