import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { PAGES } from '../core/manage-nav.js';
import { FEATURE_KEYS } from '../core/feature-config-spec.js';

/*
 * The Messages page editor (core/bot-message-editor.js, dashboard/routes/bot-message-editor.js,
 * partials/manage/bot-messages.ejs). DB-free: Discord, the database and the log are faked. What has to stay true:
 *   - a pasted link is read for discord.com, canary, ptb and discordapp.com, and refused when it is not a message link or
 *     belongs to another server
 *   - the text and embeds are held to Discord's limits before anything is sent
 *   - messages the bot rewrites itself are read-only, with the reason and a page to go to; the classification is read
 *     from the tables each feature stores its message id in, for THIS server only
 *   - only a message posted by THIS server's own bot (a custom bot where the server has one) can be loaded or edited,
 *     never a person's, another bot's or a webhook's, never one from another server's channel
 *   - an edit never pings anyone new, keeps attachments and buttons, is rate limited, and writes a log line
 *   - every route sits behind the guild-admin check
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const ed = await import('../core/bot-message-editor.js');
const { registerBotMessageEditorRoutes } = await import('../dashboard/routes/bot-message-editor.js');

const G = '100000000000000001';
const OTHER_G = '100000000000000002';
const CH = '200000000000000001';
const MSG = '300000000000000001';
const BOT = '400000000000000001';          // the server's own bot (a custom bot)
const DEFAULT_BOT = '400000000000000002';  // the default CertiFried bot, which does NOT serve this server
const PERSON = '500000000000000001';

/* ----------------------------------------------------------------------------------------------- fakes */

function fakeEmbed(data) { return { data: { type: 'rich', ...data }, toJSON() { return { ...this.data }; } }; }

function fakeMsg(o = {}) {
    const m = {
        id: o.id || MSG, channelId: o.channelId || CH,
        author: { id: o.author || BOT, username: o.username || 'Foxglove' },
        webhookId: o.webhookId || null,
        content: o.content ?? 'Welcome to the server',
        embeds: (o.embeds || []).map(fakeEmbed),
        attachments: new Map((o.attachments || []).map((n, i) => [String(i), { name: n, url: `https://cdn.discordapp.com/${n}`, size: 10 }])),
        components: o.components || [],
        flags: { has: (f) => (o.flags || []).includes(f) },
        type: o.type ?? 0,
        createdTimestamp: Date.parse('2026-11-30T10:00:00Z'), editedTimestamp: null,
        edits: [],
    };
    m.edit = async (payload) => { if (o.editError) throw o.editError; m.edits.push(payload); return m; };
    return m;
}

function fakeGuild({ messages = [], botId = BOT, id = G, channelGuild = id, fetchError = null } = {}) {
    const byId = new Map(messages.map(m => [m.id, m]));
    const channel = {
        id: CH, guildId: channelGuild, isTextBased: () => true,
        messages: {
            fetch: async (arg) => {
                if (fetchError) throw fetchError;
                if (typeof arg === 'string') {
                    const m = byId.get(arg);
                    if (!m) { const e = new Error('Unknown Message'); e.code = 10008; throw e; }
                    return m;
                }
                const all = [...byId.values()].filter(m => !arg.before || BigInt(m.id) < BigInt(arg.before));
                all.sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1));
                return new Map(all.slice(0, arg.limit).map(m => [m.id, m]));
            },
        },
    };
    const cache = new Map(channelGuild === id ? [[CH, channel]] : []);   // like discord.js: a server only finds its own channels
    return { id, client: { user: { id: botId } }, channels: { cache, fetch: async (ch) => cache.get(ch) ?? Promise.reject(Object.assign(new Error('not here'), { code: 'GuildChannelUnowned' })) }, _channel: channel };
}

const noLive = async () => new Map();

/* ----------------------------------------------------------------------------------------------- links */

test('message links: discord.com, canary, ptb and discordapp.com read; a link of any other shape does not', () => {
    const ok = `${G}/${CH}/${MSG}`;
    for (const host of ['discord.com', 'canary.discord.com', 'ptb.discord.com', 'discordapp.com']) {
        assert.deepEqual(ed.parseMessageLink(`https://${host}/channels/${ok}`), { guildId: G, channelId: CH, messageId: MSG }, host);
    }
    assert.deepEqual(ed.parseMessageLink(`  <https://discord.com/channels/${ok}>  `), { guildId: G, channelId: CH, messageId: MSG }, 'angle brackets and spaces');
    assert.deepEqual(ed.parseMessageLink(`https://discord.com/channels/${ok}/`), { guildId: G, channelId: CH, messageId: MSG }, 'trailing slash');
    assert.deepEqual(ed.parseMessageLink(`HTTPS://DISCORD.COM/channels/${ok}?x=1`), { guildId: G, channelId: CH, messageId: MSG }, 'case and query');
    for (const bad of [
        '', null, undefined, 'hello', MSG,
        `https://discord.com/channels/@me/${CH}/${MSG}`,           // a DM
        `https://discord.com/channels/${G}/${CH}`,                 // a channel link
        `https://discord.com/channels/${G}`,
        `https://discord.com.evil.example/channels/${ok}`,         // a look-alike host
        `https://evil.example/https://discord.com/channels/${ok}`,
        `https://notdiscord.com/channels/${ok}`,
        `ftp://discord.com/channels/${ok}`,
        `javascript:alert(1)//discord.com/channels/${ok}`,
        `https://discord.com/channels/${G}/${CH}/${MSG}/extra`,
        `https://discord.com/channels/abc/${CH}/${MSG}`,
        `https://discord.com/channels/${G}/${CH}/12`,              // not a snowflake
    ]) assert.equal(ed.parseMessageLink(bad), null, String(bad));
});

test('a pasted link must be for this server', () => {
    const link = (g) => `https://discord.com/channels/${g}/${CH}/${MSG}`;
    assert.deepEqual(ed.resolveMessageLink(link(G), G), { ok: true, channelId: CH, messageId: MSG });
    const other = ed.resolveMessageLink(link(OTHER_G), G);
    assert.equal(other.ok, false);
    assert.match(other.error, /different server/);
    assert.match(ed.resolveMessageLink('not a link', G).error, /not a Discord message link/);
    assert.match(ed.resolveMessageLink('   ', G).error, /Paste a message link/);
});

