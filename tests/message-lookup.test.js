/*
 * Message lookup (2026-11-22): the dashboard's Logging > Message lookup (core/message-lookup.js, the API route and the
 * page). One server only, opted-out authors withheld. DB-free: a fake pool stands in for MySQL.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMessageQuery, shapeLookup, lookupMessage, WITHHELD, _setDbForTests } from '../core/message-lookup.js';
import { _setDbForTests as setRevisionsDb } from '../core/message-revisions.js';
import { PAGES, RELATED } from '../core/manage-nav.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUILD = '222222222222222222';
const OTHER = '888888888888888888';
const CHANNEL = '333333333333333333';
const MSG = '1573551150832025812';
const AUTHOR = '444444444444444444';

test('parseMessageQuery: IDs, links (discord, ptb, canary, discordapp) and channel-message pairs; other servers refused', () => {
    assert.deepEqual(parseMessageQuery(MSG, GUILD), { ok: true, messageId: MSG, channelId: null });
    for (const host of ['discord.com', 'ptb.discord.com', 'canary.discord.com', 'discordapp.com']) {
        assert.deepEqual(parseMessageQuery(`https://${host}/channels/${GUILD}/${CHANNEL}/${MSG}`, GUILD), { ok: true, messageId: MSG, channelId: CHANNEL }, host);
    }
    assert.deepEqual(parseMessageQuery(`  <https://discord.com/channels/${GUILD}/${CHANNEL}/${MSG}>  `, GUILD).messageId, MSG);
    assert.deepEqual(parseMessageQuery(`${CHANNEL}-${MSG}`, GUILD), { ok: true, messageId: MSG, channelId: CHANNEL });
    assert.equal(parseMessageQuery(`https://discord.com/channels/${OTHER}/${CHANNEL}/${MSG}`, GUILD).code, 'other_guild');
    assert.equal(parseMessageQuery(`https://discord.com/channels/@me/${CHANNEL}/${MSG}`, GUILD).code, 'other_guild');
    assert.equal(parseMessageQuery('', GUILD).code, 'empty');
    assert.equal(parseMessageQuery('hello', GUILD).code, 'invalid');
    assert.equal(parseMessageQuery("1' OR 1=1 --", GUILD).code, 'invalid');
});

const ROW = {
    id: 7, message_id: MSG, guild_id: GUILD, channel_id: CHANNEL, author_id: AUTHOR, author_tag: 'member',
    content: 'final text', attachment_urls: JSON.stringify(['https://cdn.discordapp.com/attachments/1/2/cat.png?ex=1']),
    embeds_json: JSON.stringify([{ title: 'Embed title', description: 'Embed body' }]), is_bot: 0, webhook_id: null,
    event_type: 'DELETE', timestamp: new Date('2026-11-21T10:00:00Z'), deleted_at: new Date('2026-11-21T11:00:00Z'),
    deleted_by_id: '555555555555555555', deleted_by_tag: 'mod#0001', delete_source: 'moderator', delete_reason: 'spam',
};

function fakePool({ rows = [ROW], attachments = [], revisions = [] } = {}) {
    const calls = [];
    return {
        calls,
        async query(sql, params = []) {
            calls.push({ sql, params });
            if (/FROM message_logs WHERE message_id = \? AND guild_id = \?/.test(sql)) return [rows.filter((r) => r.message_id === params[0] && r.guild_id === params[1])];
            if (/FROM message_attachments WHERE message_log_id = \?/.test(sql)) return [attachments];
            if (/FROM message_revisions WHERE guild_id = \? AND message_id = \?/.test(sql)) return [revisions.filter((r) => r.guild_id === params[0])];
            throw new Error(`unexpected SQL ${sql}`);
        },
    };
}

async function withPool(db, fn) {
    _setDbForTests(db); setRevisionsDb(db);
    try { return await fn(); } finally { _setDbForTests(); setRevisionsDb(); }
}

test('lookup: author, channel, sent time, content, embeds, evidence links, versions and the deletion', async () => {
    const db = fakePool({
        attachments: [{ filename: 'cat.png', file_size: 2048, file_type: 'image/png', original_url: 'https://cdn.discordapp.com/x/cat.png', stored_url: 'https://cdn.discordapp.com/evidence/cat.png', rehosted_at: new Date() }],
        revisions: [
            { guild_id: GUILD, version_at: 1, content: 'first', edited_at: null, editor_id: null, editor_tag: null, embeds_json: null, attachment_urls: null, collapsed: 0 },
            { guild_id: GUILD, version_at: 2, content: 'final text', edited_at: new Date('2026-11-21T10:30:00Z'), editor_id: AUTHOR, editor_tag: 'member', embeds_json: null, attachment_urls: null, collapsed: 0 },
        ],
    });
    const guild = { channels: { cache: new Map([[CHANNEL, { name: 'general' }]]) } };
    const r = await withPool(db, () => lookupMessage(GUILD, `https://discord.com/channels/${GUILD}/${CHANNEL}/${MSG}`, { guild, isOptedOut: async () => false }));
    assert.equal(r.ok, true);
    const m = r.message;
    assert.equal(m.author.tag, 'member');
    assert.equal(m.channelName, 'general');
    assert.equal(m.sentAt.slice(0, 10), '2026-11-21');
    assert.equal(m.content, 'final text');
    assert.equal(m.embeds[0].title, 'Embed title');
    assert.equal(m.attachments[0].evidenceUrl, 'https://cdn.discordapp.com/evidence/cat.png');
    assert.deepEqual(m.versions.map((v) => [v.n, v.content, v.edited]), [[1, 'first', false], [2, 'final text', true]]);
    assert.equal(m.versions[1].editorTag, 'member');
    assert.deepEqual({ ...m.deletion, at: undefined }, { at: undefined, kind: 'single', byId: '555555555555555555', byTag: 'mod#0001', source: 'moderator', reason: 'spam' });
    // Every read is scoped to this guild.
    const scoped = db.calls.filter((c) => /message_logs WHERE|message_revisions WHERE/.test(c.sql));
    assert.ok(scoped.every((c) => c.params.includes(GUILD)), 'guild_id in every message read');
});

test('lookup: a message of another server is never shown (by ID or by link)', async () => {
    const db = fakePool({ rows: [{ ...ROW, guild_id: OTHER }] });
    const byId = await withPool(db, () => lookupMessage(GUILD, MSG, { isOptedOut: async () => false }));
    assert.equal(byId.ok, false);
    assert.equal(byId.code, 'not_found');
    const byLink = await withPool(db, () => lookupMessage(GUILD, `https://discord.com/channels/${OTHER}/${CHANNEL}/${MSG}`));
    assert.equal(byLink.code, 'other_guild');
    assert.equal(db.calls.length, 1, 'a link to another server is refused before any read');
});

test('lookup: a message in a channel the person cannot open in Discord is refused before its text is read', async () => {
    const db = fakePool({ revisions: [{ guild_id: GUILD, version_at: 1, content: 'secret' }] });
    const asked = [];
    const no = await withPool(db, () => lookupMessage(GUILD, MSG, { mayRead: async (id) => { asked.push(id); return false; }, isOptedOut: async () => false }));
    assert.deepEqual(asked, [CHANNEL]);
    assert.equal(no.code, 'hidden_channel');
    assert.ok(!JSON.stringify(no).includes('final text'));
    assert.equal(db.calls.length, 1, 'attachments and versions are not read');
    const yes = await withPool(fakePool(), () => lookupMessage(GUILD, MSG, { mayRead: async () => true, isOptedOut: async () => false }));
    assert.equal(yes.message.content, 'final text');
    // The page's own route asks for the person who is signed in.
    assert.match(fs.readFileSync(path.join(root, 'dashboard/routes/api/features/message-lookup.js'), 'utf8'), /mayRead: \(channelId\) => canReadChannel\(actor, channelId\)/);
});

test('lookup: an opted-out author is withheld (no author, text, embeds, attachments or versions); unknown opt-out state withholds too', async () => {
    for (const isOptedOut of [async () => true, async () => { throw new Error('db down'); }]) {
        const db = fakePool({ revisions: [{ guild_id: GUILD, version_at: 1, content: 'secret' }] });
        const r = await withPool(db, () => lookupMessage(GUILD, MSG, { isOptedOut }));
        assert.equal(r.message.withheld, true);
        assert.equal(r.message.notice, WITHHELD);
        assert.equal(r.message.author, null);
        assert.equal(r.message.content, null);
        assert.deepEqual(r.message.versions, []);
        assert.deepEqual(r.message.attachments, []);
        assert.ok(!JSON.stringify(r.message).includes('final text') && !JSON.stringify(r.message).includes('secret'));
        assert.ok(!db.calls.some((c) => /message_attachments|message_revisions/.test(c.sql)), 'nothing else is read');
        assert.equal(r.message.deleted, true, 'the deletion record is still shown');
    }
});

test('shapeLookup: without attachment rows the stored URL list is shown as Discord links', () => {
    const m = shapeLookup({ row: { ...ROW, event_type: null, deleted_at: null } });
    assert.equal(m.deleted, false);
    assert.equal(m.deletion, null);
    assert.equal(m.attachments[0].name, 'cat.png');
    assert.equal(m.attachments[0].evidenceUrl, null);
});

test('dashboard: the page is filed under Logging, routed, gated like the Logging page, and builds the DOM without innerHTML', () => {
    const entry = PAGES.find((p) => p.page === 'message-lookup');
    assert.equal(entry?.section, 'logging');
    assert.ok(RELATED.logging.includes('message-lookup'));
    assert.match(fs.readFileSync(path.join(root, 'dashboard/views/manage-tailwind.ejs'), 'utf8'), /'message-lookup': \{ partial: 'message-lookup', data: \{ guild \} \}/);
    const api = fs.readFileSync(path.join(root, 'dashboard/routes/api/index.js'), 'utf8');
    assert.match(api, /router\.use\('\/guilds\/:guildId\/message-lookup', messageLookupRoutes\)/);
    // The per-guild staff gate is mounted on /guilds/:guildId before the feature routers.
    assert.ok(api.indexOf("router.use('/guilds/:guildId', apiCheckGuildAdmin") < api.indexOf("router.use('/guilds/:guildId/message-lookup'"));
    const page = fs.readFileSync(path.join(root, 'dashboard/views/partials/manage/message-lookup.ejs'), 'utf8');
    assert.ok(!/innerHTML/.test(page), 'stored text never goes in as markup');
    assert.ok(!/\p{Extended_Pictographic}/u.test(page), 'no emoji');
    assert.match(page, /cf-section/);
});
