/*
 * Delete attribution (2026-11-22): the REST-layer hook that records our bots' deletes, the audit-log matcher (with
 * Discord's aggregation of repeated deletes into one entry with a rising count), the embed summary stored in
 * message_logs.embeds_json, and the "why not stored" wording. DB-free; no Discord, no Redis (a fake stands in).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REST } from 'discord.js';   // the @discordjs/rest class discord.js clients use
import {
    parseDeleteRequest, botIdFromAuthorization, featureFromStack, featureLabel, createDeleteStore, createAuditMatcher,
    whyNotStored, describeDeleter, snowflakeTime, REPO_ROOT, KEY_PREFIX, AUDIT_MESSAGE_DELETE, AUDIT_MESSAGE_BULK_DELETE,
    interactionTokenInfo, parseReplyResponse, createReplyIndex, isSelfCleanup, isAnnouncementDeletion, SELF_CLEANUP_WINDOW_MS,
} from '../core/delete-attribution.js';
import { wrapRestPrototype, noteInteractionMessage, replyIndex } from '../core/rest-delete-hook.js';
import { summarizeEmbeds, serializeEmbedSummary, renderEmbedSummary, parseEmbedSummary, MAX_JSON } from '../utils/embed-summary.js';
import { cleanupStaleAnnouncementsByAge } from './fixtures/delete-attribution/core/stream-manager.js';
import { COLUMNS, DUPLICATE_INDEXES, RETENTION_NOTE, up as migrate488 } from '../migrations/488_message_logs_delete_attribution.js';

const BOT_ID = '1440571406256439309';
const CHANNEL = '1442000000000000001';
const MSG = '1573551150832025812';
// A token-shaped string whose first part is base64(BOT_ID); the rest is filler, not a real token.
const FAKE_TOKEN = `${Buffer.from(BOT_ID).toString('base64').replace(/=+$/, '')}.AAAAAA.${'x'.repeat(27)}`;

/** An ioredis-shaped fake shared by several stores, like the shared Redis between processes. */
function fakeRedis() {
    const data = new Map();
    return {
        data,
        multi() {
            const ops = [];
            const tx = { set: (k, v) => { ops.push([k, v]); return tx; }, exec: async () => { for (const [k, v] of ops) data.set(k, v); return ops.map(() => [null, 'OK']); } };
            return tx;
        },
        async mget(...keys) { return keys.map((k) => data.get(k) ?? null); },
    };
}

// ---------------------------------------------------------------- parsing what a REST request deletes

test('parseDeleteRequest: single, bulk and webhook message deletes; nothing else', () => {
    assert.deepEqual(parseDeleteRequest('DELETE', `/channels/${CHANNEL}/messages/${MSG}`), { kind: 'single', channelId: CHANNEL, messageIds: [MSG] });
    assert.deepEqual(parseDeleteRequest('POST', `/channels/${CHANNEL}/messages/bulk-delete`, { messages: [MSG, '1573551150832025813', 'junk'] }),
        { kind: 'bulk', channelId: CHANNEL, messageIds: [MSG, '1573551150832025813'] });
    const wh = parseDeleteRequest('DELETE', `/webhooks/${BOT_ID}/sekrit-token-value/messages/${MSG}`);
    assert.equal(wh.kind, 'webhook');
    assert.equal(wh.webhookId, BOT_ID);
    assert.ok(!JSON.stringify(wh).includes('sekrit'), 'the webhook token is never kept');
    assert.equal(parseDeleteRequest('DELETE', `/channels/${CHANNEL}`), null, 'deleting a channel is not a message delete');
    assert.equal(parseDeleteRequest('DELETE', `/channels/${CHANNEL}/messages/${MSG}/reactions/x/@me`), null);
    assert.equal(parseDeleteRequest('GET', `/channels/${CHANNEL}/messages/${MSG}`), null);
    assert.equal(parseDeleteRequest('POST', `/channels/${CHANNEL}/messages/bulk-delete`, { messages: [] }), null);
});