/* ----------------------------------------------------------------------------------------------- limits */

test('message text: 2000 characters fit, 2001 do not', () => {
    assert.equal(ed.validateEdit({ content: 'x'.repeat(2000) }).ok, true);
    const r = ed.validateEdit({ content: 'x'.repeat(2001) });
    assert.equal(r.ok, false);
    assert.match(r.errors[0], /at most 2000 characters \(it has 2001\)/);
    assert.equal(ed.validateEdit({ content: 5 }).ok, false);
    assert.equal(ed.validateEdit({ content: 'a', embeds: 'no' }).ok, false);
});

test('embed limits: title, description, footer, author, fields, count and the 6000 total', () => {
    const one = (e) => ed.validateEdit({ content: '', embeds: [e] });
    assert.equal(one({ title: 't'.repeat(256) }).ok, true);
    assert.match(one({ title: 't'.repeat(257) }).errors[0], /title can be at most 256/);
    assert.equal(one({ description: 'd'.repeat(4096) }).ok, true);
    assert.match(one({ description: 'd'.repeat(4097) }).errors[0], /description can be at most 4096/);
    assert.equal(one({ title: 'a', footer: { text: 'f'.repeat(2048) } }).ok, true);
    assert.match(one({ title: 'a', footer: { text: 'f'.repeat(2049) } }).errors[0], /footer can be at most 2048/);
    assert.match(one({ title: 'a', author: { name: 'n'.repeat(257) } }).errors[0], /author name can be at most 256/);
    const f = (n) => Array.from({ length: n }, (_, i) => ({ name: `n${i}`, value: `v${i}` }));
    assert.equal(one({ fields: f(25) }).ok, true);
    assert.match(one({ fields: f(26) }).errors.join(' '), /at most 25 fields/);
    assert.match(one({ fields: [{ name: 'n'.repeat(257), value: 'v' }] }).errors[0], /name can be at most 256/);
    assert.match(one({ fields: [{ name: 'n', value: 'v'.repeat(1025) }] }).errors[0], /value can be at most 1024/);
    assert.match(one({ fields: [{ name: 'n', value: '' }] }).errors[0], /needs both a name and a value/);
    // ten embeds fit, eleven do not
    const tiny = Array.from({ length: 10 }, (_, i) => ({ title: `e${i}` }));
    assert.equal(ed.validateEdit({ embeds: tiny }).ok, true);
    assert.match(ed.validateEdit({ embeds: [...tiny, { title: 'x' }] }).errors[0], /at most 10 embeds/);
    // 6000 across all embeds: 4096 + 1904 fits, one more does not
    const big = (n) => ed.validateEdit({ embeds: [{ description: 'a'.repeat(4096) }, { description: 'b'.repeat(n) }] });
    assert.equal(big(1904).ok, true);
    assert.match(big(1905).errors[0], /all the embed text together can be at most 6000/i);
    assert.equal(ed.embedLength({ title: 'ab', description: 'cd', footer: { text: 'e' }, author: { name: 'f' }, fields: [{ name: 'g', value: 'hi' }] }), 9);
});

test('embed values: colour, links, timestamp, empty embeds and stray keys', () => {
    const one = (e, attachments = []) => ed.validateEdit({ embeds: [e] }, { attachmentNames: attachments });
    assert.equal(one({ title: 'a', color: '#5865f2' }).embeds[0].color, 0x5865f2);
    assert.equal(one({ title: 'a', color: 255 }).embeds[0].color, 255);
    assert.equal(one({ title: 'a', color: '' }).embeds[0].color, undefined, 'no colour stays none');
    assert.match(one({ title: 'a', color: 'blue' }).errors[0], /hex code/);
    assert.match(one({ title: 'a', color: 0x1000000 }).errors[0], /hex code/);
    assert.equal(one({ title: 'a', image: { url: 'https://example.com/a.png' } }).ok, true);
    assert.match(one({ title: 'a', image: { url: 'javascript:alert(1)' } }).errors[0], /http/);
    assert.match(one({ title: 'a', url: 'ftp://x' }).errors[0], /title link/);
    assert.match(one({ title: 'a', thumbnail: { url: 'https://x.example/' + 'a'.repeat(2050) } }).errors[0], /2048/);
    // attachment:// only for a file the message really has
    assert.equal(one({ title: 'a', image: { url: 'attachment://card.png' } }, ['card.png']).ok, true);
    assert.match(one({ title: 'a', image: { url: 'attachment://other.png' } }, ['card.png']).errors[0], /attachment this message does not have/);
    assert.match(one({ title: 'a', timestamp: 'nope' }).errors[0], /timestamp/);
    assert.equal(one({ title: 'a', timestamp: '2026-11-30T10:00:00Z' }).embeds[0].timestamp, '2026-11-30T10:00:00.000Z');
    assert.match(one({}).errors[0], /is empty/);
    assert.match(one({ color: '#ffffff' }).errors[0], /is empty/, 'a colour alone is not an embed');
    // only editable keys survive: no video, provider, type or proxy urls
    const clean = one({ title: 'a', video: { url: 'https://v' }, provider: { name: 'x' }, type: 'video', image: { url: 'https://i.example/x.png', proxy_url: 'https://p', width: 3 } }).embeds[0];
    assert.deepEqual(Object.keys(clean).sort(), ['image', 'title']);
    assert.deepEqual(clean.image, { url: 'https://i.example/x.png' });
    // blank field rows are dropped, not errors
    assert.deepEqual(one({ title: 'a', fields: [{ name: '', value: '' }, { name: 'n', value: 'v', inline: true }] }).embeds[0].fields, [{ name: 'n', value: 'v', inline: true }]);
});

test('a message cannot end up with nothing in it, unless an attachment or buttons stay', () => {
    assert.match(ed.validateEdit({ content: '   ', embeds: [] }).errors[0], /needs some text, an embed or an attachment/);
    assert.equal(ed.validateEdit({ content: '', embeds: [] }, { keepsOtherContent: true }).ok, true);
    assert.equal(ed.validateEdit({ content: 'hi' }).ok, true);
    assert.equal(ed.validateEdit({ embeds: [{ title: 'x' }] }).ok, true);
});

