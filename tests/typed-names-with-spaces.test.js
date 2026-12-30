/*
 * Typed commands: a value given by name keeps all its words (core/typed-values.js). `rpg campaign create name:My Story` used to take only "My".
 * What was read right before keeps its meaning; the last test gives every option of every command by name and expects each value back whole.
 * No database, no Discord.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Collection } from 'discord.js';
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // some command modules need one to load
const { buildIndex, resolve, parseOptions, validateOptions, runUniversalCommand, listCommandPaths } = await import('../core/universal-commands.js');
const { kindOf, EXCEPTIONS } = await import('../core/typed-values.js');
const { parseCreateText } = await import('../commands/games/rpg/create-args.js');
const { default: pool } = await import('../utils/db.js');
test.after(() => pool.end().catch(() => {}));

const ROOT = path.resolve(import.meta.dirname, '..');
const commands = new Collection();
for (const folder of fs.readdirSync(path.join(ROOT, 'commands'))) {
    if (!fs.statSync(path.join(ROOT, 'commands', folder)).isDirectory()) continue;
    for (const f of fs.readdirSync(path.join(ROOT, 'commands', folder)).filter((x) => x.endsWith('.js'))) {
        const c = (await import(`../commands/${folder}/${f}`)).default;
        if (c?.data && c.execute) commands.set(c.data.name, c);
    }
}
buildIndex({ commands });

/** What a command gets when somebody types this line (without the prefix). */
function read(line, guild = null) {
    const hit = resolve(line.split(/\s+/).filter(Boolean));
    assert.ok(hit?.entry, `${line}: a real command`);
    return parseOptions(hit.entry.options, hit.rest, { guild }, hit.path);
}
const A = '<@100000000000000001>', ROOM = '<#100000000000000002>', ROOM2 = '<#100000000000000003>';

test('a value by name runs to the next option name or to the end of the line', () => {
    assert.deepEqual(read('rpg campaign create name:My Story type:homebrew'), { name: 'My Story', type: 'homebrew' });
    assert.deepEqual(read('rpg campaign create type:homebrew name:My Story'), { name: 'My Story', type: 'homebrew' });
    assert.deepEqual(read('rpg campaign create name:My Story'), { name: 'My Story' }, 'and the answer can name what is missing');
    assert.deepEqual(read('economy shop create name:Cool Hat price:100 type:role description:A very cool hat emoji:🎩 stock:5'),
        { name: 'Cool Hat', price: '100', type: 'role', description: 'A very cool hat', emoji: '🎩', stock: '5' });
    assert.deepEqual(read('rpg campaign create name: My Story type: homebrew'), { name: 'My Story', type: 'homebrew' }, 'with a space after the colon, as Discord shows it');
    assert.deepEqual(read('rpg campaign create --name My Story --type homebrew'), { name: 'My Story', type: 'homebrew' });
});

test('a colon that belongs to no option is part of the text: links, clock times, any other word', () => {
    assert.deepEqual(read('manage giveaway start prize:A key from https://example.com/a:b winners:2'), { prize: 'A key from https://example.com/a:b', winners: '2' });
    assert.deepEqual(read('arcade goals create title:Party at 20:30 tonight type:messages target:500'), { title: 'Party at 20:30 tonight', type: 'messages', target: '500' });
    assert.deepEqual(read('rpg campaign create name:Chapter one: the beginning type:homebrew'), { name: 'Chapter one: the beginning', type: 'homebrew' });
    assert.deepEqual(read('admin blocklist add message:https://discord.com/channels/1/2/3 the mug shop'), { message: 'https://discord.com/channels/1/2/3', label: 'the mug shop' });
});

test('quotes mark a value exactly', () => {
    assert.deepEqual(read('rpg campaign create name:"My Story" type:homebrew'), { name: 'My Story', type: 'homebrew' });
    assert.deepEqual(read('rpg campaign create name:“My Story” type:homebrew'), { name: 'My Story', type: 'homebrew' }, 'from a phone keyboard');
    assert.deepEqual(read('engage tags create name:"house rules" Be nice'), { name: 'house rules', content: 'Be nice' }, 'the words behind are for the next option');
    assert.deepEqual(read('engage tags create content:"The type: is up to you" name:rules'), { content: 'The type: is up to you', name: 'rules' });
    assert.deepEqual(read('notes remind me time:2h message:"now" or never, she said'), { time: '2h', message: '"now" or never, she said' }, 'no option is open for those words, so the quotes are text');
    assert.deepEqual(read('rpg campaign create name:"My Story type:homebrew'), { name: '"My Story', type: 'homebrew' }, 'a quote nobody closes is just a character');
    assert.deepEqual(read('economy shop create name:"Cool Hat price:100 type:role description:"a very cool hat"'), { name: '"Cool Hat', price: '100', type: 'role', description: 'a very cool hat' },
        'also when a later value has quotes of its own');
});