test('botIdFromAuthorization: the user id from the token\'s first part, nothing for webhooks or garbage', () => {
    assert.equal(botIdFromAuthorization(`Bot ${FAKE_TOKEN}`), BOT_ID);
    assert.equal(botIdFromAuthorization(undefined), null);
    assert.equal(botIdFromAuthorization('Bearer abc.def'), null);
    assert.equal(botIdFromAuthorization('Bot bm90LWFuLWlk.x.y'), null, 'a first part that is not a snowflake');
});

// ---------------------------------------------------------------- the stack -> feature

test('featureFromStack: first frame under core/ events/ commands/..., skipping node_modules, utils and the hook', () => {
    const root = '/home/death/CertiFriedUtility';
    const stack = [
        'Error: delete-attribution',
        `    at captureStack (file://${root}/core/delete-attribution.js:120:30)`,
        `    at REST.resolveRequest (file://${root}/core/rest-delete-hook.js:60:23)`,
        `    at REST.queueRequest (${root}/node_modules/@discordjs/rest/dist/index.js:1335:52)`,
        `    at MessageManager.delete (${root}/node_modules/discord.js/src/managers/MessageManager.js:259:28)`,
        `    at deleteAnnouncement (file://${root}/utils/announcer.js:950:27)`,
        `    at async cleanupStaleAnnouncementsByAge (file://${root}/core/stream-manager.js:459:38)`,
        `    at async Timeout._onTimeout (file://${root}/core/stream-manager.js:2000:9)`,
    ].join('\n');
    const f = featureFromStack(stack, root);
    assert.equal(f.file, 'core/stream-manager.js');
    assert.equal(f.fn, 'cleanupStaleAnnouncementsByAge');
    assert.equal(f.line, 459);
    assert.equal(f.label, 'stale go-live cleanup');

    const onlyUtils = featureFromStack(`Error\n    at deleteAnnouncement (file://${root}/utils/announcer.js:950:27)`, root);
    assert.equal(onlyUtils.file, 'utils/announcer.js', 'falls back to the first repo frame');
    assert.equal(featureFromStack('Error\n    at x (node:internal/timers:1:1)', root).label, 'unknown feature');
});

test('featureLabel: friendly names for common files, command and file-name fallbacks', () => {
    assert.equal(featureLabel('core/stream-manager.js', 'somethingElse'), 'stream announcements');
    assert.equal(featureLabel('core/automod.js'), 'automod');
    assert.equal(featureLabel('commands/moderation/purge.js'), '/purge command');
    assert.equal(featureLabel('dashboard/routes/api/features/todo.js'), 'dashboard');
    assert.equal(featureLabel('core/voice-reader-manager.js'), 'voice reader');
    assert.equal(featureLabel('events/inviteLinkFilter.js'), 'invite link filter');
});

// ---------------------------------------------------------------- the REST hook end to end

test('REST hook: a delete through the real @discordjs/rest records bot, feature (async stack) and reason BEFORE the request is handed on', async () => {
    class TestREST extends REST {}
    // Wrap a subclass's own copy so the test does not change the shared REST class.
    TestREST.prototype.resolveRequest = REST.prototype.resolveRequest;
    const redis = fakeRedis();
    const sender = createDeleteStore({ getRedis: async () => redis });     // the process that deletes
    const reader = createDeleteStore({ getRedis: async () => redis });     // the process that logs the delete event
    const root = path.join(REPO_ROOT, 'tests', 'fixtures', 'delete-attribution');
    assert.equal(wrapRestPrototype(TestREST.prototype, { store: sender, root }), true);
    assert.equal(wrapRestPrototype(TestREST.prototype, { store: sender, root }), false, 'idempotent');

    const rest = new TestREST().setToken(FAKE_TOKEN);
    const resolved = await cleanupStaleAnnouncementsByAge(rest, CHANNEL, MSG);
    assert.match(resolved.url, new RegExp(`/channels/${CHANNEL}/messages/${MSG}$`), 'the request itself is unchanged');
    assert.equal(resolved.fetchOptions.method, 'DELETE');

    // Recorded by the time resolveRequest resolved, i.e. before the queue sends it.
    assert.ok(redis.data.has(KEY_PREFIX + MSG), 'written to the shared store');
    const rec = await reader.lookup(MSG);
    assert.equal(rec.b, BOT_ID);
    assert.equal(rec.c, CHANNEL);
    assert.equal(rec.f, 'core/stream-manager.js', 'the awaited core/ caller, not the utils helper');
    assert.equal(rec.n, 'cleanupStaleAnnouncementsByAge');
    assert.equal(rec.l, 'stale go-live cleanup');
    assert.equal(rec.r, 'stale announcement');
    assert.ok(!JSON.stringify(rec).includes(FAKE_TOKEN.split('.')[2]), 'no token material in the record');

    // A bulk delete records every id; other requests pass through untouched and record nothing.
    await rest.resolveRequest({ method: 'POST', fullRoute: `/channels/${CHANNEL}/messages/bulk-delete`, body: { messages: ['1573551150832025822', '1573551150832025823'] } });
    assert.equal((await reader.lookupMany(['1573551150832025822', '1573551150832025823'])).size, 2);
    const before = redis.data.size;
    await rest.resolveRequest({ method: 'POST', fullRoute: `/channels/${CHANNEL}/messages`, body: { content: 'hi' } });
    assert.equal(redis.data.size, before);
});