/* ----------------------------------------------------------------------------------------------- live messages */

test('the live-message table: unique, safe identifiers, real pages, and a source for every feature that edits its message', () => {
    const keys = ed.LIVE_SOURCES.map(s => s.key);
    assert.equal(new Set(keys).size, keys.length, 'keys are unique');
    for (const s of ed.LIVE_SOURCES) {
        assert.match(s.table, /^[a-z][a-z0-9_]*$/, s.key);          // these go into SQL, so they must be plain identifiers
        assert.match(s.col, /^[a-z][a-z0-9_]*$/, s.key);
        assert.match(s.guildCol, /^[a-z][a-z0-9_]*$/, s.key);
        assert.ok(s.label && s.how, `${s.key} has a label and a reason`);
        assert.ok(['live', 'advisory'].includes(s.kind), s.key);
        assert.ok(!/!/.test(s.how + s.label), `${s.key}: no exclamation marks`);
    }
    const pages = new Set([...PAGES.map(p => p.page), ...FEATURE_KEYS]);
    for (const p of ed.LIVE_SOURCE_PAGES) assert.ok(pages.has(p), `${p} is a manage page`);
    assert.ok(ed.LIVE_SOURCE_PAGES.every(p => ed.pageTitleFor(p)), 'and each has a title for the link');
    // every one of these features keeps a message id and edits (or re-posts) that message
    for (const need of ['live_announcements', 'polls', 'giveaways', 'reaction_role_panels', 'ticket_panels', 'sticky_messages', 'starboard_messages',
        'suggestions', 'event_schedule_posts', 'holiday_countdown_pins', 'music_panels', 'twitch_teams', 'form_panels', 'verify_config']) {
        assert.ok(ed.LIVE_SOURCES.some(s => s.table === need), `${need} is classified`);
    }
    // each table and column is named in a migration, so a typo cannot hide a live message
    const migrations = fs.readdirSync(path.join(root, 'migrations')).filter(f => /\.(js|sql)$/.test(f)).map(f => read(`migrations/${f}`)).join('\n');
    const code = ['core', 'commands', 'jobs', 'handlers', 'events', 'interactions', 'utils', 'dashboard/routes'].flatMap(d => {
        const walk = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(`${dir}/${e.name}`) : /\.js$/.test(e.name) ? [`${dir}/${e.name}`] : []));
        return walk(d);
    }).map(read).join('\n');
    for (const s of ed.LIVE_SOURCES) {
        assert.ok(migrations.includes(s.table) || code.includes(s.table), `${s.table} exists somewhere`);
        assert.ok(migrations.includes(s.col) || code.includes(s.col), `${s.col} exists somewhere`);
    }
});

test('classifying messages reads each feature\'s table for this server only', async () => {
    const calls = [];
    const query = async (sql, params) => {
        calls.push({ sql, params });
        if (/FROM `polls`/.test(sql)) return [{ mid: MSG }];
        if (/FROM `custom_embeds`/.test(sql)) return [{ mid: MSG }, { mid: '300000000000000009' }];
        if (/FROM `giveaways`/.test(sql)) throw new Error('table missing');     // an unreadable table is skipped
        if (/FROM `steam_game_nights`/.test(sql)) return /title IS NOT NULL/.test(sql) ? [{ mid: '300000000000000010' }] : [{ mid: '300000000000000010' }, { mid: '300000000000000011' }];
        return [];
    };
    const nights = await ed.classifyMessages(G, ['300000000000000010', '300000000000000011'], { query });
    assert.deepEqual(['300000000000000010', '300000000000000011'].map((id) => [nights.get(id).key, nights.get(id).page]), [['event-card', 'event-reminders'], ['steam-night', 'steam-library']], 'an event and a game night share a table');
    calls.length = 0;
    const found = await ed.classifyMessages(G, [MSG, '300000000000000009', 'not-an-id', MSG], { query });
    assert.equal(found.get(MSG).key, 'poll', 'a live feature wins over an advisory one');
    assert.equal(found.get(MSG).kind, 'live');
    assert.equal(found.get(MSG).page, 'polls');
    assert.equal(found.get(MSG).pageTitle, PAGES.find(p => p.page === 'polls').title);
    assert.equal(found.get('300000000000000009').kind, 'advisory');
    assert.ok(calls.length >= ed.LIVE_SOURCES.length);
    for (const c of calls) {
        assert.equal(c.params[0], G, 'always scoped to this server');
        assert.deepEqual(c.params[1], [MSG, '300000000000000009'], 'only valid, de-duplicated ids');
        assert.match(c.sql, /WHERE `\w+` = \? AND `\w+` IN \(\?\)/);
    }
    assert.equal((await ed.classifyMessages(G, [], { query })).size, 0);
    assert.equal((await ed.classifyMessages(G, ['x'], { query })).size, 0);
});

