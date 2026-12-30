import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Collection } from 'discord.js';
import { world, place, G, ROOM, ANA, BEN, RED } from './fixtures/log-world.js';

/*
 * "Command Used" said Command "/qotd", Options "post: undefined". It names the whole command as one types it now, with its
 * options in words, and never what somebody wrote. Slash commands, typed ones and what /run starts read the same.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);   // some command modules read it when they load; not a real key
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { buildIndex, listCommandPaths, optionDefs, runUniversalCommand } = await import('../core/universal-commands.js');
const { logSlashUse, commandName, optionsInWords } = await import('../core/command-log.js');
const { optionText, describeOptions, commandOf, NOT_SHOWN } = await import('../core/command-words.js');
const { messageShim } = await import('../commands/tools/run.js');
const { applyMount } = await import('../core/command-mounts.js');

const commands = new Collection();
for (const folder of fs.readdirSync(path.join(root, 'commands'))) {
    const dir = path.join(root, 'commands', folder);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
        const c = (await import(`file://${path.join(dir, f)}`)).default;
        if (c?.data && c.execute) commands.set(c.data.name, c);
    }
}
buildIndex({ commands });

const T = { text: 3, whole: 4, yesno: 5, user: 6, channel: 7, role: 8, number: 10, file: 11 };

/** A slash command as discord.js hands it over: /name [group] [sub] with these options. */
function slash(w, [name, ...words], filled = []) {
    let data = filled;
    for (const [i, word] of [...words].reverse().entries()) data = [{ name: word, type: i === 0 ? 1 : 2, options: data }];
    const [group, sub] = words.length === 2 ? words : [null, words[0] ?? null];
    const options = { data, _group: group, _subcommand: sub, _hoistedOptions: filled, getSubcommandGroup: () => group, getSubcommand: () => sub };
    const interaction = {
        commandName: name, options, guild: w.guild, guildId: G, client: Object.assign(w.client, { commands, managersReady: true, cooldowns: new Collection() }),
        channel: w.guild.channels.cache.get(ROOM), channelId: ROOM, user: w.client.users.cache.get(ANA), member: w.guild.members.cache.get(ANA),
        isChatInputCommand: () => true,
    };
    return interaction;
}
/** The card and the row, which come a moment after the command has started. `none`: there is nothing to wait for. */
async function used(w, { none = false } = {}) {
    for (let i = 0; i < 500 && (none ? i < 4 : !w.said.length || !w.rows.length); i++) await new Promise((resolve) => { setTimeout(resolve, 10); });
    const [card] = w.cards();
    return { command: card?.fields.Command, options: card?.fields.Options, row: w.rows.at(-1), cards: w.said.length, rows: w.rows.length };
}

test('the whole command, and what was picked for it', async () => {
    const w = world();
    logSlashUse(slash(w, ['qotd', 'post'], [{ name: 'channel', type: T.channel, value: ROOM, channel: { id: ROOM, name: 'off-topic' } }]));
    const { command, options, row } = await used(w);
    assert.equal(command, '`/qotd post`');
    assert.equal(options, `channel: ${place(ROOM, 'room')}`);
    assert.equal(row.action, '/qotd post');
    assert.deepEqual(row.metadata, { options: [{ name: 'channel', says: '#off-topic' }] });
    assert.equal(row.user_id, ANA);
    assert.deepEqual(describeOptions(row.action, row.metadata.options), ['channel: #off-topic'], 'and the Action log says the same');
});

