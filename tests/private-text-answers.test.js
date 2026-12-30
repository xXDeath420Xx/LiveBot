import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Collection } from 'discord.js';

/*
 * An answer that holds a password, a sign-in link or somebody's own data was private in the / menu. Typed as a message
 * (or started with /run, whose own answer is public) it was posted in the channel: the Windrose server password, the
 * Ko-fi webhook address, a "private" AI picture, a whole privacy export when the member's DMs were closed.
 * These go by DM now, and with closed DMs they are not shown at all (core/command-registration.js PRIVATE_TEXT_PATHS).
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);   // some command modules read it when they load; not a real key
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pool = (await import('../utils/db.js')).default;
const { PRIVATE_TEXT_PATHS, PRIVATE_TEXT_COMMANDS, PRIVATE_TEXT_OPTIONS, isPrivateTextPath } = await import('../core/command-registration.js');
const { runUniversalCommand, buildIndex } = await import('../core/universal-commands.js');
const { MessageContextAdapter } = await import('../core/message-context-adapter.js');
const { messageShim } = await import('../commands/tools/run.js');
const windroseAgent = (await import('../dashboard/services/windrose-client.js')).default;

const USER = '100000000000000002';
const JOIN_WORD = 'open sesame';
const realExecute = pool.execute;
pool.execute = async (sql) => (/windrose_users/.test(sql) ? [[{ role: 'player' }], []] : [[], []]);
windroseAgent.status = async () => ({ ok: true, data: { world: { name: 'Test world' }, connectAddress: 'play.example.com:7777', connection: { useDirectConnection: true, passwordProtected: true } } });
windroseAgent.joinSecret = async () => ({ ok: true, data: { password: JOIN_WORD } });
test.after(() => { pool.execute = realExecute; });

const textOf = (p) => JSON.stringify(typeof p === 'string' ? p : { content: p.content, embeds: (p.embeds || []).map((e) => (e.toJSON ? e.toJSON() : e)), files: (p.files || []).length });

/** A typed message, or the stand-in /run builds, with everything the channel and the DMs were sent. */
function fakes(client, content, { dmOpen = true } = {}) {
    const channel = [];
    const dms = [];
    const sent = { id: 'r', edit: async (p) => { channel.push(textOf(p)); return sent; }, delete: async () => {} };
    const author = {
        id: USER, username: 'tester', bot: false, displayName: 'Tester', displayAvatarURL: () => 'https://example.com/a.png',
        send: async (p) => { if (!dmOpen) throw new Error('Cannot send messages to this user'); dms.push(textOf(p)); return { id: 'dm', delete: async () => { dms.push('deleted'); } }; },
    };
    const message = {
        id: '1', client, guild: null, guildId: '100000000000000001', channelId: 'C', member: null, author, content, createdTimestamp: 0,
        mentions: { users: new Map(), channels: new Map(), roles: new Map() }, attachments: new Map(),
        channel: { sendTyping: async () => {}, send: async (p) => { channel.push(textOf(p)); return sent; } },
        reply: async (p) => { channel.push(textOf(p)); return sent; },
    };
    return { channel, dms, message, author };
}

const load = async (rel) => (await import(`../commands/${rel}`)).default;
const clientWith = (...mods) => {
    const client = { commands: new Collection(mods.map((m) => [m.data.name, m])), managersReady: true, user: { id: 'BOT' }, users: { cache: new Map() } };
    buildIndex(client);
    return client;
};

test('/windrose join typed as a message: the password goes to the member, never into the channel', async () => {
    const client = clientWith(await load('games/windrose.js'));
    const f = fakes(client, '/windrose join');
    assert.equal(await runUniversalCommand(f.message, ['windrose', 'join'], '/'), true);
    assert.equal(f.dms.length, 1);
    assert.match(f.dms[0], new RegExp(JOIN_WORD));
    assert.doesNotMatch(f.channel.join('\n'), new RegExp(JOIN_WORD));
    assert.match(f.channel.join('\n'), /by DM/);
});

test('with DMs closed the password is not shown at all', async () => {
    const client = clientWith(await load('games/windrose.js'));
    const f = fakes(client, '/windrose join', { dmOpen: false });
    await runUniversalCommand(f.message, ['windrose', 'join'], '/');
    assert.doesNotMatch(f.channel.join('\n'), new RegExp(JOIN_WORD));
    assert.match(f.channel.join('\n'), /Allow DMs/);
});