test('messages as listed: editable, live, advisory, webhook, another author, new component layout, system', () => {
    const d = (m, live) => ed.describeMessage(m, { guildId: G, botId: BOT, live: live ? new Map([[m.id, live]]) : null });
    const plain = d(fakeMsg({ content: 'Hello   there\nfriend' }));
    assert.equal(plain.editable, true);
    assert.equal(plain.lock, null);
    assert.equal(plain.preview, 'Hello there friend');
    assert.equal(plain.url, `https://discord.com/channels/${G}/${CH}/${MSG}`);

    const live = d(fakeMsg(), { kind: 'live', key: 'poll', label: 'Poll', how: 'The bot updates its votes.', page: 'polls', pageTitle: 'Polls' });
    assert.equal(live.editable, false);
    assert.equal(live.lock.page, 'polls');
    const adv = d(fakeMsg(), { kind: 'advisory', key: 'custom-embed', label: 'Custom embed', how: 'Saved copy.', page: 'custom-embeds' });
    assert.equal(adv.editable, true);
    assert.equal(adv.lock.kind, 'advisory');

    const hook = d(fakeMsg({ author: '600000000000000001', webhookId: '600000000000000002' }));
    assert.equal(hook.editable, false);
    assert.match(hook.lock.how, /webhook/);
    const person = d(fakeMsg({ author: PERSON }));
    assert.equal(person.editable, false);
    assert.match(person.lock.how, /this server's bot/);
    const v2 = d(fakeMsg({ flags: ['IsComponentsV2'] }));
    assert.equal(v2.editable, false);
    assert.match(v2.lock.how, /newer layout/);
    assert.equal(d(fakeMsg({ type: 7 })).editable, false, 'a system message');
    assert.equal(d(fakeMsg({ type: 19 })).editable, true, 'a reply');
    assert.equal(d(fakeMsg({ type: 20 })).editable, true, 'a slash command reply');

    const rich = d(fakeMsg({ content: '', embeds: [{ title: 'Rules' }], attachments: ['a.png'], components: [{}] }));
    assert.equal(rich.preview, 'Rules');
    assert.deepEqual([rich.embedCount, rich.attachmentCount, rich.componentCount], [1, 1, 1]);
    assert.equal(d(fakeMsg({ content: '' })).preview, 'No text');
});

/* ----------------------------------------------------------------------------------------------- the actions */

test('loading a message: only the server\'s own bot\'s, only from this server', async () => {
    const mine = fakeMsg();
    const guild = fakeGuild({ messages: [mine, fakeMsg({ id: '300000000000000002', author: PERSON }), fakeMsg({ id: '300000000000000003', author: DEFAULT_BOT, username: 'CertiFried' }), fakeMsg({ id: '300000000000000004', author: '1', webhookId: '9' })] });
    assert.equal((await ed.loadMessage({ guild, channelId: CH, messageId: MSG })).ok, true);
    // the default bot posted in a server a custom bot serves: not this server's bot
    const def = await ed.loadMessage({ guild, channelId: CH, messageId: '300000000000000003' });
    assert.equal(def.ok, false);
    assert.equal(def.status, 403);
    assert.match(def.error, /not by this server's bot/);
    assert.equal((await ed.loadMessage({ guild, channelId: CH, messageId: '300000000000000002' })).status, 403);
    assert.match((await ed.loadMessage({ guild, channelId: CH, messageId: '300000000000000004' })).error, /webhook/);
    // the same server served by the default bot: now the default bot's message is the one that counts
    const defGuild = fakeGuild({ botId: DEFAULT_BOT, messages: [fakeMsg({ author: DEFAULT_BOT })] });
    assert.equal((await ed.loadMessage({ guild: defGuild, channelId: CH, messageId: MSG })).ok, true);
    // a channel of another server
    const foreign = fakeGuild({ messages: [mine], channelGuild: OTHER_G });
    const f = await ed.loadMessage({ guild: foreign, channelId: CH, messageId: MSG });
    assert.equal(f.status, 404);
    assert.match(f.error, /not in this server/);
    // gone, bad ids, bot not reachable
    assert.match((await ed.loadMessage({ guild, channelId: CH, messageId: '300000000000000099' })).error, /no longer exists/);
    assert.equal((await ed.loadMessage({ guild, channelId: 'x', messageId: MSG })).status, 400);
    assert.equal((await ed.loadMessage({ guild: { id: G, client: {} }, channelId: CH, messageId: MSG })).status, 503);
});

test('a channel list shows only the bot\'s own messages, with live ones marked, and continues with before', async () => {
    const msgs = [];
    for (let i = 1; i <= 120; i++) msgs.push(fakeMsg({ id: String(300000000000000000n + BigInt(i)), author: i % 3 === 0 ? BOT : PERSON, content: `m${i}` }));
    const guild = fakeGuild({ messages: msgs });
    const classify = async (_g, ids) => new Map(ids.filter(id => id.endsWith('3')).map(id => [id, { kind: 'live', key: 'poll', label: 'Poll', how: 'x', page: 'polls' }]));
    const first = await ed.listChannelMessages({ guild, channelId: CH, classify });
    assert.equal(first.ok, true);
    assert.equal(first.looked, 100);
    assert.ok(first.items.every(i => /^m\d+$/.test(i.preview)));
    assert.ok(first.items.every(i => Number(i.preview.slice(1)) % 3 === 0), 'only the bot\'s');
    assert.equal(first.items[0].preview, 'm120', 'newest first');
    assert.ok(first.items.some(i => i.lock?.kind === 'live') && first.items.some(i => !i.lock), 'live ones are marked');
    assert.equal(first.next, '300000000000000021', 'the oldest id looked at');
    const older = await ed.listChannelMessages({ guild, channelId: CH, before: first.next, classify });
    assert.equal(older.looked, 20);
    assert.equal(older.next, null, 'nothing older');
    assert.deepEqual(older.items.map(i => i.preview), ['m18', 'm15', 'm12', 'm9', 'm6', 'm3']);
    assert.equal((await ed.listChannelMessages({ guild, channelId: CH, before: 'x', classify })).status, 400);
    assert.equal((await ed.listChannelMessages({ guild: fakeGuild({ channelGuild: OTHER_G }), channelId: CH, classify })).status, 404);
});

test('saving an edit: text and embeds change, nothing pings, attachments and buttons are left alone', async () => {
    const msg = fakeMsg({ content: 'Old text', embeds: [{ title: 'Old', color: 0x5865f2 }], attachments: ['card.png'], components: [{}] });
    const guild = fakeGuild({ messages: [msg] });
    const r = await ed.editBotMessage({ guild, channelId: CH, messageId: MSG, userId: PERSON, classify: noLive,
        input: { content: 'New <@123456789012345678> @everyone', embeds: [{ title: 'New', color: '#00ff00', image: { url: 'attachment://card.png' } }] } });
    assert.equal(r.ok, true);
    assert.deepEqual(r.changed, { text: true, embeds: true });
    assert.equal(msg.edits.length, 1);
    const sent = msg.edits[0];
    assert.equal(sent.content, 'New <@123456789012345678> @everyone');
    assert.equal(sent.embeds[0].color, 0x00ff00);
    assert.deepEqual(sent.allowedMentions, { parse: [], users: [], roles: [], repliedUser: false }, 'nothing is allowed to ping');
    assert.ok(!('attachments' in sent) && !('components' in sent) && !('files' in sent), 'attachments and buttons are not touched');
    // saving the same thing again reports no change
    const same = fakeMsg({ content: 'Same', embeds: [{ title: 'T', description: 'D', color: 255, timestamp: '2026-11-30T10:00:00.000Z', footer: { text: 'f' } }] });
    const r2 = await ed.editBotMessage({ guild: fakeGuild({ messages: [same] }), channelId: CH, messageId: MSG, userId: PERSON, classify: noLive,
        input: { content: 'Same', embeds: [{ footer: { text: 'f' }, title: 'T', timestamp: '2026-11-30T10:00:00Z', description: 'D', color: '#0000ff' }] } });
    assert.deepEqual(r2.changed, { text: false, embeds: false });
    // removing the only embed on an attachment-only message is allowed
    const att = fakeMsg({ content: '', attachments: ['a.png'], embeds: [{ title: 'x' }] });
    const r3 = await ed.editBotMessage({ guild: fakeGuild({ messages: [att] }), channelId: CH, messageId: MSG, userId: PERSON, classify: noLive, input: { content: '', embeds: [] } });
    assert.equal(r3.ok, true);
    assert.deepEqual(att.edits[0].embeds, []);
});

test('an edit is refused, without touching Discord, when it is not allowed', async () => {
    const run = async (msgOpts, input, extra = {}) => {
        const msg = fakeMsg(msgOpts);
        const r = await ed.editBotMessage({ guild: fakeGuild({ messages: [msg] }), channelId: CH, messageId: MSG, userId: PERSON, classify: extra.classify || noLive, limiter: extra.limiter, input });
        return { r, msg };
    };
    // live: the bot rewrites it itself
    const live = await run({}, { content: 'x' }, { classify: async () => new Map([[MSG, { kind: 'live', key: 'poll', label: 'Poll', how: 'The bot updates its votes.', page: 'polls' }]]) });
    assert.equal(live.r.status, 409);
    assert.match(live.r.error, /updates its votes/);
    assert.equal(live.msg.edits.length, 0);
    // advisory is allowed
    const adv = await run({}, { content: 'x' }, { classify: async () => new Map([[MSG, { kind: 'advisory', key: 'custom-embed', label: 'Custom embed', how: 'Saved copy.', page: 'custom-embeds' }]]) });
    assert.equal(adv.r.ok, true);
    // components v2, other author
    assert.equal((await run({ flags: ['IsComponentsV2'] }, { content: 'x' })).r.status, 409);
    assert.equal((await run({ author: PERSON }, { content: 'x' })).r.status, 403);
    // over a limit, nothing left
    const long = await run({}, { content: 'x'.repeat(2001) });
    assert.equal(long.r.status, 400);
    assert.equal(long.msg.edits.length, 0);
    assert.equal((await run({}, { content: '' })).r.status, 400);
    assert.deepEqual((await run({}, { content: 'x'.repeat(2001), embeds: [{ title: 't'.repeat(300) }] })).r.errors.length, 2, 'every problem is listed');
    // rate limit
    const limiter = ed.createEditLimiter({ max: 1, gapMs: 0 });
    const first = await run({}, { content: 'a' }, { limiter });
    assert.equal(first.r.ok, true);
    const msg2 = fakeMsg({ id: '300000000000000008' });
    const second = await ed.editBotMessage({ guild: fakeGuild({ messages: [msg2] }), channelId: CH, messageId: '300000000000000008', userId: PERSON, classify: noLive, limiter, input: { content: 'b' } });
    assert.equal(second.status, 429);
    assert.ok(second.retryAfterMs > 0);
    assert.equal(msg2.edits.length, 0);
});

test('Discord\'s own errors come back as plain sentences', async () => {
    const e = (code, status, message = 'x') => Object.assign(new Error(message), { code, status });
    assert.match(ed.explainDiscordError(e(10008, 404)), /no longer exists/);
    assert.match(ed.explainDiscordError(e(50013, 403)), /permission/);
    assert.match(ed.explainDiscordError(e(50005, 403)), /another account/);
    assert.match(ed.explainDiscordError(e(30046, 400)), /older than an hour/);
    assert.match(ed.explainDiscordError(e(50035, 400, 'Invalid Form Body\nembeds[0].title: Must be 256 or fewer in length.')), /Discord rejected the edit: Invalid Form Body embeds\[0\]\.title/);
    assert.match(ed.explainDiscordError(Object.assign(new Error('rl'), { status: 429, timeToReset: 4200 })), /Try again in 5 seconds/);
    assert.match(ed.explainDiscordError(Object.assign(new Error('rl'), { name: 'RateLimitError' })), /Try again in a moment/);
    assert.match(ed.explainDiscordError(e(0, 503)), /problem handling the edit/);
    // surfaced through the edit
    const msg = fakeMsg({ editError: e(30046, 400) });
    const r = await ed.editBotMessage({ guild: fakeGuild({ messages: [msg] }), channelId: CH, messageId: MSG, userId: PERSON, classify: noLive, input: { content: 'x' } });
    assert.equal(r.ok, false);
    assert.equal(r.status, 502);
    assert.match(r.error, /older than an hour/);
    const rl = await ed.editBotMessage({ guild: fakeGuild({ messages: [fakeMsg({ editError: Object.assign(new Error('rl'), { status: 429, timeToReset: 2000 }) })] }), channelId: CH, messageId: MSG, userId: PERSON, classify: noLive, input: { content: 'x' } });
    assert.equal(rl.status, 429);
});

test('the edit limiter: a per-person cap, a gap per message, and the window slides', () => {
    let now = 1_000_000;
    const l = ed.createEditLimiter({ max: 3, windowMs: 60_000, gapMs: 2000, now: () => now });
    assert.equal(l.take(G, 'u1', 'm1').ok, true);
    const tooSoon = l.take(G, 'u1', 'm1');
    assert.equal(tooSoon.ok, false);
    assert.match(tooSoon.reason, /only just edited/);
    now += 2500;
    assert.equal(l.take(G, 'u1', 'm1').ok, true);
    assert.equal(l.take(G, 'u1', 'm2').ok, true);
    const capped = l.take(G, 'u1', 'm3');
    assert.equal(capped.ok, false);
    assert.match(capped.reason, /3 edits a minute/);
    assert.equal(l.take(G, 'u2', 'm3').ok, true, 'another person is not held back');
    assert.equal(l.take(OTHER_G, 'u1', 'm3').ok, true, 'nor the same person in another server');
    now += 61_000;
    assert.equal(l.take(G, 'u1', 'm3').ok, true, 'the window slid');
});

/* ----------------------------------------------------------------------------------------------- the routes */

async function withApp(deps, fn) {
    const app = express();
    app.use(express.json());
    const calls = { log: [], marked: [], admin: 0 };
    const guild = deps.guild;
    const checkAuth = (req, res, next) => (req.get('x-user') ? ((req.user = { id: req.get('x-user'), username: 'admin' }), next()) : res.status(401).json({ error: 'sign in' }));
    const checkGuildAdmin = (req, res, next) => { calls.admin++; if (req.get('x-admin') !== '1' || req.params.guildId !== G) return res.status(403).json({ error: 'no' }); req.guildObject = guild; next(); };
    registerBotMessageEditorRoutes(app, {
        checkAuth, checkGuildAdmin, classify: deps.classify || noLive,
        limiter: ed.createEditLimiter({ gapMs: 0 }),
        logEdit: async (e) => { calls.log.push(e); if (deps.logFails) throw new Error('log down'); },
        markEdited: async (g, m, u) => { calls.marked.push([g, m, u]); },
    });
    const server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, { admin = true, user = PERSON, body } = {}) => {
        const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}), ...(admin ? { 'x-admin': '1' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: await res.json().catch(() => ({})), headers: res.headers };
    };
    try { await fn({ call, calls }); } finally { await new Promise(r => server.close(r)); }
}