test('groups, choices by their name, on and off, members and roles', async () => {
    const w = world();
    logSlashUse(slash(w, ['qotd', 'setup', 'channel'], [
        { name: 'channel', type: T.channel, value: ROOM, channel: { id: ROOM, name: 'off-topic' } }, { name: 'schedule', type: T.text, value: 'weekly' },
        { name: 'days', type: T.text, value: 'mon,thu' }, { name: 'time', type: T.text, value: '09:00' }]));
    const { command, options } = await used(w);
    assert.equal(command, '`/qotd setup channel`');
    assert.deepEqual(options.split('\n'), [`channel: ${place(ROOM, 'room')}`, 'schedule: Weekly', 'days: mon,thu', 'time: 09:00']);

    const said = (defs, given) => optionsInWords('test path', defs, given).map((o) => `${o.name}: ${o.says ?? NOT_SHOWN}`);
    assert.deepEqual(said([], [
        { name: 'member', type: T.user, value: BEN, user: w.client.users.cache.get(BEN), member: { displayName: 'Benny' } }, { name: 'role', type: T.role, value: RED, role: { id: RED, name: 'Red' } },
        { name: 'enabled', type: T.yesno, value: false }, { name: 'amount', type: T.whole, value: 25 }, { name: 'file', type: T.file, value: '9' }]),
    ['member: Benny', 'role: @Red', 'enabled: off', 'amount: 25', 'file: a file']);
});

test('a command Discord shows inside another is named as one types it', async () => {
    const w = world();
    const moved = slash(w, ['moderation', 'namefilter', 'add'], [{ name: 'pattern', type: T.text, value: 'my secret' }]);
    applyMount(moved);
    assert.equal(moved.commandName, 'namefilter', 'inside the bot it has its own name');
    logSlashUse(moved);
    const { command, options, row } = await used(w);
    assert.equal(command, '`/moderation namefilter add`');
    assert.equal(options, `pattern: ${NOT_SHOWN}`);
    assert.ok(!JSON.stringify([row, w.said.map((m) => m.embeds)]).includes('secret'));
});

test('a command without options has no empty line for them', async () => {
    const w = world();
    logSlashUse(slash(w, ['level']));
    const { command, options, row } = await used(w);
    assert.equal(command, '`/level`');
    assert.equal(options, undefined);
    assert.deepEqual(row.metadata, { options: [] });
});

test('no text a member writes is ever repeated, whatever the command', () => {
    const written = ['call me at 555 0100 tonight', 'https://example.com/?token=abc123', 'hunter2 is the password'];
    let free = 0;
    for (const { path: p } of listCommandPaths()) {
        for (const def of optionDefs(p)) {
            if (def.type !== T.text || def.choices?.length || def.autocomplete) continue;
            free++;
            for (const text of written) assert.equal(optionText(def, text), null, `/${p} ${def.name}: ${text}`);
        }
    }
    assert.ok(free > 400, `${free} text options checked`);
    assert.equal(optionText({ name: 'title', type: 3, autocomplete: true }, `${'long '.repeat(20)}text that was written, not picked`), null);
});

test('the few texts that can hold nothing personal are shown', () => {
    const says = (name, value) => optionText({ name, type: T.text }, value);
    assert.deepEqual([says('color', '#5865F2'), says('color', 'Blue'), says('duration', '2h 30m'), says('time', '09:00'), says('message-id', '100000000000000001'), says('emoji', '🎉'), says('emoji', '<:wave:100000000000000001>')],
        ['#5865F2', 'Blue', '2h 30m', '09:00', '100000000000000001', '🎉', '<:wave:100000000000000001>']);
    assert.deepEqual([says('duration', 'until he says sorry'), says('message-id', 'my secret'), says('emoji', 'hello'), says('days', 'whenever Ben is away')], [null, null, null, null]);
});

test('commands about somebody\'s own affairs are named without options', async () => {
    for (const [words, filled] of [
        [['engage', 'birthday', 'set'], [{ name: 'month', type: T.whole, value: 4 }, { name: 'day', type: T.whole, value: 1 }, { name: 'year', type: T.whole, value: 1990 }]],
        [['notes', 'remind', 'list'], [{ name: 'page', type: T.whole, value: 1 }]],
        [['proxy', 'front', 'switch'], [{ name: 'members', type: T.text, value: 'somebody' }]],
        // Picked from a list, but from their own: staff may not see which words somebody follows.
        [['words', 'remove'], [{ name: 'word', type: T.text, value: 'pizza' }]],
    ]) {
        const w = world();
        logSlashUse(slash(w, words, filled));
        const { options, row } = await used(w);
        assert.equal(options, undefined, words.join(' '));
        assert.deepEqual(row.metadata, { options: [] });
    }
});

