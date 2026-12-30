import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';
import { fakePost } from './fixtures/fake-post.js';

/*
 * The filter that deletes rickrolls was written into the code for one server. It is a switch on the Link filter page now, off
 * until a server wants it, and the server that had it keeps it.
 */
const G = '100000000000000951';
let row;
const asked = [];
const saved = [];
const realExecute = pool.execute;
const realQuery = pool.query;
async function answer(sql, args = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/FROM link_policy_config/.test(q)) { asked.push(q); return [row ? [row] : []]; }
    if (/^INSERT INTO link_policy_config/.test(q)) { saved.push(args); row = { ...(row ?? { guild_id: G, enabled: 0 }), rickroll_enabled: args[1] }; return [{ affectedRows: 1 }]; }
    return /^SELECT/i.test(q) ? [[]] : [{ affectedRows: 1, insertId: 1 }];
}
pool.execute = answer;
pool.query = answer;
const { default: rickroll } = await import('../events/rickrollFilter.js');
const { setRickrolls, invalidate } = await import('../core/link-filter.js');
const { default: messageUpdate } = await import('../events/messageUpdate.js');
const { execute: command } = await import('../commands/tools/link-filter.js');
const { default: migration } = await import('../migrations/653_rickroll_switch.js');
after(async () => { pool.execute = realExecute; pool.query = realQuery; await pool.end().catch(() => {}); });
beforeEach(() => { row = { guild_id: G, enabled: 0, rickroll_enabled: 1 }; asked.length = 0; saved.length = 0; invalidate(G); });

const VIDEO = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const post = (content, options) => fakePost(G, { content, ...options });
async function removed(content, options) {
    const message = post(content, options);
    const said = await rickroll.execute(message);
    assert.equal(said, message.deleted);
    return message.deleted;
}

test('off until a server switches it on, also for a server that saved the page before', async () => {
    for (const settings of [null, { guild_id: G, enabled: 1 }, { guild_id: G, enabled: 1, rickroll_enabled: null }, { guild_id: G, enabled: 1, rickroll_enabled: 0 }]) {
        row = settings; invalidate(G);
        assert.equal(await removed(VIDEO), false);
    }
});

test('on: every form of the link, forwarded ones too, with the link filter off; no other link', async () => {
    for (const link of [VIDEO, 'look youtu.be/oHg5SJYRHA0?si=x', 'https://youtube.com/shorts/LLFhKaqnWwk', 'https://m.youtube.com/watch?app=desktop&v=dQw4w9WgXcQ&t=3']) assert.equal(await removed(link), true, link);
    for (const link of ['https://youtu.be/aaaaaaaaaaa', 'https://youtu.be/dQw4w9WgXcQx', 'never gonna give you up', 'https://example.com/dQw4w9WgXcQ']) assert.equal(await removed(link), false, link);
    const forwarded = post('');
    forwarded.messageSnapshots = new Collection([['1', { content: VIDEO }]]);
    assert.equal(await rickroll.execute(forwarded), true);
});

test('a message without the video reads no settings', async () => {
    await removed('https://youtu.be/aaaaaaaaaaa and hello');
    assert.equal(asked.length, 0);
});

test('the reply names the member without pinging anybody', async () => {
    const message = post(VIDEO, { name: '@everyone' });
    await rickroll.execute(message);
    assert.match(message.channel.sent[0].content, /@.?everyone/);
    assert.deepEqual(message.channel.sent[0].allowedMentions, { parse: [] });
});

test('an edit that brings one in is removed; one that was there before is not judged again', async () => {
    const edited = (before) => {
        const message = post(`${VIDEO} hi`);
        message.editedTimestamp = Date.now();
        return { message, old: { ...message, content: before, editedTimestamp: null, partial: false } };
    };
    const added = edited('hi');
    await messageUpdate.execute(added.old, added.message);
    assert.equal(added.message.deleted, true);
    const kept = edited(VIDEO);
    await messageUpdate.execute(kept.old, kept.message);
    assert.equal(kept.message.deleted, false);
});

test('the switch: the page and /link-filter rickrolls save the same setting, and it counts at once', async () => {
    row = null; invalidate(G);
    assert.equal(await removed(VIDEO), false);
    await setRickrolls(G, true);
    assert.equal(await removed(VIDEO), true);
    const said = [];
    await command({ guildId: G, options: { getSubcommandGroup: () => null, getSubcommand: () => 'rickrolls', getBoolean: () => false }, reply: async (p) => { said.push(p.content); } });
    assert.match(said[0], /left alone/);
    assert.equal(await removed(VIDEO), false);
    assert.deepEqual(saved, [[G, 1], [G, 0]]);
    assert.match(fs.readFileSync(new URL('../dashboard/server.js', import.meta.url), 'utf8'), /setRickrolls\(guildId, !!req\.body\.rickroll\)/);
});

test('the server that has it keeps it; the code names no server, and a later choice survives a second run', async () => {
    let column = false;
    const ran = [];
    const db = { query: async (sql, args) => {
        if (/information_schema/.test(sql)) return [column ? [{ 1: 1 }] : []];
        ran.push([sql.replace(/\s+/g, ' ').trim(), args]);
        if (/ADD COLUMN/.test(sql)) column = true;
        return [{}];
    } };
    await migration.up(db);
    await migration.up(db);
    assert.deepEqual(ran.map(([q]) => q.split(' ')[0]), ['ALTER', 'INSERT', 'INSERT']);
    assert.match(ran[0][0], /rickroll_enabled TINYINT\(1\) DEFAULT NULL/);
    assert.match(ran[1][0], /WHERE SHA2\(guild_id, 256\) = \? ON DUPLICATE KEY UPDATE rickroll_enabled = COALESCE\(link_policy_config\.rickroll_enabled, 1\)/);
    assert.match(ran[1][1][0], /^[0-9a-f]{64}$/);
    for (const f of ['../events/rickrollFilter.js', '../migrations/653_rickroll_switch.js']) assert.doesNotMatch(fs.readFileSync(new URL(f, import.meta.url), 'utf8'), /\d{17,20}/, f);
});
