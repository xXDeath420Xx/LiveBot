/*
 * Full edit history (2026-11-22): message_revisions keeps every version of an edited message (core/message-revisions.js,
 * migration 491). DB-free: a fake pool stands in for MySQL.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    planEditRevisions, versionFingerprint, recordEdit, previousVersion, revisionsFor, _setDbForTests,
    BOT_REVISION_CAP, OWN_BOT_REVISION_CAP, isOwnBot, EDIT_FRESHNESS_MS,
} from '../core/message-revisions.js';
import { CREATE, up as migrate491 } from '../migrations/491_message_revisions.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MSG = '1573551150832025812';          // sent 2026-11-21
const SENT = Number((BigInt(MSG) >> 22n) + 1420070400000n);
const GUILD = '222222222222222222';
const CHANNEL = '333333333333333333';
const AUTHOR = '444444444444444444';

const v = (content, editedAt, extra = {}) => ({ content, embeds_json: null, attachment_urls: null, edited_at: editedAt, version_at: editedAt || SENT, ...extra });

test('plan: not an edit (no edited timestamp) records nothing', () => {
    assert.deepEqual(planEditRevisions({ next: v('hi', null), messageId: MSG }), { skip: 'not_an_edit' });
});

test('plan: the first edit records the stored version before it and the new one', () => {
    const t = SENT + 60_000;
    const plan = planEditRevisions({ prior: { content: 'helo' }, next: v('hello', t), messageId: MSG, existing: 0, now: t + 100 });
    assert.equal(plan.mode, 'insert');
    assert.equal(plan.prior.content, 'helo');
    assert.equal(plan.prior.version_at, SENT, 'the version before the first edit is keyed by the send time');
    assert.equal(plan.prior.edited_at, null);
    assert.equal(plan.next.content, 'hello');
    assert.equal(plan.next.version_at, t);
});

test('plan: a later edit records only the new version (the old one is already the newest row)', () => {
    const t = SENT + 120_000;
    const plan = planEditRevisions({ prior: { content: 'hello' }, previous: v('hello', SENT + 60_000), next: v('hello there', t), messageId: MSG, existing: 2, latestVersionAt: SENT + 60_000, now: t });
    assert.equal(plan.prior, null);
    assert.equal(plan.next.content, 'hello there');
});

test('plan: Discord restating a message (unfurl, re-signed attachment URLs) is not a version', () => {
    const a = JSON.stringify(['https://cdn.discordapp.com/attachments/1/2/cat.png?ex=aa&is=bb&hm=cc']);
    const b = JSON.stringify(['https://cdn.discordapp.com/attachments/1/2/cat.png?ex=dd&is=ee&hm=ff']);
    assert.equal(versionFingerprint({ content: 'x', attachment_urls: a }), versionFingerprint({ content: 'x', attachment_urls: b }));
    const plan = planEditRevisions({ prior: { content: 'x', attachment_urls: a }, next: v('x', SENT + 5000, { attachment_urls: b }), messageId: MSG, now: SENT + 6000 });
    assert.deepEqual(plan, { skip: 'unchanged' });
});

test('plan: with nothing stored, an old edited_timestamp is a restatement, a fresh one is recorded', () => {
    const old = SENT + 1000;
    assert.deepEqual(planEditRevisions({ next: v('x', old), messageId: MSG, now: old + EDIT_FRESHNESS_MS + 1 }), { skip: 'stale' });
    const plan = planEditRevisions({ next: v('x', old), messageId: MSG, now: old + 1000 });
    assert.equal(plan.prior, null);
    assert.equal(plan.next.content, 'x');
});

test('plan: another of our bots already recorded this exact version', () => {
    const t = SENT + 9000;
    assert.deepEqual(planEditRevisions({ prior: { content: 'a' }, next: v('b', t), messageId: MSG, existing: 2, latestVersionAt: t, now: t }), { skip: 'already_recorded' });
});

test(`plan: bot posts keep at most ${BOT_REVISION_CAP} versions (the newest row is replaced), people keep every version`, () => {
    const t = SENT + 99_000;
    const bot = planEditRevisions({ prior: { content: 'viewers 10' }, next: v('viewers 11', t), messageId: MSG, existing: BOT_REVISION_CAP, latestVersionAt: t - 1, isBot: true, now: t });
    assert.equal(bot.mode, 'replace-latest');
    const human = planEditRevisions({ prior: { content: 'a' }, next: v('b', t), messageId: MSG, existing: BOT_REVISION_CAP + 10, latestVersionAt: t - 1, isBot: false, now: t });
    assert.equal(human.mode, 'insert');
});

/** A fake pool that records writes and answers the revision queries. */
function fakePool() {
    const rows = [];
    const calls = [];
    return {
        rows, calls,
        async query(sql, params = []) {
            calls.push({ sql, params });
            if (/SELECT COUNT\(\*\) AS n, MAX\(version_at\)/.test(sql)) {
                const mine = rows.filter((r) => r.message_id === params[0]);
                return [[{ n: mine.length, latest: mine.length ? Math.max(...mine.map((r) => r.version_at)) : null }]];
            }
            if (/^INSERT IGNORE INTO message_revisions/.test(sql.trim())) {
                const [message_log_id, message_id, guild_id, channel_id, author_id, version_at, content, , , edited_at, editor_id, editor_tag] = params;
                if (!rows.some((r) => r.message_id === message_id && r.version_at === version_at)) {
                    rows.push({ message_log_id, message_id, guild_id, channel_id, author_id, version_at, content, edited_at, editor_id, editor_tag });
                }
                return [{ affectedRows: 1 }];
            }
            if (/FROM message_revisions WHERE guild_id = \? AND message_id = \?/.test(sql)) {
                return [rows.filter((r) => r.guild_id === params[0] && r.message_id === params[1]).sort((a, b) => a.version_at - b.version_at)];
            }
            if (/version_at < \? ORDER BY version_at DESC/.test(sql)) {
                const mine = rows.filter((r) => r.message_id === params[1] && r.version_at < params[2]).sort((a, b) => b.version_at - a.version_at);
                return [mine.length ? [{ ...mine[0], versions: rows.filter((r) => r.message_id === params[0]).length }] : []];
            }
            if (/SELECT COUNT\(\*\) AS n FROM message_revisions/.test(sql)) return [[{ n: rows.filter((r) => r.message_id === params[0]).length }]];
            throw new Error(`unexpected SQL ${sql}`);
        },
    };
}