test('REST hook: a failing or hanging Redis never blocks or breaks the delete', async () => {
    class TestREST extends REST {}
    TestREST.prototype.resolveRequest = REST.prototype.resolveRequest;
    const hanging = createDeleteStore({ getRedis: () => new Promise(() => {}), timeoutMs: 50 });
    wrapRestPrototype(TestREST.prototype, { store: hanging });
    const rest = new TestREST().setToken(FAKE_TOKEN);
    const t0 = Date.now();
    const resolved = await rest.resolveRequest({ method: 'DELETE', fullRoute: `/channels/${CHANNEL}/messages/${MSG}` });
    assert.ok(resolved.url.endsWith(MSG));
    assert.ok(Date.now() - t0 < 1000, 'bounded wait');
    assert.equal((await hanging.lookup(MSG)).b, BOT_ID, 'still known in this process');
});

test('delete store: local entries expire with the TTL', async () => {
    let now = 1_000_000;
    const store = createDeleteStore({ ttlMs: 1000, now: () => now });
    await store.record({ messageIds: [MSG], botId: BOT_ID, feature: { label: 'x' } });
    assert.ok(await store.lookup(MSG));
    now += 1001;
    assert.equal(await store.lookup(MSG), null);
});

// ---------------------------------------------------------------- the audit-log matcher

const MOD = '900000000000000001';
const AUTHOR = '900000000000000002';
const entry = (id, count, createdTimestamp, extra = {}) => ({
    id, action: AUDIT_MESSAGE_DELETE, executorId: MOD, executor: { tag: 'mod#0' }, targetId: AUTHOR,
    extra: { channel: { id: CHANNEL }, count }, createdTimestamp, ...extra,
});

test('audit matcher: Discord aggregation (same entry, count rising) is a fresh delete per increase', () => {
    let now = 10_000_000;
    const m = createAuditMatcher({ now: () => now });
    // A brand-new entry: the delete that just happened.
    m.ingest('g', [entry('E1', 1, now - 1000)]);
    const first = m.take('g', { authorId: AUTHOR, channelId: CHANNEL });
    assert.equal(first.executorId, MOD);
    assert.equal(first.uncertain, false);
    assert.equal(m.take('g', { authorId: AUTHOR, channelId: CHANNEL }), null, 'one credit, used once');

    // 3 minutes later the moderator deletes two more: Discord bumps E1 to count 3 (createdTimestamp unchanged).
    now += 180_000;
    m.ingest('g', [entry('E1', 3, now - 181_000)]);
    assert.equal(m.take('g', { authorId: AUTHOR, channelId: CHANNEL }).entryId, 'E1');
    assert.equal(m.take('g', { authorId: AUTHOR, channelId: CHANNEL }).entryId, 'E1');
    assert.equal(m.take('g', { authorId: AUTHOR, channelId: CHANNEL }), null);

    // Fetched again with no change: the author deleting their own message is NOT the moderator.
    m.ingest('g', [entry('E1', 3, now - 181_000)]);
    assert.equal(m.take('g', { authorId: AUTHOR, channelId: CHANNEL }), null);
});

