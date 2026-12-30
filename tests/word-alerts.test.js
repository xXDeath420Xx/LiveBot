import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import words from '../commands/community/words.js';
import { _reset, alertMessage, followWord, forgetMember, noteWords, unfollow } from '../core/word-alerts.js';
import { buildIndex, findWords, LIST_MAX, whyNot, wordKey } from '../core/word-alerts-logic.js';
import { handleWordAlertStop } from '../interactions/buttons/word_alert.js';
import { _setDb } from '../core/feature-config.js';
import { featureForCommand, FEATURE_SPECS } from '../core/feature-config-spec.js';
import { buildDeployJson } from '../core/command-mounts.js';
import { buildShortcutJson, namesFor } from '../core/guild-shortcuts.js';
import settings from '../commands/tools/settings.js';
import { up } from '../migrations/730_word_alerts.js';
import { isMessageLoggingOptedOut } from '../core/privacy-settings.js';

/* MKT-27: a member follows words and gets a private message when somebody writes one, in channels they can read. */

const G = '100000000000000001', FOOD = '300000000000000001', STAFF = '300000000000000002', VENT = '300000000000000003';
const ANA = '400000000000000001', BO = '400000000000000002', CY = '400000000000000003';

const find = (text, ...followed) => findWords(buildIndex(followed.map((w, i) => ({ id: i + 1, user_id: ANA, word: wordKey(w) }))), text);

test('a word is found whatever its capitals and punctuation, and only as a whole word', () => {
    assert.deepEqual(find('Who wants PIZZA?', 'pizza'), ['pizza']);
    assert.deepEqual(find('pizzeria', 'pizza'), []);
    assert.deepEqual(new Set(find('at 4:20! Node JS, C++ and c#.', '4:20', 'node.js', 'C++', 'C#', 'c')), new Set(['4 20', 'node js', 'c++', 'c#']));
    assert.deepEqual(find('Movie\nnight tomorrow', 'movie night', 'night movie'), ['movie night']);
    assert.deepEqual(find('I ❤️ this 👍🏽', '❤', '👍'), ['❤', '👍']);
    assert.deepEqual(find('今日ピザを食べた', 'ピザ', '寿司'), ['ピザ'], 'languages without spaces');
});

test('links, mentions, emoji names and code are not words somebody wrote', () => {
    assert.deepEqual(find('https://pizza.example/pizza <:pizza:123456789012345678> <@400000000000000001> `pizza` ```js\npizza\n```', 'pizza', 'js', '400000000000000001'), []);
    assert.equal(wordKey('https://a.example'), '');
});

test('what can be followed: Discord\'s own limits and no other', () => {
    assert.equal(whyNot(wordKey('!!!'), []), 'empty');
    assert.equal(whyNot('x'.repeat(101), []), 'long');
    assert.equal(whyNot('pizza', ['pizza']), 'already');
    const many = Array.from({ length: 500 }, (_, i) => `w${i}`);
    assert.equal(whyNot('one more', many), null, 'five hundred words are fine');
    const full = Array.from({ length: 40 }, (_, i) => String(i).padStart(100, 'x'));
    assert.equal(whyNot('y'.repeat(100), full), 'full');
    assert.ok(full.join(', ').length <= LIST_MAX);
});

/** Let the clock run until `work` is over. */
async function ticking(t, work) {
    let over = false;
    void work.then(() => { over = true; });
    for (let i = 0; i < 4000 && !over; i++) { await new Promise((r) => { setImmediate(r); }); t.mock.timers.tick(500); }
    await work;
}