test('routes: every one needs a signed-in guild admin', async () => {
    const msg = fakeMsg();
    await withApp({ guild: fakeGuild({ messages: [msg] }) }, async ({ call, calls }) => {
        const base = `/manage/${G}/bot-messages`;
        const cases = [
            ['GET', `${base}/channel/${CH}`], ['GET', `${base}/find?link=x`], ['GET', `${base}/message/${CH}/${MSG}`],
            ['POST', `${base}/message/${CH}/${MSG}/edit`, { content: 'x' }],
        ];
        for (const [method, p, body] of cases) {
            assert.equal((await call(method, p, { admin: false, body })).status, 403, `${method} ${p} without the admin check`);
            assert.equal((await call(method, p, { user: null, admin: true, body })).status, 401, `${method} ${p} signed out`);
        }
        assert.equal(msg.edits.length, 0);
        assert.equal(calls.log.length, 0);
        assert.equal((await call('GET', `/manage/${OTHER_G}/bot-messages/channel/${CH}`)).status, 403, 'an admin of another server');
    });
});

test('routes: find by link, list a channel, load and edit', async () => {
    const msg = fakeMsg({ content: 'Rules are in #rules', embeds: [{ title: 'Rules' }] });
    const guild = fakeGuild({ messages: [msg, fakeMsg({ id: '300000000000000002', author: PERSON })] });
    await withApp({ guild }, async ({ call, calls }) => {
        const base = `/manage/${G}/bot-messages`;
        const link = (g, m = MSG) => encodeURIComponent(`https://discord.com/channels/${g}/${CH}/${m}`);
        const ok = await call('GET', `${base}/find?link=${link(G)}`);
        assert.equal(ok.status, 200);
        assert.equal(ok.body.view.content, 'Rules are in #rules');
        assert.equal(ok.body.view.embeds[0].title, 'Rules');
        assert.equal(ok.headers.get('cache-control'), 'private, no-store');
        const other = await call('GET', `${base}/find?link=${link(OTHER_G)}`);
        assert.equal(other.status, 400);
        assert.match(other.body.error, /different server/);
        assert.equal(other.body.ok, false);
        const person = await call('GET', `${base}/find?link=${link(G, '300000000000000002')}`);
        assert.equal(person.status, 403);
        assert.equal((await call('GET', `${base}/find?link=nope`)).status, 400);
        const list = await call('GET', `${base}/channel/${CH}`);
        assert.equal(list.body.items.length, 1);
        assert.equal(list.body.next, null);
        assert.equal((await call('GET', `${base}/message/${CH}/${MSG}`)).body.view.id, MSG);

        const edit = await call('POST', `${base}/message/${CH}/${MSG}/edit`, { body: { content: 'Fixed', embeds: [{ title: 'Rules', description: 'Read them' }] } });
        assert.equal(edit.status, 200);
        assert.deepEqual(edit.body.changed, { text: true, embeds: true });
        assert.equal(msg.edits[0].content, 'Fixed');
        assert.equal(calls.log.length, 1, 'the server log gets a line');
        assert.equal(calls.log[0].user.id, PERSON, 'naming who edited it');
        assert.equal(calls.log[0].channelId, CH);
        assert.deepEqual(calls.marked, [[G, MSG, PERSON]]);
        const bad = await call('POST', `${base}/message/${CH}/${MSG}/edit`, { body: { content: 'x'.repeat(2001) } });
        assert.equal(bad.status, 400);
        assert.equal(calls.log.length, 1, 'a refused edit is not logged');
    });
});