test('what is posted without a name leaves no trace of who wrote it', async () => {
    const w = world();
    logSlashUse(slash(w, ['fun', 'confess']));
    logSlashUse(slash(w, ['engage', 'suggest', 'submit'], [{ name: 'suggestion', type: T.text, value: 'more pizza' }, { name: 'anonymous', type: T.yesno, value: true }]));
    assert.deepEqual(await used(w, { none: true }), { command: undefined, options: undefined, row: undefined, cards: 0, rows: 0 });
    logSlashUse(slash(w, ['engage', 'suggest', 'submit'], [{ name: 'suggestion', type: T.text, value: 'more pizza' }]));
    const { command, options } = await used(w);
    assert.equal(command, '`/engage suggest submit`');
    assert.equal(options, `suggestion: ${NOT_SHOWN}`);
});

// ── typed as a message, and through /run ──────────────────────────────────────────────

/** A typed command in a made-up server, or the same started by /run. `ran` is what the command was given. */
async function typed(text, { run = false } = {}) {
    const ran = [];
    const command = {
        category: 'games', cooldown: 0, execute: async (ctx) => { ran.push(ctx.options.getUser('member')?.id ?? null); },
        data: { name: 'tree', toJSON: () => ({ name: 'tree', description: 'Tree', options: [{ type: 1, name: 'gift', description: 'Give', options: [
            { type: T.user, name: 'member', description: 'Who', required: true }, { type: T.whole, name: 'amount', description: 'How many' }, { type: T.text, name: 'note', description: 'A note' }] }] }) },
    };
    const w = world();
    const client = Object.assign(w.client, { commands: new Collection([['tree', command]]), managersReady: true, cooldowns: new Collection() });
    buildIndex(client);
    const words = text.split(' ');
    const ana = w.client.users.cache.get(ANA);
    const channel = w.guild.channels.cache.get(ROOM);
    const message = run
        ? messageShim({ id: '1', user: ana, member: w.guild.members.cache.get(ANA), guild: w.guild, guildId: G, channel, channelId: ROOM, client, createdTimestamp: 0, editReply: async () => ({}), followUp: async () => ({}) }, text)
        : {
            id: '1', content: `!${text}`, author: ana, member: w.guild.members.cache.get(ANA), guild: w.guild, guildId: G, channel, channelId: ROOM, client, createdTimestamp: 0,
            mentions: { users: new Map([[BEN, w.client.users.cache.get(BEN)]]), channels: new Map(), roles: new Map() }, attachments: new Collection(), reply: async () => ({}),
        };
    try {
        assert.equal(await runUniversalCommand(message, words, run ? '/' : '!', run ? { textOnly: true } : {}), true);
        return { ...(await used(w)), ran };
    } finally { buildIndex({ commands }); }
}

test('a typed command and one started with /run read like a slash command', async () => {
    const text = `tree gift <@${BEN}> 3 with love from me`;
    const [chat, run] = [await typed(text), await typed(text, { run: true })];
    for (const one of [chat, run]) {
        assert.deepEqual(one.ran, [BEN], 'it ran');
        assert.equal(one.command, '`/tree gift`');
        assert.deepEqual(one.row.metadata, { options: [{ name: 'member', says: 'ben' }, { name: 'amount', says: '3' }, { name: 'note', hidden: true }] });
        assert.match(one.options, /^member: \[ben\]\(.+\)\namount: 3\nnote: not shown here$/);
        assert.equal(one.cards, 1);
        assert.equal(one.rows, 1);
    }
});

test('/run itself is not logged: what it starts is', async () => {
    const w = world();
    logSlashUse(slash(w, ['run'], [{ name: 'command', type: T.text, value: 'pokemon catch' }]));
    assert.equal((await used(w, { none: true })).cards, 0);
});