let day = 1_800_000_000_000;
/** A server with its database, members and channels, and everything that is sent to somebody. */
async function world(t, { on = 1, leftOut = [], optedOut = [], sees = {}, closed = [] } = {}) {
    _reset();
    const w = { rows: [], sent: [], queries: [], gone: new Set(), /** Staff save the feature's page. */ staffSave: (now) => { ({ on = on, leftOut = leftOut } = now); _setDb({ execute: run }); } };
    let id = 0;
    const run = async (sql, p = []) => {
        w.queries.push(sql);
        if (/FROM guild_feature_config/.test(sql)) return [[{ guild_id: G, config: JSON.stringify({ enabled: on, ignored_channels: leftOut }) }]];
        if (/INSERT IGNORE INTO word_alerts/.test(sql)) { w.rows.push({ id: ++id, guild_id: p[0], user_id: p[1], word: p[2] }); return [{ affectedRows: 1 }]; }
        if (/DELETE FROM word_alerts WHERE guild_id/.test(sql)) { const n = w.rows.length; w.rows = w.rows.filter((r) => !(r.guild_id === p[0] && r.user_id === p[1])); return [{ affectedRows: n - w.rows.length }]; }
        if (/DELETE FROM word_alerts WHERE user_id/.test(sql)) { w.rows = w.rows.filter((r) => !(r.user_id === p[0] && p[1].includes(r.id))); return [{}]; }
        if (/FROM word_alerts WHERE user_id/.test(sql)) return [w.rows.filter((r) => r.user_id === p[0] && (!p[1] || r.guild_id === p[1])).sort((a, b) => (a.word < b.word ? -1 : 1))];
        if (/FROM word_alerts WHERE guild_id/.test(sql)) return [w.rows.filter((r) => r.guild_id === p[0])];
        if (/user_privacy_settings/.test(sql)) return [optedOut.map((user_id) => ({ user_id }))];
        return [[]];
    };
    const real = [pool.execute, pool.query];
    pool.execute = run; pool.query = run; _setDb({ execute: run });
    t.after(() => { [pool.execute, pool.query] = real; _setDb(null); });
    const user = (uid) => ({ id: uid, send: async (m) => { if (closed.includes(uid)) throw Object.assign(new Error('closed'), { code: 50007 }); w.sent.push([uid, m]); } });
    const guild = { id: G, name: 'Maple Hollow', members: { fetch: async (uid) => { if (w.gone.has(uid)) throw Object.assign(new Error('Unknown Member'), { code: 10007 }); const u = user(uid); return { id: uid, user: u, send: u.send }; } } };
    const can = (cid, uid) => ({ has: (flag) => (flag === PermissionFlagsBits.ViewChannel || flag === PermissionFlagsBits.ReadMessageHistory) && !(sees[cid] && !sees[cid].includes(uid)) });
    const deleted = new Set();
    const channel = (cid, extra = {}) => ({ id: cid, type: 0, permissionsFor: (m) => can(cid, m.id), messages: { fetch: async ({ message }) => { if (deleted.has(message)) throw Object.assign(new Error('Unknown Message'), { code: 10008 }); return {}; } }, ...extra });
    const channels = new Map([FOOD, STAFF, VENT].map((c) => [c, channel(c)]));
    guild.channels = { cache: channels, fetch: async (c) => channels.get(c) };
    let n = 0;
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: (day += 86_400_000) });
    await isMessageLoggingOptedOut('0');   // who opted out is read every few minutes, in the background
    await new Promise((r) => { setImmediate(r); });
    Object.assign(w, {
        guild, user,
        follow: (uid, text) => followWord({ guild, user: user(uid), text }),
        /** Somebody writes; resolves when everybody who should hear it has. `later`: how long after the last message. */
        write: async (authorId, content, { in: cid = FOOD, later = 0, removed = false, name = 'Bo' } = {}) => {
            t.mock.timers.tick(later);
            const mid = `50000000000000${String(++n).padStart(4, '0')}`;
            const before = w.sent.length;
            const done = noteWords({ guild, channel: channels.get(cid), id: mid, content, authorId, name });
            if (removed) deleted.add(mid);
            let over = false;
            void done.then(() => { over = true; });
            for (let i = 0; i < 20 || (!over && i < 2000); i++) { await new Promise((r) => { setImmediate(r); }); t.mock.timers.tick(500); }
            await done;
            return w.sent.slice(before).map(([uid, m]) => [uid, m.content.split('\n')[0]]);
        },
    });
    return w;
}