function fakeMessage(content, editedTimestamp, { partial = false, bot = false } = {}) {
    return {
        id: MSG, partial, content, editedTimestamp,
        guild: { id: GUILD }, channel: { id: CHANNEL }, channelId: CHANNEL,
        author: { id: AUTHOR, tag: bot ? 'Bot#0001' : 'member', bot },
        attachments: new Map(), embeds: [], components: [], webhookId: null,
    };
}

test('recordEdit: two edits of a partial (uncached) message give three versions, scoped to the guild, editor = author', async () => {
    const db = fakePool();
    _setDbForTests(db);
    try {
        const t1 = Date.now() - 2000;
        const t2 = Date.now() - 1000;
        // First edit: discord.js had no copy (partial oldMessage); our stored row is the original.
        assert.equal(await recordEdit({ id: MSG, partial: true }, fakeMessage('helo', t1), { prior: { content: 'hi' }, rowId: 7 }), 'recorded');
        // Second edit: another bot already overwrote the stored row; the history still knows the previous version.
        assert.equal(await recordEdit(fakeMessage('helo', t1), fakeMessage('hello', t2), { prior: { content: 'helo' }, rowId: 7 }), 'recorded');
        // A second bot receiving the same edit changes nothing.
        assert.equal(await recordEdit(fakeMessage('helo', t1), fakeMessage('hello', t2), { prior: { content: 'hello' }, rowId: 7 }), 'unchanged');
        const versions = await revisionsFor(GUILD, MSG);
        assert.deepEqual(versions.map((r) => r.content), ['hi', 'helo', 'hello']);
        assert.equal(versions[0].editor_id, null, 'no editor is claimed for the version as sent');
        assert.equal(versions[1].editor_id, AUTHOR);
        assert.ok(versions.every((r) => r.guild_id === GUILD && r.channel_id === CHANNEL && r.author_id === AUTHOR && r.message_log_id === 7));
        assert.deepEqual(await revisionsFor('999999999999999999', MSG), [], 'another guild sees nothing');
        const prev = await previousVersion(MSG, t2);
        assert.equal(prev.previous.content, 'helo');
        assert.equal(prev.versions, 3);
    } finally { _setDbForTests(); }
});