test('a slash command through the event itself: one card, one row, and the command does not wait for them', async () => {
    const w = world();
    const { default: event } = await import('../events/interactionCreate.js');
    const order = [];
    const ping = commands.get('ping');
    const execute = ping.execute;
    ping.execute = async () => { order.push(`ran with ${w.said.length} cards and ${w.rows.length} rows written`); };
    try {
        const i = slash(w, ['ping']);
        await event.execute(Object.assign(i, {
            isUserContextMenuCommand: () => false, isMessageContextMenuCommand: () => false, isAutocomplete: () => false, isRepliable: () => true, inGuild: () => true,
            reply: async (m) => { order.push(m); }, editReply: async (m) => { order.push(m); }, followUp: async (m) => { order.push(m); }, locale: 'en-US', id: '1', createdTimestamp: Date.now(), type: 2,
        }));
    } finally { ping.execute = execute; }
    const { command, cards, rows } = await used(w);
    assert.deepEqual(order, ['ran with 0 cards and 0 rows written']);
    assert.equal(command, `\`${commandName('ping')}\``);
    assert.deepEqual([cards, rows], [1, 1]);
});

test('rows from before are read as well as they can be, without what somebody wrote', () => {
    assert.equal(commandOf('/qotd', [{ name: 'post' }]), '/qotd post');
    assert.equal(commandOf('/level', []), '/level');
    assert.equal(commandOf('/ban', [{ name: 'member', value: BEN }]), '/ban');
    assert.deepEqual(describeOptions('/qotd', [{ name: 'post' }]), []);
    assert.deepEqual(describeOptions('/imagine', [{ name: 'prompt', value: 'a secret garden' }, { name: 'private', value: true }]), [`prompt: ${NOT_SHOWN}`, 'private: on']);
    assert.deepEqual(describeOptions('/ban', [{ name: 'member', value: BEN }, { name: 'delete_days', value: 1 }]), [`member: ${BEN}`, 'delete_days: 1']);
    assert.deepEqual(describeOptions('/x', undefined), []);
});

test('migration 787: the log forgets who confessed and what was typed, and a second run changes nothing', async () => {
    const { up } = await import('../migrations/787_command_log_privacy.js');
    const row = (id, action, options) => ({ id, event_type: 'COMMAND_USAGE', action, metadata: JSON.stringify({ options }) });
    let rows = [
        row(1, '/fun', [{ name: 'confess' }]), row(2, '/fun', [{ name: 'joke' }]), row(3, '/imagine', [{ name: 'prompt', value: 'a secret garden' }, { name: 'steps', value: 4 }]),
        row(4, '/ban', [{ name: 'member', value: BEN }]), row(5, '/qotd post', [{ name: 'channel', says: '#off-topic' }]), { ...row(6, '/x', []), metadata: '{"options":[{"value":"broken' },
    ];
    const written = [];
    const db = {
        async query(sql, params) {
            if (/^DELETE/.test(sql)) { rows = rows.filter((r) => !(r.action === '/fun' && /"name":"confess"/.test(r.metadata))); return [{}]; }
            if (/^UPDATE/.test(sql)) { rows.find((r) => r.id === params[1]).metadata = params[0]; written.push(params[1]); return [{}]; }
            return [rows.filter((r) => r.metadata.includes('"value":"'))];
        },
    };
    await up(db);
    assert.deepEqual(rows.map((r) => r.id), [2, 3, 4, 5, 6]);
    assert.deepEqual(JSON.parse(rows[1].metadata), { options: [{ name: 'prompt', hidden: true }, { name: 'steps', value: 4 }] });
    assert.deepEqual(JSON.parse(rows[2].metadata), { options: [{ name: 'member', value: BEN }] }, 'an id is no text');
    assert.deepEqual(written, [3]);
    await up(db);
    assert.deepEqual(written, [3]);
});
