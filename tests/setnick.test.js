import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';

/*
 * /setnick (asked for on 29 December 2026): "Otto says" in place of "xX Kha0s Xx says" when messages are read aloud. The setting was
 * there since migration 253 as /voice reader my-name, typed only, and nobody had found it. No database and no Discord here.
 */
const G = '100000000000000790', ANA = '400000000000000001', BO = '400000000000000002';
const db = { people: new Map(), reader: {}, filter: null, writes: [] };
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql, p = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/FROM voice_reader_config/.test(q)) return [[{ guild_id: G, enabled: 1, ...db.reader }], []];
    if (/^SELECT voice, spoken_name/.test(q)) return [db.people.has(p[0]) ? [db.people.get(p[0])] : [], []];
    if (/^INSERT INTO voice_reader_user_voices \(user_id, spoken_name\)/.test(q)) { db.writes.push(p); db.people.set(p[0], { voice: null, ...db.people.get(p[0]), spoken_name: p[1] }); return [{ affectedRows: 1 }, []]; }
    if (/^DELETE FROM voice_reader_user_voices/.test(q)) { const r = db.people.get(p[0]); if (r && !r.voice && !r.spoken_name) db.people.delete(p[0]); return [{ affectedRows: 1 }, []]; }
    if (/FROM automod_rules WHERE guild_id = \? AND filter_type = 'word_filter'/.test(q)) return [db.filter && p[0] !== G ? [db.filter] : [], []];
    return [/^\s*(INSERT|UPDATE|DELETE)/i.test(q) ? { affectedRows: 1 } : [], []];
};
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { default: setnick } = await import('../commands/voice/setnick.js');
const { default: voice } = await import('../commands/voice/voice.js');
const names = await import('../core/spoken-names.js');
const reader = await import('../core/voice-reader-manager.js');
const { isSlashPath } = await import('../core/command-registration.js');
const { _internals } = await import('../core/universal-commands.js');

beforeEach(() => {
    db.people.clear(); db.reader = {}; db.filter = null; db.writes.length = 0;
    for (const id of [ANA, BO]) names.forgetReaderUser(id);
    reader.invalidateReaderConfig(G);
});

const member = (id, displayName) => ({ id, displayName, user: { id, username: displayName, globalName: null } });
const guild = { id: G, name: 'Maple Hollow', roles: { cache: new Collection() }, channels: { cache: new Collection() },
    members: { cache: new Collection([[ANA, member(ANA, 'xX_Kha0s_Xx')], [BO, member(BO, 'Bo')]]) } };
/** Runs the command as somebody in the server; returns what they read. */
async function run(command, options, { id = ANA, sub = null, group = null } = {}) {
    let reply;
    await command.execute({
        guild, guildId: G, user: { id, username: guild.members.cache.get(id).displayName }, member: guild.members.cache.get(id),
        options: { getString: (n) => options[n] ?? null, getBoolean: (n) => options[n] ?? null, getSubcommand: () => sub, getSubcommandGroup: () => group },
        reply: async (r) => { reply = r; },
    });
    assert.equal(reply.flags, 64, 'only the person sees it');
    assert.deepEqual(reply.allowedMentions, { parse: [] });
    return reply.content;
}
const post = (content, id = ANA) => ({ content, guild, author: { id, username: guild.members.cache.get(id).displayName }, member: guild.members.cache.get(id) });
const intro = (id = ANA) => reader.introFor(post('hello', id), 'ryan');

test('it is a command of its own in the menu of Discord, for everybody', () => {
    const json = setnick.data.toJSON();
    assert.equal(json.name, 'setnick');
    assert.ok(isSlashPath('setnick', '', setnick));
    assert.equal(json.default_member_permissions ?? null, null);
    assert.deepEqual(json.options.map((o) => [o.name, !!o.required]), [['name', true]]);
    for (const text of [json.description, ...json.options.map((o) => o.description)]) assert.ok(text.length <= 100 && !/!|—/.test(text), text);
});

test('"Otto says" from now on, in every server, and back again', async () => {
    const before = await intro();
    assert.match(before, /^x.* says$/i, 'the Discord name, as well as it can be said');
    assert.match(await run(setnick, { name: 'Otto' }), /it says "\*\*Otto\*\* says", in every server\.$/);
    assert.deepEqual(db.writes, [[ANA, 'Otto']]);
    assert.equal(await intro(), 'Otto says');
    assert.equal(await intro(BO), 'Bo says', 'nobody else is called that');
    assert.match(await run(voice, {}, { sub: 'my-name', group: 'reader' }), /The bot calls you \*\*Otto\*\*/);
    assert.match(await run(setnick, { name: 'reset' }), /your Discord name again/);
    assert.equal(await intro(), before);
    assert.equal(db.people.size, 0, 'nothing is kept');
    assert.match(await run(voice, {}, { sub: 'my-name', group: 'reader' }), /`\/setnick name:Otto`/, 'without a name of their own they read how to choose one');
});