test('routes: a failing log line never turns a saved edit into an error', async () => {
    const msg = fakeMsg();
    await withApp({ guild: fakeGuild({ messages: [msg] }), logFails: true }, async ({ call, calls }) => {
        const r = await call('POST', `/manage/${G}/bot-messages/message/${CH}/${MSG}/edit`, { body: { content: 'Fixed' } });
        assert.equal(r.status, 200);
        assert.equal(r.body.ok, true);
        assert.equal(calls.log.length, 1);
    });
});

test('routes: a live message cannot be saved over, and a rate limit says when to retry', async () => {
    const msg = fakeMsg();
    const live = async () => new Map([[MSG, { kind: 'live', key: 'poll', label: 'Poll', how: 'The bot updates its votes.', page: 'polls', pageTitle: 'Polls' }]]);
    await withApp({ guild: fakeGuild({ messages: [msg] }), classify: live }, async ({ call }) => {
        const base = `/manage/${G}/bot-messages`;
        const view = await call('GET', `${base}/message/${CH}/${MSG}`);
        assert.equal(view.body.view.editable, false);
        assert.equal(view.body.view.lock.page, 'polls');
        const r = await call('POST', `${base}/message/${CH}/${MSG}/edit`, { body: { content: 'x' } });
        assert.equal(r.status, 409);
        assert.equal(msg.edits.length, 0);
    });
    const m2 = fakeMsg();
    const app = express();
    app.use(express.json());
    registerBotMessageEditorRoutes(app, {
        checkAuth: (req, _r, next) => { req.user = { id: PERSON }; next(); },
        checkGuildAdmin: (req, _r, next) => { req.guildObject = fakeGuild({ messages: [m2] }); next(); },
        classify: noLive, limiter: ed.createEditLimiter({ max: 1, gapMs: 0 }), logEdit: async () => {}, markEdited: async () => {},
    });
    const server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    try {
        const url = `http://127.0.0.1:${server.address().port}/manage/${G}/bot-messages/message/${CH}/${MSG}/edit`;
        const post = () => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'x' }) });
        assert.equal((await post()).status, 200);
        const second = await post();
        assert.equal(second.status, 429);
        assert.ok(Number(second.headers.get('retry-after')) >= 1);
    } finally { await new Promise(r => server.close(r)); }
});

