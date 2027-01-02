// A text that a command or a form shows to others passes the same word and link filters as a chat message (core/own-words.js), and every
// command and form with free text is in one of its lists. No database, no Discord.
import './fixtures/test-log-dir.js';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { FORMS, SHOWN, typedWordsRefused, wordsRefused } = await import('../core/own-words.js');
const { modalHandlers } = await import('../interactions/handlerRegistry.js');
const { messageShim } = await import('../commands/tools/run.js');

let wrote, server = 100000000000000000n;
const real = { execute: pool.execute, query: pool.query };
let words, links, invites, paused;
beforeEach(() => {
    wrote = []; words = ['badword']; links = true; invites = paused = false; server += 1n;   // settings are cached per server
    pool.execute = pool.query = async (sql, p) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        if (/^(INSERT|UPDATE|DELETE)/i.test(q)) { wrote.push([q, p]); return [{ affectedRows: 1, insertId: 5 }]; }
        if (/FROM automod_rules/.test(q) && /word_filter/.test(q)) return [words ? [{ id: 1, is_enabled: 1, config: JSON.stringify({ words }) }] : []];
        if (/FROM link_policy_config/.test(q)) return [links ? [{ guild_id: p[0], enabled: 1, blocked_action: 'delete', unknown_action: 'block' }] : []];
        if (/FROM link_policy_domains/.test(q)) return [[{ domain: 'bad-site.com', kind: 'deny' }]];
        if (/FROM invite_filter_config/.test(q)) return [invites ? [{ guild_id: p[0], enabled: 1, is_enabled: 1, action: 'delete', use_whitelist: 0 }] : []];
        if (/FROM guilds/.test(q)) return [[{ guild_id: p[0], enforcement_paused: paused ? 1 : 0, paused_until: null }]];
        return [[]];
    };
});
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const CHANNEL = '400000000000000001', ANN = '300000000000000011';
function press({ command = null, group = null, sub = null, options = {}, form = null, fields = {}, flags = [] }) {
    const id = String(server), said = [];
    const channel = { id: CHANNEL, guildId: id, isThread: () => false, parentId: null, send: async () => ({}) };
    const guild = { id, name: 'Test', ownerId: '1', channels: { cache: new Collection([[CHANNEL, channel]]) }, roles: { cache: new Collection() }, members: { cache: new Collection(), me: null, fetch: async () => null } };
    const user = { id: ANN, tag: 'x', username: 'x', send: async () => {}, displayAvatarURL: () => 'https://example.com/a.png' };
    const member = { id: ANN, guild, user, permissions: new PermissionsBitField(flags), roles: { cache: new Collection() } };
    const say = async (m) => { said.push(m); };
    return {
        said, id: '900000000000000001', guild, guildId: id, channel, channelId: CHANNEL, user, member, client: { user: { id: '9' }, users: { cache: new Collection() } }, createdTimestamp: Date.now(),
        commandName: command, customId: form, isModalSubmit: () => !!form, fields: { fields: new Collection(Object.entries(fields).map(([k, value]) => [k, { value }])) },
        options: { getSubcommandGroup: () => group, getSubcommand: () => sub, getString: (n) => options[n] ?? null },
        reply: say, editReply: say, followUp: async (m) => { said.push({ ...m, later: true }); }, deleteReply: async () => { said.push('(taken away)'); },
    };
}
const tag = (content, flags) => press({ command: 'engage', group: 'tags', sub: 'create', options: { name: 'x', content }, flags });
const cards = () => wrote.filter(([q]) => /INTO (phishing_detections|link_policy_decisions)/.test(q));

test('a filtered word or a blocked link in a tag is refused; only the person reads why, with their text; staff get the same entry as for a message', async () => {
    let i = tag('that is a badword');
    assert.equal(await wordsRefused(i), true);
    assert.equal(i.said[0].flags, 64);
    assert.match(i.said[0].content, /filters certain words.*Nothing was posted/s);
    assert.match(i.said[0].content, /that is a badword/, 'their own text comes back');
    await new Promise((r) => { setTimeout(r, 20); });
    assert.equal(cards().length, 1);
    assert.match(cards()[0][0], /word_filter/);

    i = tag('look at https://bad-site.com/x');
    assert.equal(await wordsRefused(i), true);
    assert.match(i.said[0].content, /does not allow the link/);
    assert.equal(cards().length, 2);
});