test('the typed /voice reader my-name is the same setting', async () => {
    await run(voice, { name: 'Kay-oss' }, { sub: 'my-name', group: 'reader' });
    assert.equal(await intro(), 'Kay-oss says');
    assert.match(await run(voice, {}, { sub: 'my-name', group: 'reader' }), /\*\*Kay-oss\*\*/);
});

test('somebody a message mentions is called the same', async () => {
    await names.setUserSpokenName(ANA, 'Otto');
    const map = new Map([[ANA, await reader.chosenNameIn(G, ANA)]]);
    assert.equal(reader.speakableText(post(`hi <@${ANA}> and <@!${BO}>`, BO), { names: map }), 'hi Otto and Bo.');
    assert.match(reader.speakableText(post(`hi <@${ANA}>`, BO)), /^hi x/i, 'without the names: as before');
});

test('what can be a name', () => {
    assert.equal(names.cleanName('  Otto   von  B. '), 'Otto von B.');
    assert.equal(names.cleanName('**Otto** <@400000000000000001> `x`'), 'Otto x');
    assert.equal(names.cleanName('Zoë Müller-Ø'), 'Zoë Müller-Ø');
    assert.equal(names.cleanName('オットー'), 'オットー');
    assert.equal(names.cleanName('Otto\nsays: free nitro https://example.com/x'), 'Otto says: free nitro');
    for (const nothing of ['', '  ', '123', '!!!', '<@400000000000000001>', 'https://example.com', null, undefined]) assert.equal(names.cleanName(nothing), null, String(nothing));
    assert.equal([...names.cleanName('😀o'.repeat(40))].length, names.NAME_MAX, 'cut between letters, never inside one');
});

test('a name without a letter is refused, and nothing is saved', async () => {
    assert.match(await run(setnick, { name: '1234' }), /at least one letter/);
    assert.equal(db.writes.length, 0);
});

test('a server can have everybody called by their Discord name, and the person is told', async () => {
    await names.setUserSpokenName(ANA, 'Otto');
    db.reader = { chosen_names: 0 };
    reader.invalidateReaderConfig(G);
    assert.notEqual(await intro(), 'Otto says');
    assert.match(await run(setnick, { name: 'Otto' }), /called by their Discord name, so you hear it in other servers/);
    db.reader = { enabled: 0 };
    reader.invalidateReaderConfig(G);
    assert.match(await run(setnick, { name: 'Otto' }), /does not have messages read aloud at the moment/);
    // Before migration 790 the column is not there: the names go on being said.
    db.reader = {};
    reader.invalidateReaderConfig(G);
    assert.equal(await intro(), 'Otto says');
});

test('a word the server does not allow is no name there, also when it was chosen in another server', async () => {
    db.filter = { id: 7, is_enabled: 1, config: JSON.stringify({ words: ['badword'], allow: [] }) };
    const strict = '100000000000000791', there = { ...guild, id: strict };
    const say = async (name) => { let r; await setnick.execute({ guild: there, guildId: strict, user: { id: ANA, username: 'ana' }, member: guild.members.cache.get(ANA),
        options: { getString: () => name, getBoolean: () => null }, reply: async (x) => { r = x.content; } }); return r; };
    assert.match(await say('Mister Badword'), /a word this server does not allow/);
    assert.equal(db.writes.length, 0);
    assert.match(await say('Otto'), /^Saved/);
    await names.setUserSpokenName(ANA, 'Mister Badword');
    assert.equal(await reader.chosenNameIn(strict, ANA), null, 'the Discord name is said there');
    assert.equal(await reader.chosenNameIn(G, ANA), 'Mister Badword', 'a server without that word says it');
});

test('typed: everything after !setnick is the name', () => {
    const options = setnick.data.toJSON().options;
    const read = (text) => { const r = _internals.parseOptions(options, text.split(' '), null, 'setnick'); return r.args ?? r; };
    assert.equal(read('Otto').name, 'Otto');
    assert.equal(read('Otto von B.').name, 'Otto von B.');
});