test('audit matcher: wrong author, wrong channel or an old entry never match', () => {
    const now = 10_000_000;
    const m = createAuditMatcher({ now: () => now });
    m.ingest('g', [entry('E1', 1, now - 1000), entry('E2', 1, now - 3_600_000)]);
    assert.equal(m.take('g', { authorId: '900000000000000099', channelId: CHANNEL }), null, 'other author');
    assert.equal(m.take('g', { authorId: AUTHOR, channelId: '1442000000000000999' }), null, 'other channel');
    assert.equal(m.take('g', { authorId: AUTHOR, channelId: CHANNEL }).entryId, 'E1');
    assert.equal(m.take('g', { authorId: AUTHOR, channelId: CHANNEL }), null, 'E2 is an hour old: not this delete');
});

test('audit matcher: first look at a guild, an older aggregated entry gives one UNCERTAIN credit; later fetches do not', () => {
    let now = 10_000_000;
    const m = createAuditMatcher({ now: () => now });
    m.ingest('g', [entry('E1', 4, now - 120_000)]);
    const hit = m.take('g', { authorId: AUTHOR, channelId: CHANNEL });
    assert.equal(hit.uncertain, true);
    assert.equal(m.take('g', { authorId: AUTHOR, channelId: CHANNEL }), null);
    // A different old aggregated entry seen after the first fetch is not credited (it was not just incremented).
    now += 1000;
    m.ingest('g', [entry('E1', 4, now - 121_000), entry('E3', 2, now - 300_000)]);
    assert.equal(m.take('g', { authorId: AUTHOR, channelId: CHANNEL }), null);
    // ...until its count goes up.
    m.ingest('g', [entry('E3', 3, now - 300_000)]);
    assert.equal(m.take('g', { authorId: AUTHOR, channelId: CHANNEL }).uncertain, false);
});

test('audit matcher: bulk deletes match a fresh MessageBulkDelete entry for the channel', () => {
    const now = 10_000_000;
    const m = createAuditMatcher({ now: () => now });
    m.ingest('g:bulk', [{ id: 'B1', action: AUDIT_MESSAGE_BULK_DELETE, executorId: MOD, targetId: CHANNEL, extra: { count: 25 }, createdTimestamp: now - 2000 }]);
    assert.equal(m.take('g:bulk', { channelId: '1442000000000000999', kind: 'bulk' }), null);
    assert.equal(m.take('g:bulk', { channelId: CHANNEL, kind: 'bulk' }).executorId, MOD);
});

// ---------------------------------------------------------------- embed summary

test('embed summary: a go-live embed keeps title, url, description, fields, author, footer and image', () => {
    const msg = {
        embeds: [{ data: {
            title: 'Bryn is live!', url: 'https://twitch.tv/bryn', description: 'Playing Elden Ring',
            author: { name: 'Bearmeadow' }, footer: { text: 'Twitch' }, image: { url: 'https://cdn.example/preview.jpg' },
            fields: [{ name: 'Game', value: 'Elden Ring' }, { name: 'Viewers', value: '42' }],
        } }],
        components: [],
    };
    const s = summarizeEmbeds(msg);
    assert.equal(s.length, 1);
    assert.equal(s[0].title, 'Bryn is live!');
    assert.equal(s[0].fields.length, 2);
    const text = renderEmbedSummary(serializeEmbedSummary(s));
    for (const part of ['**Bryn is live!** (https://twitch.tv/bryn)', 'Playing Elden Ring', '• Game: Elden Ring', '_Twitch_', 'Image: https://cdn.example/preview.jpg', '*Bearmeadow*']) {
        assert.ok(text.includes(part), `${part} in ${text}`);
    }
});