test('what was read right before keeps its meaning', () => {
    // an option that takes one word by nature
    assert.deepEqual(read(`admin mod ban user:${A} being annoying`), { user: A, reason: 'being annoying' });
    assert.deepEqual(read('admin mod slowmode duration:10m too many messages'), { duration: '10m', reason: 'too many messages' });
    assert.deepEqual(read('admin teamsync exclude streamer:someone being rude'), { streamer: 'someone', reason: 'being rude' });
    assert.deepEqual(read(`cc run name:greet ${A} Bob Smith`), { name: 'greet', user: A, args: 'Bob Smith' });
    // something required is still missing
    assert.deepEqual(read('notes remind me time:2h Stretch your legs'), { time: '2h', message: 'Stretch your legs' });
    assert.deepEqual(read('economy shop create name:Hat 100 role a cool hat'), { name: 'Hat', price: '100', type: 'role', description: 'a', emoji: 'cool', stock: 'hat' });
    // words that are meant for another option
    assert.deepEqual(read(`admin mod ban reason:spam ${A} 7d`), { user: A, reason: 'spam', duration: '7d' });
    assert.deepEqual(read(`ban member:${A} reason:spam 7`), { member: A, reason: 'spam', delete_days: '7' });
    assert.deepEqual(read('engage birthday set date:03-15 1990'), { date: '03-15', year: '1990' });
    assert.deepEqual(read('engage events add title:Party recurrence:weekly 20:30'), { title: 'Party', recurrence: 'weekly', time: '20:30' });
    // words in front of the first name
    assert.deepEqual(read('engage tags create rules content:Be nice to others'), { name: 'rules', content: 'Be nice to others' });
    assert.deepEqual(read('notes remind me 2h Stretch your legs dm:yes'), { time: '2h', message: 'Stretch your legs', dm: 'true' });
});

test('a ban never becomes permanent because its length was read as part of the reason', () => {
    assert.deepEqual(read(`admin mod ban user:${A} reason:being very rude 7d`), { user: A, reason: 'being very rude', duration: '7d' });
    assert.deepEqual(read('stream ban user:someone reason:being very rude 600'), { user: 'someone', reason: 'being very rude', duration: '600' });
});

test('names, choices, lists and dates with spaces belong to their own option', () => {
    const guild = { roles: { cache: new Collection([['1', { name: 'Cool People' }], ['2', { name: 'VIP' }]]) }, channels: { cache: new Collection() },
        members: { cache: new Collection([['3', { displayName: 'John Smith', user: { username: 'john' } }]]) } };
    const roleDefs = [{ name: 'role', type: 8, required: true }, { name: 'reason', type: 3 }];
    const words = (s) => s.split(' ');
    assert.deepEqual(parseOptions(roleDefs, words('role:cool people for helping'), { guild }), { role: 'cool people', reason: 'for helping' });
    assert.deepEqual(parseOptions(roleDefs, words('role:VIP for helping'), { guild }), { role: 'VIP', reason: 'for helping' });
    assert.deepEqual(parseOptions(roleDefs, words('role:Nobody at all'), { guild }), { role: 'Nobody', reason: 'at all' }, 'no such role: as before');
    assert.deepEqual(parseOptions([{ name: 'user', type: 6 }, { name: 'reason', type: 3 }], words('user:John Smith spam'), { guild }), { user: 'John Smith', reason: 'spam' });

    const choice = [{ name: 'background', type: 3, choices: [{ name: 'Far Traveler', value: 'far' }, { name: 'Sage', value: 'sage' }] }, { name: 'story', type: 3 }];
    assert.deepEqual(parseOptions(choice, words('background:Far Traveler He walks')), { background: 'Far Traveler', story: 'He walks' });
    assert.equal(validateOptions(choice, { background: 'Far Traveler' }), null);

    assert.deepEqual(read('shoutout add usernames:one, two, three come and look'), { usernames: 'one, two, three', message: 'come and look' });
    assert.deepEqual(read(`arcade emojihunt config hunt-channels:${ROOM} ${ROOM2} minutes:5`), { 'hunt-channels': `${ROOM} ${ROOM2}`, minutes: '5' });
    assert.deepEqual(read('schedule list create event:agdq name:Main slug:main start:2026-12-29 18:00'), { event: 'agdq', name: 'Main', slug: 'main', start: '2026-12-29 18:00' });
    assert.equal(read(`alerts scheduled create channel:${ROOM} message:Hello there schedule-type:monthly schedule-value:15 12:00`)['schedule-value'], '15 12:00');
    assert.deepEqual(read('owo use id:12 15 18'), { id: '12 15 18' });
    assert.deepEqual(read('arcade lfg create game:Deep Rock activity:casual players:4 time:in 30 minutes'), { game: 'Deep Rock', activity: 'casual', players: '4', time: 'in 30 minutes' });
});