test('nothing changes for a clean text, for administrators, or in a server without a filter', async () => {
    assert.equal(await wordsRefused(tag('a nice text')), false);
    assert.equal(await wordsRefused(tag('that is a badword', [P.Administrator])), false);
    server += 1n; words = null; links = false;
    assert.equal(await wordsRefused(tag('that is a badword https://bad-site.com/x')), false);
    assert.deepEqual(wrote, []);
});

test('reports quote what somebody said, so they are left alone', async () => {
    assert.equal(await wordsRefused(press({ command: 'report-dm', options: { content: 'they wrote badword' } })), false);
    assert.equal(await wordsRefused(press({ form: 'dmreport:1', fields: { content: 'badword' } })), false);
    assert.equal(await wordsRefused(press({ form: 'formq_mod_1_2', fields: { a: 'badword' } })), false);
});

test('a confession is refused without a word to anybody else about who wrote it', async () => {
    for (const text of ['that is a badword', 'see https://bad-site.com/x']) {
        const i = press({ form: 'confession_modal', fields: { confession_text: text } });
        assert.equal(await wordsRefused(i), true, text);
        assert.equal(i.said[0].flags, 64);
    }
    assert.deepEqual(cards(), []);
});

test('the content warning a reviewer puts over a confession is read by members, so it passes the filters like any shown text', async () => {
    let i = press({ form: 'cfr:warn:12', fields: { warning: 'that is a badword' } });
    assert.equal(await wordsRefused(i), true);
    assert.equal(i.said[0].flags, 64);
    assert.match(i.said[0].content, /filters certain words.*Nothing was posted/s);
    i = press({ form: 'cfr:warn:12', fields: { warning: 'see https://bad-site.com/x' } });
    assert.equal(await wordsRefused(i), true);
    assert.match(i.said[0].content, /does not allow the link/);
    assert.equal(await wordsRefused(press({ form: 'cfr:warn:12', fields: { warning: 'self-harm' } })), false);
    assert.equal(await wordsRefused(press({ form: 'cfr:warn:12', fields: { warning: 'that is a badword' }, flags: [P.Administrator] })), false);
});

test('/run answers only the person, and a typed command is taken away like any other message', async () => {
    const i = press({});
    const shim = messageShim(i, 'engage tags create name:x content:badword');
    assert.equal(await typedWordsRefused(shim, 'engage tags create'), true);
    assert.equal(i.said[0], '(taken away)', 'the public "thinking" goes');
    assert.deepEqual([i.said[1].later, i.said[1].flags], [true, 64]);
    assert.equal(await typedWordsRefused(messageShim(press({}), 'engage report check vendor:badword'), 'engage report check'), false);

    let deleted = 0;
    const { guild, channel, member, client, user } = press({});
    const typed = { id: '1', guild, channel, member, client, author: user, content: '!cc run hi badword', attachments: new Collection(), embeds: [], delete: async () => { deleted++; } };
    assert.equal(await typedWordsRefused(typed, 'cc run'), true);
    assert.equal(deleted, 1);
});

const { default: Phishing } = await import('../core/phishing-detection-manager.js');

test('the filters answer before Discord gives up on the command (3 seconds), also when an invite cannot be looked up', async () => {
    words = null; links = false; invites = true;
    const i = tag('join us at discord.gg/slowone');
    let asked = 0;
    i.client.fetchInvite = () => { asked++; return new Promise(() => {}); };   // Discord does not answer
    i.guild.client = i.client;
    const from = Date.now();
    const refused = await wordsRefused(i);
    const took = Date.now() - from;
    assert.equal(asked, 1, 'the invite was looked up');
    assert.ok(took < 2500, `it took ${took} ms, refused: ${refused}`);
});