test('whoever follows a word hears who wrote it, where, with a link and how to stop, and not the message itself', async (t) => {
    const w = await world(t);
    assert.deepEqual(await w.follow(ANA, 'Pizza'), { ok: true, word: 'pizza' });
    assert.match(w.sent[0][1].content, /When somebody writes a word you follow in \*\*Maple Hollow\*\*/, 'the first word is announced');
    await w.follow(ANA, 'movie night');
    assert.equal(w.sent.length, 1);
    assert.deepEqual(await w.write(BO, 'Pizza at my place, then movie night. Secret: 1234'), [[ANA, `Bo wrote **pizza** and **movie night** in <#${FOOD}>, Maple Hollow.`]]);
    const { content, components, allowedMentions } = w.sent.at(-1)[1];
    assert.doesNotMatch(JSON.stringify(w.sent.at(-1)), /Secret|my place/);
    assert.match(content, /Stop with the button, with \/words in the server, or on <https:\/\/.+\/settings\/tools>/);
    assert.match(components[0].toJSON().components[0].url, new RegExp(`/channels/${G}/${FOOD}/\\d+$`));
    assert.deepEqual(allowedMentions, { parse: [] });
    assert.ok(w.queries.every((q) => !/INSERT/.test(q) || /INTO word_alerts/.test(q)), 'nothing of the message is stored');
});

test('not for one\'s own message, not from people who opted out of message logging, not from a channel staff left out', async (t) => {
    const w = await world(t, { optedOut: [CY], leftOut: [VENT] });
    await w.follow(ANA, 'pizza');
    assert.deepEqual(await w.write(ANA, 'pizza'), []);
    assert.deepEqual(await w.write(CY, 'pizza', { later: 6 * 60_000 }), []);
    assert.deepEqual(await w.write(BO, 'pizza', { in: VENT }), []);
    assert.equal((await w.write(BO, 'pizza')).length, 1);
});

test('only channels the member can read at that moment, and only while they are in the server', async (t) => {
    const w = await world(t, { sees: { [STAFF]: [BO] } });
    await w.follow(ANA, 'pizza');
    await w.follow(BO, 'pizza');
    assert.deepEqual((await w.write(CY, 'pizza', { in: STAFF })).map(([u]) => u), [BO]);
    w.gone.add(ANA);
    assert.deepEqual((await w.write(CY, 'pizza')).map(([u]) => u), [BO]);
    assert.deepEqual(w.rows.map((r) => r.user_id), [BO], 'the list of somebody who left is gone');
});

test('once in five minutes for a word in a channel, and not while they write there themselves', async (t) => {
    const w = await world(t);
    await w.follow(ANA, 'pizza');
    await w.follow(ANA, 'pasta');
    assert.equal((await w.write(BO, 'pizza')).length, 1);
    assert.equal((await w.write(BO, 'pizza again')).length, 0);
    assert.deepEqual(await w.write(BO, 'pizza and pasta'), [[ANA, `Bo wrote **pasta** in <#${FOOD}>, Maple Hollow.`]], 'another word is news');
    assert.equal((await w.write(BO, 'pizza', { in: STAFF })).length, 1, 'and another channel');
    assert.equal((await w.write(BO, 'pizza', { later: 5 * 60_000 })).length, 1);
    await w.write(ANA, 'I am here', { later: 6 * 60_000 });
    assert.equal((await w.write(BO, 'pizza')).length, 0);
    assert.equal((await w.write(BO, 'pizza', { later: 5 * 60_000 })).length, 1);
});

test('a message that is taken away again says nothing', async (t) => {
    const w = await world(t);
    await w.follow(ANA, 'pizza');
    assert.deepEqual(await w.write(BO, 'pizza http scam', { removed: true }), []);
});