test('through the whole way of a typed line: the command gets the full name', async () => {
    const seen = [];
    const campaign = commands.get('rpg');
    const client = { managersReady: true, commands: new Collection([['rpg', { ...campaign, execute: async (i) => { seen.push([i.options.getSubcommand(), i.options.getString('name'), i.options.getString('type')]); } }]]) };
    const member = { permissions: { has: () => true } };
    const message = { id: '1', client, content: '/rpg campaign create name:My Story type:homebrew', guild: null, guildId: null, channelId: '2', member, author: { id: '100000000000000009' }, mentions: {}, reply: async (m) => { seen.push(m); return {}; } };
    await runUniversalCommand(message, message.content.slice(1).split(/\s+/), '/');
    assert.deepEqual(seen, [['create', 'My Story', 'homebrew']]);
    buildIndex({ commands });
});

test('/rpg character create reads its options by name, as the guide shows it', () => {
    assert.deepEqual(parseCreateText('name:Thorin class:Fighter species:Dwarf background:Soldier').args, { name: 'Thorin', class: 'fighter', species: 'Dwarf', background: 'Soldier' });
    assert.deepEqual(parseCreateText('class:fighter name:Thorin Oakenshield race:Mountain Dwarf background:"Folk Hero"').args,
        { name: 'Thorin Oakenshield', class: 'fighter', species: 'Mountain Dwarf', background: 'Folk Hero' });
    assert.deepEqual(parseCreateText('name:Patch class:cleric backstory:Two lines.\nHer name: Bear.\nClass: none.').args,
        { name: 'Patch', class: 'cleric', backstory: 'Two lines.\nHer name: Bear.\nClass: none.' });
    assert.match(parseCreateText('name:Thorin Oakenshield').error, /Pick a class for \*\*Thorin Oakenshield\*\*/);
    assert.match(parseCreateText('name:Thorin class:Baker').error, /`Baker` isn't a class I know/);
    assert.deepEqual(parseCreateText('Patch cleric Bear He said: name: none').args, { name: 'Patch', class: 'cleric', species: 'Bear', backstory: 'He said: name: none' }, 'by place as before');
    const guide = fs.readFileSync(path.join(ROOT, 'dashboard/views/docs-rpg.ejs'), 'utf8').match(/\/rpg character create ([^<]+)<\/code>/)[1];
    assert.equal(parseCreateText(guide).error, undefined, `the guide's own example works: ${guide}`);
});

test('a choice whose name has several words is one value, with and without the option\'s name', () => {
    let lines = 0;
    for (const { path: p } of listCommandPaths()) {
        const options = (resolve(p.split(' '))?.entry?.options || []).filter((o) => o.type !== 11);
        const first = [...options.filter((o) => o.required), ...options.filter((o) => !o.required)][0];
        const several = (first?.choices || []).filter((c) => /^[\p{L}\p{N}]+( [\p{L}\p{N}]+)+$/u.test(c.name));
        if (first?.type !== 3 || options.length < 2) continue;
        for (const c of several) {
            const args = parseOptions(options, [...c.name.toLowerCase().split(' '), '7'], null, p);
            validateOptions([first], args);
            assert.equal(args[first.name], String(c.value), `/${p} ${c.name} 7`);
            lines++;
        }
    }
    assert.ok(lines > 50, `${lines} lines`);
});

test('every option of every command can be given by name, in any order, and every value arrives whole', () => {
    for (const [p, options] of Object.entries(EXCEPTIONS)) {
        const entry = resolve(p.split(' '))?.entry;
        for (const name of Object.keys(options)) assert.ok(entry?.options.some((o) => o.name === name), `/${p} still has ${name}`);
    }
    const sample = (o, p) => {
        const kind = kindOf(o, p);
        if (o.choices?.length) return String(o.choices[0].value);
        if (kind === 'text') return 'two words: and more';
        if (kind === 'time') return '2026-12-29';
        if (kind === 'word') return 'something';
        return { 4: '7', 5: 'true', 6: A, 7: ROOM, 8: '<@&100000000000000004>', 9: A, 10: '7' }[o.type];
    };
    let lines = 0;
    for (const { path: p } of listCommandPaths()) {
        const entry = resolve(p.split(' '))?.entry;   // context menus have no typed form
        const options = (entry?.options || []).filter((o) => o.type !== 11);
        if (!options.length) continue;
        for (const list of [options, [...options].reverse()]) {
            const want = Object.fromEntries(list.map((o) => [o.name, sample(o, p)]));
            const line = list.map((o) => `${o.name}:${want[o.name]}`).join(' ');
            assert.deepEqual(parseOptions(entry.options, line.split(' '), null, p), want, `/${p} ${line}`);
            lines++;
        }
    }
    assert.ok(lines > 1500, `${lines} lines`);
});