test('recordEdit: nothing stored (opted-out author, or no row) means no history', async () => {
    const db = fakePool();
    _setDbForTests(db);
    try {
        assert.equal(await recordEdit(null, fakeMessage('x', Date.now()), { prior: null, rowId: null }), 'not_stored');
        assert.equal(db.calls.length, 0);
    } finally { _setDbForTests(); }
});

test('migration 491: the table hangs off message_logs (ON DELETE CASCADE) so retention, /privacy and the purge reach it; idempotent', async () => {
    assert.match(CREATE, /FOREIGN KEY \(message_log_id\) REFERENCES message_logs \(id\) ON DELETE CASCADE/);
    assert.match(CREATE, /UNIQUE KEY uniq_message_version \(message_id, version_at\)/);
    assert.match(CREATE, /\bauthor_id\b/, 'author_id: /privacy export finds the rows');
    let tables = new Set(['message_logs']);
    const ddl = [];
    const db = {
        async execute(sql, params = []) {
            if (/information_schema\.TABLES/.test(sql)) return [tables.has(params[0]) ? [{ 1: 1 }] : []];
            if (/CREATE TABLE/.test(sql)) { tables.add('message_revisions'); ddl.push(sql); return [{}]; }
            throw new Error(`unexpected SQL ${sql}`);
        },
    };
    await migrate491(db);
    await migrate491(db);
    assert.equal(ddl.length, 1);
});

test('messageUpdate reads the stored copy before saving, and records the edit after the save', () => {
    const src = fs.readFileSync(path.join(root, 'events/messageUpdate.js'), 'utf8');
    const read = src.indexOf('getMessageById(newMessage.id)');
    const log = src.indexOf('logMessageUpdate(oldMessage, newMessage, { prior })');
    const save = src.indexOf('saveMessage(newMessage)');
    const record = src.indexOf('recordEdit(oldMessage, newMessage, { prior, rowId })');
    assert.ok(read > 0 && read < log && log < save && save < record, 'read, log, save, record in that order');
    assert.match(src, /isMessageLoggingOptedOut/, 'opted-out authors: no stored copy is read');
});

test('our own bots keep five versions of a post; other bots and people are not affected', () => {
    const bm = { allClientEntries: () => [['a', { user: { id: '1' } }], ['3', { user: null }]] };   // '3' runs in another process
    assert.deepEqual([isOwnBot('1', bm), isOwnBot('3', bm), isOwnBot('2', bm), isOwnBot(null, bm), isOwnBot('1', null)], [true, true, false, false, false]);
    const at = Date.now(); const edit = (existing) => planEditRevisions({ prior: { content: 'viewers 10' }, next: { content: 'viewers 11', embeds_json: null, attachment_urls: null, version_at: at, edited_at: at }, messageId: String(BigInt(at - 1420070400000 - 60000) << 22n), existing, latestVersionAt: at - 1, isBot: true, now: at, cap: OWN_BOT_REVISION_CAP }).mode;
    assert.deepEqual([edit(4), edit(5)], ['insert', 'replace-latest']);
});