test('a message that was taken away does not use up the word, also when both came within seconds', async (t) => {
    const w = await world(t);
    await w.follow(ANA, 'pizza');
    await w.write(CY, 'pizza http scam', { removed: true });
    assert.equal((await w.write(BO, 'who wants pizza', { later: 30_000 })).length, 1);
    const channel = w.guild.channels.cache.get(STAFF), real = channel.messages.fetch;
    channel.messages.fetch = async (o) => { if (o.message === '1') throw Object.assign(new Error('Unknown Message'), { code: 10008 }); return real(o); };
    const both = Promise.all(['1', '2'].map((id) => noteWords({ guild: w.guild, channel, id, content: 'pizza', authorId: BO, name: 'Bo' })));
    await ticking(t, both);
    assert.match(w.sent.at(-1)[1].components[0].toJSON().components[0].url, /\/2$/, 'the one that stayed is told');
});

test('a word the writer took out again before the alert is not told', async (t) => {
    const w = await world(t);
    await w.follow(ANA, 'pizza'); await w.follow(ANA, 'pasta');
    const { messages } = w.guild.channels.cache.get(FOOD);
    messages.fetch = async ({ message }) => ({ id: message, content: 'I meant noodles' });
    assert.deepEqual(await w.write(BO, 'pizza'), []);
    messages.fetch = async ({ message }) => ({ id: message, content: 'pasta, sorry' });
    assert.deepEqual(await w.write(BO, 'pizza or pasta'), [[ANA, `Bo wrote **pasta** in <#${FOOD}>, Maple Hollow.`]]);
});