test('while protections are paused a listed link stays in the chat, so the command runs too', async () => {
    words = null; links = false; paused = true;
    const i = tag('look at https://bad-site.com/x');
    const manager = Object.create(Phishing.prototype);
    Object.defineProperty(manager, 'domainSet', { value: new Set(['bad-site.com']) });
    Object.assign(manager, { client: i.client, getConfig: async () => ({ enabled: 1, action: 'delete', log_detections: 0 }), isExemptChannel: () => false, isWhitelisted: () => false });
    i.client.phishingDetectionManager = manager;
    let left = true;
    await manager.checkMessage({ ...i, author: i.user, content: 'look at https://bad-site.com/x', attachments: new Collection(), delete: async () => { left = false; } });
    assert.equal(left, true, 'the same words as a chat message stay');
    assert.equal(await wordsRefused(i), false);
});

test('texts that are easily missed: a start time, a text whose language is asked, code', async () => {
    for (const [command, group, sub, options] of [['arcade', 'lfg', 'create', { game: 'x', time: 'badword' }], ['tools', 'translate', 'detect', { text: 'badword' }],
        ['tools', 'code', 'run', { code: 'badword' }]]) {
        assert.equal(await wordsRefused(press({ command, group, sub, options })), true, `${command} ${sub}`);
    }
});

test('every command and every form with free text is in a list, with a reason when it is left alone', async () => {
    const list = fs.readFileSync('tests/fixtures/own-words-alone.txt', 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
    const alone = new Set(list);
    const files = fs.readdirSync('commands', { recursive: true }).map(String).filter((f) => f.endsWith('.js'));
    const missing = [], known = new Set();
    for (const file of files) {
        const text = fs.readFileSync(path.join('commands', file), 'utf8');
        if (!/SlashCommandBuilder\(/.test(text)) continue;
        const command = (await import(pathToFileURL(path.resolve('commands', file)).href)).default;
        const json = command?.data?.toJSON?.();
        if (!json || (json.type && json.type !== 1)) continue;
        const walk = (node, name) => {
            for (const o of node.options || []) {
                if (o.type === 1 || o.type === 2) walk(o, `${name} ${o.name}`);
                if (o.type !== 3) continue;
                known.add(`${name} ${o.name}`);
                if (o.choices?.length) continue;   // picked; a suggestion is only that, Discord takes any other text as well
                if (!SHOWN[name]?.split(' ').includes(o.name) && !alone.has(`${name} ${o.name}`)) missing.push(`${name} ${o.name}`);
            }
        };
        walk(json, json.name);
    }
    assert.ok(known.size > 300, `${known.size} options read`);
    assert.deepEqual(missing, [], 'new free text: does the bot show it to others? SHOWN in core/own-words.js; if not, tests/fixtures/own-words-alone.txt');
    assert.deepEqual(Object.entries(SHOWN).flatMap(([name, list]) => list.split(' ').map((o) => `${name} ${o}`)).filter((o) => !known.has(o)), [], 'in SHOWN, but no such option');
    assert.deepEqual(list.filter((o) => !o.startsWith('form ') && (!known.has(o) || SHOWN[o.slice(0, o.lastIndexOf(' '))]?.split(' ').includes(o.split(' ').at(-1)))), [], 'left alone, but no such option or in SHOWN as well');

    // Forms: those of the registry, and those a command waits for itself
    const ids = new Set(Object.keys(modalHandlers));
    for (const dir of ['commands', 'core', 'handlers', 'events', 'interactions']) {
        for (const file of fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.js'))) {
            const text = fs.readFileSync(path.join(dir, file), 'utf8');
            for (const m of text.matchAll(/new ModalBuilder\(\)\s*\.setCustomId\(\s*(?:[^'`)]*\?\s*)?['`]([a-zA-Z_:-]+)/g)) ids.add(m[1]);
        }
    }
    const inForms = (id) => Object.keys(FORMS).some((f) => id.startsWith(f) || f.startsWith(id));
    const aloneForm = (id) => list.some((l) => l.startsWith('form ') && id.startsWith(l.slice(5)));
    assert.deepEqual([...ids].filter((id) => !inForms(id) && !aloneForm(id)), [], 'new form: FORMS in core/own-words.js, or tests/fixtures/own-words-alone.txt?');
});