test('embed summary: Components V2 text and media are kept; empty messages give null', () => {
    const msg = { embeds: [], components: [{ type: 17, components: [
        { type: 10, content: '## Bryn is live' },
        { type: 9, components: [{ type: 10, content: 'Elden Ring' }], accessory: { type: 11, media: { url: 'https://cdn.example/thumb.png' } } },
    ] }] };
    const s = summarizeEmbeds(msg);
    assert.equal(s[0].kind, 'components');
    assert.equal(s[0].description, '## Bryn is live\nElden Ring');
    assert.equal(s[0].image, 'https://cdn.example/thumb.png');
    assert.equal(summarizeEmbeds({ embeds: [], components: [] }), null);
    assert.equal(serializeEmbedSummary(null), null);
    assert.equal(renderEmbedSummary(null), null);
    assert.equal(parseEmbedSummary('not json'), null);
});

test('embed summary: huge embeds are truncated to fit MAX_JSON and the field limit', () => {
    const big = { embeds: Array.from({ length: 6 }, (_, i) => ({ title: `T${i}`, description: 'x'.repeat(5000), fields: Array.from({ length: 20 }, (_, j) => ({ name: `f${j}`, value: 'y'.repeat(2000) })) })) };
    const s = summarizeEmbeds(big);
    assert.equal(s.length, 4, 'at most 4 embeds');
    assert.ok(s.every((e) => e.fields.length === 8 && e.description.length <= 1500));
    const json = serializeEmbedSummary(s);
    assert.ok(json.length <= MAX_JSON, `${json.length} <= ${MAX_JSON}`);
    assert.ok(parseEmbedSummary(json).length >= 1);
    assert.ok(renderEmbedSummary(json, 1024).length <= 1024);
});

// ---------------------------------------------------------------- wording

const DAY = 86_400_000;
const idAt = (ms) => String((BigInt(ms) - 1420070400000n) << 22n);

test('whyNotStored: a specific reason, never "sent before bot restart"', () => {
    const now = Date.parse('2026-11-22T12:00:00Z');
    const capture = Date.parse('2026-11-22T06:00:00Z');
    const base = { now, captureAllSince: capture, formerRetention: { days: 90, until: capture }, processStartedAt: now - 3_600_000 };
    const cases = [
        [{ messageId: idAt(now - 400 * DAY), botJoinedAt: now - 100 * DAY }, 'before_join', /before CertiFried joined this server/],
        [{ messageId: idAt(now - 40 * DAY), botJoinedAt: now - 100 * DAY, retentionDays: 30 }, 'retention', /older than the 30-day message retention/],
        [{ messageId: idAt(now - 95 * DAY), botJoinedAt: now - 300 * DAY }, 'former_retention', /deleted after 90 days until/],
        [{ messageId: idAt(now - 2 * DAY), channelReadable: false }, 'no_access', /cannot read message history in this channel/],
        [{ messageId: idAt(now - 2 * DAY) }, 'before_capture_all', /did not yet store bot, webhook or command messages/],
        [{ messageId: idAt(now - 2 * 3_600_000 + 1), captureAllSince: now - 5 * 3_600_000 }, 'offline', /offline or restarting/],
        [{ messageId: idAt(now - 60_000) }, 'not_received', /never received it/],
        [{ messageId: 'nope' }, 'unknown', /not valid/],
    ];
    for (const [o, code, re] of cases) {
        const r = whyNotStored({ ...base, ...o });
        assert.equal(r.code, code, `${code}: ${r.text}`);
        assert.match(r.text, re);
        assert.doesNotMatch(r.text, /restart\)|Content unavailable/);
        assert.match(r.text, /^Not stored: /);
    }
    // No time limit (null) never claims retention.
    assert.notEqual(whyNotStored({ ...base, messageId: idAt(now - 2 * DAY), retentionDays: null }).code, 'retention');
});

test('describeDeleter: our bot with the feature, a moderator, the author, unknown with the reason', () => {
    assert.equal(describeDeleter({ source: 'bot', byTag: 'Bearmeadow Utility', label: 'stale go-live cleanup', file: 'core/stream-manager.js' }),
        'Bearmeadow Utility (stale go-live cleanup — stream-manager)');
    assert.equal(describeDeleter({ source: 'moderator', byTag: 'mod', byId: MOD, reason: 'spam' }), `mod (${MOD})\nReason: spam`);
    assert.match(describeDeleter({ source: 'moderator', byTag: 'mod', byId: MOD, uncertain: true }), /most likely/);
    assert.equal(describeDeleter({ source: 'author' }), 'The author (self-delete)');
    assert.equal(describeDeleter({ source: 'unknown', why: 'no audit-log access: x' }), 'Unknown (no audit-log access: x)');
    assert.equal(describeDeleter(null), 'Unknown');
});