test('one message a minute, with what came since the last one in it; somebody with very many words keeps nobody waiting', async (t) => {
    const w = await world(t);
    for (const word of ['pizza', 'pasta', 'soup']) await w.follow(ANA, word);
    await w.write(BO, 'pizza');
    const channel = w.guild.channels.cache.get(FOOD), say = (id, content, authorId = BO) => noteWords({ guild: w.guild, channel, id, content, authorId, name: 'Bo' });
    const at = Date.now();
    await ticking(t, Promise.all([say('71', 'pasta'), say('72', 'soup'), say('73', 'soup again')]));
    const { content, components } = w.sent.at(-1)[1];
    assert.equal(w.sent.length, 3, 'the welcome, the first alert and one for the rest');
    assert.ok(Date.now() - at > 45_000);
    assert.match(content, new RegExp(`^New in Maple Hollow:\\n- Bo wrote \\*\\*pasta\\*\\* in <#${FOOD}>: \\S+/71\\n- Bo wrote \\*\\*soup\\*\\* in <#${FOOD}>: \\S+/72\\n-# You follow these words`));
    assert.deepEqual(components[0].toJSON().components.map((c) => c.label), ['Stop following these words']);
    const pressed = [];
    await handleWordAlertStop({ customId: components[0].toJSON().components[0].custom_id, user: { id: ANA }, message: { content, components: [] }, update: async (p) => { pressed.push(p); } });
    assert.match(pressed[0].content, /\/72\n-# You no longer follow \*\*pasta\*\* and \*\*soup\*\* there\.$/, 'the way to the messages stays');

    const words = Array.from({ length: 400 }, (_, i) => `w${i}`);
    for (const word of words) await w.follow(ANA, word);
    await w.follow(CY, 'pizza');
    const before = w.sent.length, start = Date.now(), real = w.guild.members.fetch;
    // Discord takes about one private message a second for one person.
    w.guild.members.fetch = async (uid) => { const m = await real(uid); return uid === ANA ? { ...m, send: async (x) => { await new Promise((r) => { setTimeout(r, 1000); }); w.sent.push([uid, x]); } } : m; };
    let heard = 0;
    const all = [...words.map((word, i) => say(`9${i}`, word)), say('8', 'pizza').then(() => { heard = Date.now() - start; })];
    await ticking(t, Promise.all(all));
    assert.equal(w.sent.slice(before).filter(([uid]) => uid === CY).length, 1);
    assert.ok(heard > 0 && heard < 15_000, `after ${heard} ms`);
    const alerts = w.sent.slice(before).filter(([uid]) => uid === ANA);
    assert.ok(alerts.length <= 5 && alerts.every(([, m]) => m.content.length <= 2000 && m.content.split('\n- ').length <= 11), 'not one message for each word');
});

test('off until staff switch it on: nobody can follow a word, and nothing is looked for', async (t) => {
    const w = await world(t, { on: 0 });
    w.rows.push({ id: 9, guild_id: G, user_id: ANA, word: 'pizza' });
    assert.deepEqual(await w.follow(ANA, 'pasta'), { ok: false, problem: 'off' });
    assert.deepEqual(await w.write(BO, 'pizza'), []);
    assert.equal(FEATURE_SPECS['word-alerts'].fields[0].default, false);
    assert.equal(featureForCommand('words', 'words:add').feature, 'word-alerts');
    assert.equal(featureForCommand('words', 'words:remove'), null, 'one can always see and remove one\'s own words');
});

test('closed direct messages: said when the first word is added, and later left alone for an hour', async (t) => {
    const closed = [ANA];
    const w = await world(t, { closed });
    assert.deepEqual(await w.follow(ANA, 'pizza'), { ok: false, problem: 'unreachable' });
    assert.equal(w.rows.length, 0);
    closed.length = 0;
    await w.follow(ANA, 'pizza');
    closed.push(ANA);
    assert.deepEqual(await w.write(BO, 'pizza'), []);
    closed.length = 0;
    assert.deepEqual(await w.write(BO, 'pizza', { later: 10 * 60_000 }), []);
    assert.equal((await w.write(BO, 'pizza', { later: 60 * 60_000 })).length, 1);
});

test('the button stops the words of the alert, for the person who pressed it only', async (t) => {
    const w = await world(t);
    await w.follow(ANA, 'pizza'); await w.follow(ANA, 'pasta'); await w.follow(BO, 'pizza');
    await w.write(CY, 'pizza pasta');
    const { components } = w.sent.findLast(([u]) => u === ANA)[1];
    const [link, stop] = components[0].toJSON().components;
    const pressed = [];
    const press = (userId) => handleWordAlertStop({ customId: stop.custom_id, user: { id: userId }, message: { components: [{ components: [link, stop] }] }, update: async (p) => { pressed.push(p); }, reply: async (p) => { pressed.push(p); } });
    await press(BO);
    assert.equal(w.rows.length, 3, 'somebody else\'s rows stay');
    await press(ANA);
    assert.match(pressed[1].content, /You no longer follow \*\*pasta\*\* and \*\*pizza\*\* there/);
    assert.deepEqual(pressed[1].components[0].toJSON().components.map((c) => c.label), ['Open the message']);
    assert.deepEqual(w.rows.map((r) => r.user_id), [BO]);
    const ids = alertMessage({ guild: w.guild, news: [{ channelId: FOOD, id: '1', name: '[a](https://bad.example)', words: Array.from({ length: 40 }, (_, i) => ({ word: `w${i}`, id: 100_000 + i })) }] });
    assert.ok(ids.components[0].toJSON().components[1].custom_id.length <= 100);
    assert.doesNotMatch(ids.content, /(?<!\\)\[a\]\(/, 'a name is not a link');
});

test('/words: add, list, remove and clear, seen by the member only', async (t) => {
    const w = await world(t);
    const run = async (sub, word) => {
        const said = [];
        let hidden = false;
        await words.execute({ guild: w.guild, guildId: G, user: w.user(ANA), options: { getSubcommand: () => sub, getString: () => word },
            deferReply: async (p) => { hidden = p.flags === 64; }, editReply: async (p) => { said.push({ ...p, flags: hidden ? 64 : 0 }); }, reply: async (p) => { said.push(p); } });
        assert.equal(said[0].flags, 64);
        return said[0].content ?? said[0].embeds[0].data.description;
    };
    assert.match(await run('list'), /You follow no words here/);
    assert.match(await run('add', 'Pizza!'), /You follow \*\*pizza\*\* here now/);
    await run('add', 'movie night');
    assert.match(await run('add', 'pizza'), /already/);
    assert.equal(await run('list'), 'movie night, pizza');
    const choices = [];
    await words.autocomplete({ guildId: G, user: { id: ANA }, options: { getFocused: () => 'piz' }, respond: async (c) => { choices.push(...c); } });
    assert.deepEqual(choices, [{ name: 'pizza', value: 'pizza' }]);
    assert.match(await run('remove', 'PIZZA'), /no longer follow \*\*pizza\*\*/);
    assert.match(await run('remove', 'pizza'), /do not follow that word/);
    assert.match(await run('clear'), /follow no words here any more/);
    assert.equal(w.rows.length, 0);
});

test('what waits for the next message is told only while it is still wanted', async (t) => {
    /** pizza was told just now, pasta waits for the next minute; then something changes. */
    const waiting = async (change) => {
        const w = await world(t);
        await w.follow(ANA, 'pizza'); await w.follow(ANA, 'pasta');
        await w.write(BO, 'pizza');
        const waits = w.write(BO, 'pasta', { later: 5_000 });
        for (let i = 0; i < 4; i++) await new Promise((r) => { setImmediate(r); });
        await change(w);
        const answer = await waits;
        t.mock.timers.reset();
        return { w, answer };
    };
    assert.equal((await waiting(() => {})).answer.length, 1, 'nothing changed');
    assert.deepEqual((await waiting(() => unfollow(ANA, { guildId: G }))).answer, [], 'they stopped following');
    assert.deepEqual((await waiting((w) => w.staffSave({ on: 0 }))).answer, [], 'staff turned word alerts off');
    assert.deepEqual((await waiting((w) => w.staffSave({ leftOut: [FOOD] }))).answer, [], 'staff left the channel out');
    const { w } = await waiting(async (s) => { await unfollow(ANA, { guildId: G }); await s.follow(ANA, 'pasta'); });
    assert.equal(w.sent.at(-1)[1].components[0].toJSON().components[1].custom_id, `wordalert:${w.rows[0].id}`, 'stopped and followed again: the button removes the row of now');
});

test('leaving the server takes the list along, and the lists of others stay', async (t) => {
    const w = await world(t);
    await w.follow(ANA, 'pizza'); await w.follow(BO, 'pizza');
    await forgetMember(G, ANA);
    assert.deepEqual((await w.write(CY, 'pizza')).map(([u]) => u), [BO], 'and the change counts at once');
    await unfollow(BO, { guildId: G });
    assert.deepEqual(await w.write(CY, 'pizza', { later: 6 * 60_000 }), []);
});

test('the command takes no place in the global list, and /words comes with the switch', () => {
    const top = buildDeployJson([settings, words]);
    assert.deepEqual(top.map((c) => c.name), ['settings']);
    assert.deepEqual(top[0].options.find((o) => o.name === 'words').options.map((o) => o.name), ['add', 'remove', 'list', 'clear']);
    assert.ok(!namesFor(G, new Map()).includes('words'));
    const names = namesFor(G, new Map([[G, new Set(['word_alerts'])]]));
    assert.ok(buildShortcutJson(top, names).some((c) => c.name === 'words'));
});

test('the migration can run twice', async () => {
    const ran = [];
    for (let i = 0; i < 2; i++) await up({ query: async (sql) => { ran.push(sql); } });
    assert.ok(ran.every((s) => /CREATE TABLE IF NOT EXISTS word_alerts/.test(s)));
});

test('a voice room somebody sees but may not enter: Discord does not let them read its chat, so no alert', async (t) => {
    const w = await world(t);
    const room = w.guild.channels.cache.get(VENT);
    room.type = 2;   // a voice channel; the stand-in grants View Channel and Read Message History, not Connect
    await w.follow(ANA, 'pizza');
    assert.deepEqual(await w.write(BO, 'pizza', { in: VENT }), []);
});