test('started with /run (its answer is public) the password goes by DM as well', async () => {
    const client = clientWith(await load('games/windrose.js'));
    const f = fakes(client, '');
    const shown = [];
    const shim = messageShim({
        id: '9', user: f.author, member: null, guild: null, guildId: '100000000000000001', channelId: 'C', client, createdTimestamp: 0,
        channel: f.message.channel,
        editReply: async (p) => { shown.push(textOf(p)); return { id: 'm' }; },
        followUp: async (p) => { shown.push(textOf(p)); return { id: 'n' }; },
        deleteReply: async () => {},
    }, 'windrose join');
    await runUniversalCommand(shim, ['windrose', 'join'], '/', { textOnly: true });
    assert.match(f.dms.join('\n'), new RegExp(JOIN_WORD));
    assert.doesNotMatch([...shown, ...f.channel].join('\n'), new RegExp(JOIN_WORD));
});

test('an AI picture goes by DM only when the member asked for a private one', async () => {
    const imagine = await load('fun/imagine.js');
    // The real command and options; only the picture itself is a stand-in.
    const command = { ...imagine, execute: async (ctx) => {
        await ctx.deferReply({ ephemeral: ctx.options.getBoolean('private') || false });
        await ctx.editReply({ content: 'PICTURE' });
    } };
    const client = clientWith(command);
    for (const [typed, isPrivate] of [['prompt:cat private:true', true], ['prompt:cat private:yes', true], ['prompt:cat private:false', false], ['a cat', false]]) {
        const text = `imagine generate ${typed}`;
        const f = fakes(client, `/${text}`);
        await runUniversalCommand(f.message, text.split(' '), '/');
        assert.equal(f.dms.some((d) => d.includes('PICTURE')), isPrivate, typed);
        assert.equal(f.channel.some((d) => d.includes('PICTURE')), !isPrivate, typed);
    }
});

test('!privacy export with closed DMs does not attach the file in the channel', async () => {
    const f = fakes({}, '!privacy export', { dmOpen: false });
    const ctx = new MessageContextAdapter(f.message, 'privacy', {}, { subcommand: 'export', privateDm: isPrivateTextPath('privacy export') });
    await ctx.deferReply({ ephemeral: true });
    await ctx.editReply({ content: 'here is the file (only you can see this message)', files: [{ name: 'data.json' }] });
    assert.doesNotMatch(f.channel.join('\n'), /only you can see|"files":1/);
});

test('deleting a private answer deletes the DM, not only the note in the channel', async () => {
    const f = fakes({}, '/tools generate password');
    const ctx = new MessageContextAdapter(f.message, 'tools', {}, { privateDm: true });
    await ctx.reply({ content: 'a password', ephemeral: true });
    await ctx.deleteReply();
    assert.equal(f.dms.at(-1), 'deleted');
});

test('every command that answers with a secret or with personal data is on the list, and every listed path exists', async () => {
    for (const p of ['windrose join', 'windrose rcon', 'kofi setup', 'kofi url', 'kofi link', 'spotify link', 'steam me', 'weather check location',
        'notes remind list', 'voice privacy status', 'privacy export', 'privacy status', 'proxy member list', 'proxy whois']) {
        assert.equal(isPrivateTextPath(p), true, p);
    }
    // Ordinary answers stay in the channel.
    for (const p of ['windrose status', 'kofi tiers', 'notes remind me', 'steam who', 'voice join', 'imagine generate', 'imagine config']) {
        assert.equal(isPrivateTextPath(p), false, p);
    }
    const names = new Map();   // command name -> every path of it
    for (const dir of fs.readdirSync(path.join(root, 'commands'))) {
        for (const file of fs.readdirSync(path.join(root, 'commands', dir)).filter((n) => n.endsWith('.js'))) {
            const rel = `${dir}/${file}`;
            const src = fs.readFileSync(path.join(root, 'commands', rel), 'utf8');
            const listed = [...PRIVATE_TEXT_PATHS, ...Object.keys(PRIVATE_TEXT_OPTIONS), ...PRIVATE_TEXT_COMMANDS].map((p) => p.split(' ')[0]);
            const m = /new SlashCommandBuilder\(\)\s*\.setName\(['"]([a-z0-9_-]+)['"]\)/.exec(src);
            if (!m || !listed.includes(m[1])) continue;
            const json = (await load(rel)).data.toJSON();
            const paths = new Set();
            for (const o of json.options ?? []) {
                if (o.type === 1) paths.add(`${json.name} ${o.name}`);
                if (o.type === 2) for (const s of o.options ?? []) paths.add(`${json.name} ${o.name} ${s.name}`);
            }
            names.set(json.name, paths);
        }
    }
    for (const p of [...PRIVATE_TEXT_PATHS, ...Object.keys(PRIVATE_TEXT_OPTIONS)]) assert.ok(names.get(p.split(' ')[0])?.has(p), `${p} is not a command path`);
    for (const c of PRIVATE_TEXT_COMMANDS) assert.ok(names.has(c), c);
});