test('snowflakeTime decodes the send time', () => {
    const t = Date.parse('2026-11-21T10:00:00Z');
    assert.equal(snowflakeTime(idAt(t)), t);
    assert.equal(snowflakeTime('abc'), null);
});

// ---------------------------------------------------------------- migration 488 (fake db: guards, no DDL twice)

test('migration 488: adds the columns, drops only covered duplicate indexes, disables the bot-wide limit; idempotent', async () => {
    const cols = new Set(['id', 'message_id', 'content']);
    const idx = new Set(['idx_message_id_unique', 'idx_message', 'idx_timestamp', 'idx_retention_timestamp']);
    const ddl = [];
    let policy = null;
    const db = {
        async execute(sql, params = []) {
            if (/information_schema\.TABLES/.test(sql)) return [[{ 1: 1 }]];
            if (/information_schema\.COLUMNS/.test(sql)) return [cols.has(params[1]) ? [{ 1: 1 }] : []];
            if (/information_schema\.STATISTICS/.test(sql)) return [idx.has(params[1]) ? [{ 1: 1 }] : []];
            if (/ADD COLUMN `(\w+)`/.test(sql)) { cols.add(sql.match(/ADD COLUMN `(\w+)`/)[1]); ddl.push(sql); return [{}]; }
            if (/DROP INDEX `(\w+)`/.test(sql)) { idx.delete(sql.match(/DROP INDEX `(\w+)`/)[1]); ddl.push(sql); return [{}]; }
            if (/data_retention_policy/.test(sql)) { policy = { enabled: 0, notes: params[0] }; return [{}]; }
            throw new Error(`unexpected SQL ${sql}`);
        },
    };
    const log = console.log; console.log = () => {};
    try { await migrate488(db); } finally { console.log = log; }
    for (const [c] of COLUMNS) assert.ok(cols.has(c), c);
    assert.deepEqual([...idx].sort(), ['idx_message_id_unique', 'idx_timestamp']);
    assert.equal(policy.enabled, 0);
    assert.match(policy.notes, /No bot-wide limit/);
    assert.ok(RETENTION_NOTE.length <= 255, `notes fit data_retention_policy.notes VARCHAR(255): ${RETENTION_NOTE.length}`);
    const n = ddl.length;
    console.log = () => {};
    try { await migrate488(db); } finally { console.log = log; }
    assert.equal(ddl.length, n, 'second run changes nothing');
    assert.equal(DUPLICATE_INDEXES.length, 2);
});

// ---------------------------------------------------------------- interaction replies (@original)

const INTERACTION_ID = '1573551150832025943';
// Shaped like an interaction token: base64("interaction:<id>:<secret>"). Not a real token.
const FAKE_ITOKEN = Buffer.from(`interaction:${INTERACTION_ID}:${'s'.repeat(40)}`).toString('base64url');

test('interaction tokens: the interaction id and a one-way key, never the token', () => {
    const it = interactionTokenInfo(FAKE_ITOKEN);
    assert.equal(it.interactionId, INTERACTION_ID);
    assert.match(it.tokenKey, /^[0-9a-f]{32}$/);
    assert.equal(interactionTokenInfo('sekrit-webhook-token'), null, 'a channel webhook token is not an interaction token');
    const orig = parseDeleteRequest('DELETE', `/webhooks/${BOT_ID}/${FAKE_ITOKEN}/messages/@original`);
    assert.deepEqual({ ...orig, tokenKey: undefined }, { kind: 'interaction', channelId: null, webhookId: BOT_ID, appId: BOT_ID, messageIds: [],
        original: true, interactionId: INTERACTION_ID, tokenKey: undefined });
    assert.ok(!JSON.stringify(orig).includes(FAKE_ITOKEN), 'the token is never kept');
    const byId = parseDeleteRequest('DELETE', `/webhooks/${BOT_ID}/${FAKE_ITOKEN}/messages/${MSG}?thread_id=1`);
    assert.deepEqual(byId.messageIds, [MSG]);
    assert.equal(byId.appId, BOT_ID);
    assert.equal(parseDeleteRequest('DELETE', `/webhooks/${BOT_ID}/sekrit/messages/@original`), null, 'only interaction webhooks have @original');
});