test('the dashboard mounts the editor routes behind the admin check, and drops the old ones', () => {
    const server = read('dashboard/server.js');
    assert.match(server, /registerBotMessageEditorRoutes\(app, \{ checkAuth, checkGuildAdmin \}\)/);
    assert.doesNotMatch(server, /bot-message\/:id\/(content|edit)/, 'the old, recorded-row-only routes are gone');
    // the routes file never mounts anything without both checks
    const routes = read('dashboard/routes/bot-message-editor.js');
    const mounts = routes.match(/app\.(get|post)\(/g) || [];
    assert.equal(mounts.length, 4);
    assert.equal((routes.match(/checkAuth, checkGuildAdmin, async/g) || []).length, 4);
    // the dashboard's generic "settings changed" batch skips these routes: the editor writes its own, specific log line
    assert.match(server, /DASHBOARD_ACTION_SKIP = [^\n]*bot-messages/);
});

/* ----------------------------------------------------------------------------------------------- the page */

const views = path.join(root, 'dashboard/views');
const engine = createViewEngine({ viewsDir: views, cache: false });
function renderPartial(locals) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-r-'));
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/bot-messages'))}) %>`);
        return engine.renderFile(file, locals);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const row = (o = {}) => ({ id: 1, channel_id: CH, message_id: MSG, template_key: 'welcome.joined', feature: 'welcome', last_edited_at: null, created_at: '2026-11-30T10:00:00Z', lock: null, ...o });
const pageData = (o = {}) => ({ items: [row()], total: 1, features: [{ feature: 'welcome', n: 1 }], filter: '', q: '', page: 1, pages: 1, pageSize: 50, everything: 1, botName: 'Foxglove', botAvatar: 'https://cdn.example/a.png', ...o });
const locals = (o = {}) => ({
    guild: { id: G, name: 'Fixture' },
    channels: [{ id: CH, name: 'general', type: 0 }, { id: '200000000000000009', name: 'Lounge <b>', type: 2 }, { id: '200000000000000002', name: 'news', type: 5 }],
    roles: [{ id: '700000000000000001', name: 'Mods', hexColor: '#3366cc' }],
    data: pageData(),
    ...o,
});

test('the Messages page renders the three ways to find a message and the editor dialog', async () => {
    const html = await renderPartial(locals());
    assert.match(html, new RegExp(`id="bmPage" data-guild="${G}" data-bot-name="Foxglove" data-bot-avatar="https://cdn.example/a.png"`));
    for (const tab of ['recorded', 'channel', 'link']) {
        assert.match(html, new RegExp(`data-bm-tab="${tab}"`));
        assert.match(html, new RegExp(`data-bm-panel="${tab}"`));
    }
    assert.match(html, /role="tablist"/);
    assert.match(html, /id="bmChannel"/);
    assert.match(html, /<option value="200000000000000001">#general<\/option>/);
    assert.match(html, /<option value="200000000000000002">#news<\/option>/, 'announcement channels are offered');
    assert.doesNotMatch(html, /Lounge/, 'voice channels are not');
    assert.match(html, /id="bmLink"/);
    assert.match(html, /id="bmEditModal"/);
    assert.match(html, /id="bmEditSave"/);
    assert.match(html, /<script src="\/js\/cf-msgpreview\.js"><\/script>/);
    assert.match(html, /<script src="\/js\/bot-messages\.js"><\/script>/);
    assert.match(html, /data-bm-name-channel="200000000000000001" data-name="general"/);
    assert.match(html, /data-bm-name-role="700000000000000001" data-name="Mods" data-color="#3366cc"/);
    // the recorded row: an Edit button that names the channel and the message
    assert.match(html, new RegExp(`class="btn btn-sm btn-primary bm-edit-btn" data-bm-channel="${CH}" data-bm-message="${MSG}">Edit</button>`));
    assert.match(html, new RegExp(`href="https://discord.com/channels/${G}/${CH}/${MSG}"`));
    assert.match(html, /Welcome/);
});

test('the Messages page shows a live message read-only, with the reason and the page that controls it', async () => {
    const lock = { kind: 'live', key: 'poll', label: 'Poll', how: 'The bot updates its votes and result.', page: 'polls', pageTitle: 'Polls' };
    const adv = { kind: 'advisory', key: 'custom-embed', label: 'Custom embed', how: 'It is the posted copy of a saved embed.', page: 'custom-embeds', pageTitle: 'Custom embeds' };
    const html = await renderPartial(locals({ data: pageData({ items: [row({ message_id: '300000000000000005', lock }), row({ id: 2, message_id: '300000000000000006', lock: adv })], total: 2 }) }));
    assert.match(html, /<span class="cf-pill is-warn">Read-only<\/span>/);
    assert.match(html, /Poll: The bot updates its votes and result\./);
    assert.match(html, new RegExp(`<a href="/manage/${G}\\?page=polls">Open Polls</a>`));
    assert.doesNotMatch(html, /data-bm-message="300000000000000005"/, 'no Edit button for a live message');
    assert.match(html, /data-bm-message="300000000000000006"/, 'an advisory one stays editable');
    assert.match(html, /<span class="cf-pill is-info">Custom embed<\/span>/);
    assert.match(html, new RegExp(`<a href="/manage/${G}\\?page=custom-embeds">Open Custom embeds</a>`));
});

test('the Messages page pages and searches the recorded list, and escapes what it is given', async () => {
    const html = await renderPartial(locals({ data: pageData({ items: [row()], total: 130, page: 2, pages: 3, q: '"><script>x</script>', filter: 'welcome' }) }));
    assert.match(html, /Page 2 of 3 · 130 messages/);
    assert.match(html, /rel="prev"/);
    assert.match(html, /rel="next"/);
    assert.match(html, /href="\?page=messages&amp;feature=welcome&amp;q=%22%3E%3Cscript%3Ex%3C%2Fscript%3E&amp;p=3"/);
    assert.match(html, /href="\?page=messages&amp;feature=welcome&amp;q=[^"]*"[^>]*>Newer/, 'page 1 drops p');
    assert.match(html, /name="q"[^>]*value="&#34;&gt;&lt;script&gt;x&lt;\/script&gt;"/);
    assert.doesNotMatch(html, /<script>x<\/script>/);
    assert.match(html, /<input type="hidden" name="feature" value="welcome">/);
    // an empty search says so, and a fresh server explains what is recorded
    const none = await renderPartial(locals({ data: pageData({ items: [], total: 0, everything: 4, q: 'nothing' }) }));
    assert.match(none, /No recorded message matches/);
    const fresh = await renderPartial(locals({ data: pageData({ items: [], total: 0, features: [], everything: 0 }) }));
    assert.match(fresh, /No recorded messages yet/);
    assert.match(fresh, /find any other message by channel or link/);
    // a bare call with no data does not throw
    assert.match(await renderPartial({ guild: { id: G }, channels: [] }), /id="bmPage"/);
});

test('the page and its script follow the dashboard rules: theme tokens, no raw HTML, no inline JSON, no hype', () => {
    const partial = read('dashboard/views/partials/manage/bot-messages.ejs');
    const js = read('dashboard/public/js/bot-messages.js');
    assert.doesNotMatch(partial, /JSON\.stringify/, 'data goes through data-attributes (security test H1)');
    assert.doesNotMatch(partial.replace(/<%#[\s\S]*?%>/g, ''), /#[0-9a-f]{3,8}\b(?!["'&;])/i, 'no hard-coded colours in the partial');
    assert.doesNotMatch(partial.replace(/<%#[\s\S]*?%>/g, ''), /<%-(?!\s*(?:include|cfTime\())/, 'everything user-controlled is escaped');
    assert.match(partial, /var\(--cf-/);
    assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|document\.write|eval\(/, 'built with textContent only');
    for (const lim of ['2000', '6000', '4096', '1024', '256', '2048']) assert.match(js, new RegExp(lim));
    assert.match(js, /bot-messages\/'/, 'talks to the routes above');
    for (const text of [partial, js]) assert.doesNotMatch(text.replace(/<%#[\s\S]*?%>/g, ''), /[A-Za-z]!(?!=)\s*['"<]/, 'no exclamation marks in copy');
    // Light, Dark and Sand all get their colours from the kit's tokens
    assert.doesNotMatch(partial.replace(/<%#[\s\S]*?%>/g, ''), /\b(?:rgb|rgba|hsl)\(/);
});

test('the Messages page is wired into the dashboard and its help text', () => {
    const nav = PAGES.find(p => p.page === 'messages');
    assert.ok(nav);
    assert.match(nav.desc, /any message the bot posted/);
    assert.match(read('core/page-help.js'), /'messages': \{ help: "Find a message the bot posted/);
    assert.match(read('dashboard/views/manage-tailwind.ejs'), /'messages': \{ partial: 'bot-messages'/);
});

test('the recorded list: search matches the type or feature, pages are 50 and counted, live rows are marked', async () => {
    const { loadMessagesPage, likePattern, MESSAGES_PAGE_SIZE } = await import('../core/bot-messages.js');
    assert.equal(MESSAGES_PAGE_SIZE, 50);
    assert.equal(likePattern('  '), null);
    assert.equal(likePattern('100%_\\'), '%100\\%\\_\\\\%', 'wildcards in the search are matched literally');
    const calls = [];
    const rows = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, channel_id: CH, message_id: String(300000000000000000n + BigInt(i)), template_key: 'welcome.joined', feature: 'welcome', created_at: new Date() }));
    const store = {
        count: async (g, o) => { calls.push(['count', g, o]); return 120; },
        list: async (g, o) => { calls.push(['list', g, o]); return rows; },
        features: async () => [{ feature: 'welcome', n: 100 }, { feature: 'log', n: 20 }],
    };
    const classify = async (g, ids) => { calls.push(['classify', g, ids.length]); return new Map([[rows[0].message_id, { kind: 'live', label: 'Poll', how: 'x', page: 'polls' }]]); };
    const p = await loadMessagesPage(G, { p: '3', q: ' welcome ', feature: 'log' }, { classify, store });
    assert.deepEqual([p.page, p.pages, p.total, p.everything, p.pageSize], [3, 3, 120, 120, 50]);
    assert.equal(p.q, 'welcome');
    assert.equal(p.filter, 'log');
    assert.deepEqual(calls.find(c => c[0] === 'list')[2], { limit: 50, offset: 100, feature: 'log', q: 'welcome' });
    assert.deepEqual(calls.find(c => c[0] === 'count')[2], { feature: 'log', q: 'welcome' });
    assert.deepEqual(calls.find(c => c[0] === 'classify').slice(1), [G, 50]);
    assert.equal(p.items[0].lock.page, 'polls');
    assert.equal(p.items[1].lock, null);
    // a page number past the end lands on the last page; junk lands on the first
    assert.equal((await loadMessagesPage(G, { p: '99' }, { classify, store })).page, 3);
    assert.equal((await loadMessagesPage(G, { p: 'abc' }, { classify, store })).page, 1);
});