test('reply responses and the reply MESSAGE_CREATE say which message @original is', () => {
    const it = interactionTokenInfo(FAKE_ITOKEN);
    assert.deepEqual(parseReplyResponse('PATCH', `/webhooks/${BOT_ID}/${FAKE_ITOKEN}/messages/@original`, { id: MSG, channel_id: CHANNEL }),
        { tokenKey: it.tokenKey, interactionId: INTERACTION_ID, messageId: MSG, channelId: CHANNEL });
    assert.deepEqual(parseReplyResponse('POST', `/interactions/${INTERACTION_ID}/${FAKE_ITOKEN}/callback`, { resource: { message: { id: MSG, channel_id: CHANNEL } } }),
        { tokenKey: it.tokenKey, interactionId: INTERACTION_ID, messageId: MSG, channelId: CHANNEL });
    assert.equal(parseReplyResponse('POST', `/interactions/${INTERACTION_ID}/${FAKE_ITOKEN}/callback`, null).messageId, null, 'no with_response: id unknown');
    assert.equal(parseReplyResponse('DELETE', `/webhooks/${BOT_ID}/${FAKE_ITOKEN}/messages/@original`, null), null);

    let t = 0;
    const idx = createReplyIndex({ ttlMs: 1000, now: () => t });
    idx.note({ tokenKey: it.tokenKey, interactionId: INTERACTION_ID });        // callback without with_response
    assert.equal(idx.resolve({ tokenKey: it.tokenKey }), null);
    idx.note({ interactionId: INTERACTION_ID, messageId: MSG, channelId: CHANNEL });   // the reply's MESSAGE_CREATE
    assert.deepEqual(idx.resolve({ tokenKey: it.tokenKey }), { messageId: MSG, channelId: CHANNEL });
    t = 5000;
    assert.equal(idx.resolve({ tokenKey: it.tokenKey }), null, 'expires with the token');
});

test('REST hook: deleteReply() (@original) is recorded by message id with the bot as deleter; unresolved, under the interaction', async () => {
    const redis = fakeRedis();
    const store = createDeleteStore({ getRedis: async () => redis });
    const replies = createReplyIndex();
    const proto = {
        async resolveRequest(req) { return { url: `https://discord.com/api/v10${req.fullRoute}`, fetchOptions: { method: req.method, headers: {} } }; },
        async request(opts) { return opts.method === 'PATCH' ? { id: MSG, channel_id: CHANNEL } : null; },
    };
    wrapRestPrototype(proto, { store, replies });

    // editReply() returned the message, then deleteReply().
    const edited = await proto.request({ method: 'PATCH', fullRoute: `/webhooks/${BOT_ID}/${FAKE_ITOKEN}/messages/@original`, auth: false });
    assert.equal(edited.id, MSG, 'the response is returned untouched');
    await proto.resolveRequest({ method: 'DELETE', fullRoute: `/webhooks/${BOT_ID}/${FAKE_ITOKEN}/messages/@original`, auth: false });
    const rec = await store.lookup(MSG);
    assert.equal(rec.b, BOT_ID, 'no Authorization header: the application in the route is the bot');
    assert.equal(rec.c, CHANNEL);
    assert.equal(rec.k, 'interaction');
    assert.ok(![...redis.data.values()].some((v) => v.includes(FAKE_ITOKEN) || v.includes(interactionTokenInfo(FAKE_ITOKEN).tokenKey)), 'neither the token nor its key is shared');

    // A reply nobody saw yet: kept under the interaction id for the delete log to find from interactionMetadata.
    const other = Buffer.from(`interaction:1573551150832027054:${'t'.repeat(40)}`).toString('base64url');
    await proto.resolveRequest({ method: 'DELETE', fullRoute: `/webhooks/${BOT_ID}/${other}/messages/@original`, auth: false });
    assert.equal((await store.lookup('i:1573551150832027054')).b, BOT_ID);

    // The process-wide index is fed by saveMessage for every interaction reply.
    noteInteractionMessage({ id: '1573551150832028165', channelId: CHANNEL, interactionMetadata: { id: '1573551150832029276' } });
    assert.deepEqual(replyIndex.resolve({ interactionId: '1573551150832029276' }), { messageId: '1573551150832028165', channelId: CHANNEL });
});

// ---------------------------------------------------------------- delete-log noise

test(`self-cleanup: a bot's own reply it deleted within ${SELF_CLEANUP_WINDOW_MS / 1000}s is not posted; everything else is`, () => {
    assert.equal(SELF_CLEANUP_WINDOW_MS, 60_000);
    const sentAt = 1_000_000;
    const own = { source: 'bot', byId: BOT_ID, file: 'core/prefix-command-manager.js', label: 'prefix commands' };
    const q = (o) => isSelfCleanup({ isBot: true, authorId: BOT_ID, attribution: own, sentAt, deletedAt: sentAt + 8_000, content: 'This command needs a subcommand.', ...o });
    assert.equal(q({}), true, 'a "needs a subcommand" hint removed after 8 s');
    assert.equal(q({ deletedAt: sentAt + SELF_CLEANUP_WINDOW_MS }), true, 'at the window edge');
    assert.equal(q({ deletedAt: sentAt + SELF_CLEANUP_WINDOW_MS + 1 }), false, 'older than the window: logged');
    assert.equal(q({ isBot: false, authorId: '1' }), false, 'a member message: always logged');
    assert.equal(q({ attribution: { source: 'moderator', byId: '9' } }), false, 'a person deleted it: logged');
    assert.equal(q({ attribution: { source: 'unknown' } }), false);
    assert.equal(q({ attribution: { ...own, byId: '1440571406256439927' } }), false, 'another of our bots deleted it: logged');
    assert.equal(q({ attribution: { source: 'bot', byId: BOT_ID, file: 'core/stream-manager.js', label: 'go-live ended' } }), false, 'go-live cleanup: always logged');
    assert.equal(q({ attribution: { source: 'bot', byId: BOT_ID, file: 'utils/announcer.js', label: 'announcer' } }), false, 'announcements: always logged');
    assert.equal(q({ content: null, embedText: '**someone is LIVE on Twitch!**' }), false, 'a go-live post: always logged');
    assert.equal(q({ attribution: { source: 'author' } }), true, 'another bot (audit log: no moderator) removing its own reply');
    assert.equal(q({ webhookId: '1440571406256439816', attribution: { source: 'author' } }), false, 'a channel webhook post: logged');
    assert.equal(q({ webhookId: BOT_ID }), true, 'an interaction reply (webhook id = the application = the bot)');
    assert.equal(q({ sentAt: null }), false);
    assert.equal(isAnnouncementDeletion({ file: 'jobs/cross-network-scheduler.js' }), true);
    assert.equal(isAnnouncementDeletion({ file: 'core/cooldown-manager.js', content: 'Slow down! Try again in 3s.' }), false);
});

test('logMessageDelete applies the self-cleanup rule after attribution, still marking the row deleted', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'core/log-manager.js'), 'utf8');
    const start = src.indexOf('async function logMessageDelete');
    const body = src.slice(start, src.indexOf('\nasync function ', start + 10));
    const attr = body.indexOf('attributeDeletion(');
    const rule = body.indexOf('isSelfCleanup(');
    const send = body.indexOf("sendLogEmbed(guild, 'messageDelete'");
    assert.ok(attr > 0 && attr < rule && rule < send, 'attribute, then the rule, then the post');
    const branch = body.slice(rule, body.indexOf('return;', rule));
    assert.match(branch, /markMessagesDeleted\(\[messageId\], 'DELETE', deletionForRow\(attribution\)\)/, 'the row keeps who deleted it');
});
