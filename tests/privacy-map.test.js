/*
 * The privacy table map (core/privacy-map.js, 2026-11-22): every (table, column) that may name a person is classified
 * for /privacy export and delete. DB-free: checked against tests/fixtures/privacy-schema-columns.json, a names-only
 * snapshot of the production schema (refresh it with scripts/privacy/schema-snapshot.mjs). The same check runs against
 * the migrated CI database in tests/privacy-map-db.test.js, so a new migration's table fails CI until it is classified.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTOR_COLUMN, TABLE_MAP, KEPT_KEYS, PLAN_TABLE_NOTES, moduleTables } from '../core/privacy-map.js';
import {
    DELETE_PLAN, ANONYMISE_PLAN, EXPORT_EXTRA, MODULE_TABLES, KEPT_TEXT, KEPT_CATEGORIES, classifyTable, unclassifiedColumns,
} from '../core/privacy-tables.js';
import { PLATFORM_TABLES, platformExport, platformDelete } from '../core/platform-account-privacy.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const snapshot = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/privacy-schema-columns.json'), 'utf8')).tables;
const unclassified = unclassifiedColumns;

test('every column that may name a person, in every table of the schema snapshot, is classified', () => {
    assert.ok(Object.keys(snapshot).length > 400, 'the snapshot covers the schema');
    assert.deepEqual(unclassified(snapshot), [], 'classify these in core/privacy-map.js');
});

test('a new table with a member column fails the check until it is classified', () => {
    assert.deepEqual(unclassified({ brand_new_feature: ['id', 'guild_id', 'user_id'] }), ['brand_new_feature.user_id']);
    assert.deepEqual(unclassified({ brand_new_feature: ['signer_user_id'] }), ['brand_new_feature.signer_user_id']);
    assert.deepEqual(unclassified({ brand_new_feature: ['created_by', 'moderator_id'] }), [], 'staff columns are covered by the actor rule');
});

test('map entries name columns that exist (no stale entries)', () => {
    const stale = [];
    for (const [t, e] of Object.entries(TABLE_MAP)) {
        if (!snapshot[t]) continue;   // a table the snapshot does not have (new migration): checked by the DB test
        for (const c of [...e.columns, ...(e.other || [])]) if (!snapshot[t].includes(c)) stale.push(`${t}.${c}`);
    }
    for (const [t, n] of Object.entries(PLAN_TABLE_NOTES)) for (const c of n.columns) if (snapshot[t] && !snapshot[t].includes(c)) stale.push(`${t}.${c}`);
    assert.deepEqual(stale, []);
});

test('every action is known; keep entries say why; KEPT_TEXT has exactly the KEPT_KEYS', () => {
    const actions = new Set(['delete', 'anonymise', 'keep', 'safety', 'secret', 'module', 'none']);
    for (const [t, e] of Object.entries(TABLE_MAP)) {
        assert.ok(actions.has(e.action), `${t}: ${e.action}`);
        if (e.action === 'keep') assert.ok(KEPT_KEYS.includes(e.kept), `${t} names a kept category`);
        if (e.action === 'none') assert.ok(e.why, `${t} says what the columns are`);
        if (e.action === 'module') assert.ok(['platform', 'streambot', 'greenhouse', 'ownvoice', 'follows', 'sprite'].includes(e.module), t);
        if (e.action === 'anonymise') assert.ok(e.set?.length, t);
    }
    assert.deepEqual(Object.keys(KEPT_TEXT).sort(), [...KEPT_KEYS].sort());
    assert.equal(KEPT_CATEGORIES.length, KEPT_KEYS.length);
});

test('the merged lists: map deletes are delete steps, new export columns are discovered, secrets and safety are withheld', () => {
    const steps = new Set(DELETE_PLAN.map((p) => `${p.table}.${p.column}`));
    for (const s of ['birthday_card_signatures.signer_user_id', 'schedule_users.discord_id', 'leveling.user_id', 'reminders.user_id', 'member_activity_totals.user_id', 'lfg_posts.creator_id']) {
        assert.ok(steps.has(s), s);
    }
    const extra = new Set(EXPORT_EXTRA.flatMap((e) => e.columns.map((c) => `${e.table}.${c}`)));
    for (const s of ['birthday_card_signatures.signer_user_id', 'invite_tracking.inviter_id', 'cah_decks.owner_user_id', 'polls.creator_id', 'steam_game_nights.host_id', 'dnd_campaigns.dm_user_id', 'dnd_party_invites.invited_user_id', 'form_replies.sender_id', 'form_replies.recipient_id', 'custom_bots.owner_user_id']) {
        assert.ok(extra.has(s), `${s} is exported`);
    }
    assert.equal(classifyTable('stream_keys'), 'secret');
    assert.equal(classifyTable('stream_destinations'), 'secret');
    assert.equal(classifyTable('invite_tracking'), 'safety');
    assert.equal(classifyTable('network_member_activity'), 'safety');
    assert.ok(ANONYMISE_PLAN.some((p) => p.table === 'cah_decks' && p.set.includes('owner_user_id')));
});

test('module tables are never Discord-id delete steps, and the platform module covers its tables', () => {
    for (const p of DELETE_PLAN) assert.ok(!MODULE_TABLES.has(p.table), `${p.table} is a module table`);
    const platform = new Set(moduleTables('platform'));
    for (const spec of PLATFORM_TABLES) {
        const e = TABLE_MAP[spec.table];
        assert.ok(platform.has(spec.table) || (e && (e.other || []).includes(spec.column)), `${spec.table} is classified for the platform module`);
    }
    // The Twitch analytics viewer tables named in the audit.
    for (const t of ['twitch_chat_message_samples', 'twitch_ai_mod_queue', 'twitch_chat_notifications', 'twitch_chatter_sightings']) {
        assert.ok(PLATFORM_TABLES.some((s) => s.table === t), t);
    }
});

test('the kept-data wording is current (no "at most 90 days" for logged deleted messages)', () => {
    assert.ok(!KEPT_CATEGORIES.join('\n').includes('at most 90 days'));
    assert.match(KEPT_TEXT.deleted_messages, /removed 7 days after CertiFried leaves/);
});

test('ACTOR_COLUMN covers staff columns and not subject columns', () => {
    for (const c of ['created_by', 'moderator_id', 'moderator_user_id', 'reviewed_by_discord_id', 'created_by_id', 'submitted_by_user_id']) assert.ok(ACTOR_COLUMN.test(c), c);
    for (const c of ['user_id', 'signer_user_id', 'creator_id', 'owner_user_id', 'host_id']) assert.ok(!ACTOR_COLUMN.test(c), c);
});

// ── core/platform-account-privacy.js with a fake db ─────────────────────────────────────────────

function fakeDb(handlers) {
    const calls = [];
    return {
        calls,
        async query(sql, params) {
            calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
            for (const [re, fn] of handlers) if (re.test(sql)) return fn(sql, params);
            return /^\s*(DELETE|UPDATE)/i.test(sql) ? [{ affectedRows: 0 }] : [[]];
        },
    };
}

test('platform export: rows by Twitch id, moderation tables as counts, bad ids dropped, tokes sign-ins without tokens', async () => {
    const db = fakeDb([
        [/FROM `twitch_chat_message_samples`/, () => [[{ id: 1, chatter_user_id: '111', message_text: 'hi' }]]],
        [/COUNT\(\*\) AS n FROM `twitch_mod_actions`/, () => [[{ n: 2 }]]],
        [/COUNT\(\*\) AS n FROM `kbd_banlist`/, (s, p) => [[{ n: p.includes('kick') ? 1 : 0 }]]],
        [/SELECT DISTINCT c.user_id FROM tokes_platform_connections/, (s, p) => [p[0] === 'kick' ? [{ user_id: 7 }] : []]],
        [/FROM tokes_platform_connections WHERE user_id IN/, () => [[{ id: 3, user_id: 7, platform: 'kick', platform_id: '999', scopes: 'chat:read' }]]],
    ]);
    const out = await platformExport(db, [{ platform: 'twitch', id: '111' }, { platform: 'kick', id: '999' }, { platform: 'twitch', id: "1' OR 1=1" }, { platform: 'youtube', id: 'x' }]);
    assert.equal(out.tables.twitch_chat_message_samples.total, 1);
    assert.equal(out.withheld.twitch_mod_actions, 2);
    assert.equal(out.withheld.kbd_banlist, 1);
    assert.ok(out.tables.tokes_platform_connections);
    for (const c of db.calls) assert.ok(!JSON.stringify(c.params).includes('OR 1=1'), 'a malformed id never reaches SQL');
    assert.ok(!db.calls.some((c) => /access_token|refresh_token/.test(c.sql)), 'tokens are never selected');
    // Twitch-only tables are not queried with the Kick id.
    assert.ok(!db.calls.some((c) => /twitch_chat_message_samples/.test(c.sql) && JSON.stringify(c.params).includes('999')));
});

test('platform delete: deletes viewer rows, never moderation rows, and the tokes user (not the shared bot account)', async () => {
    const db = fakeDb([
        [/^\s*DELETE FROM `twitch_chatter_sightings`/, () => [{ affectedRows: 4 }]],
        [/SELECT DISTINCT c.user_id FROM tokes_platform_connections/, (s, p) => [p[0] === 'twitch' ? [{ user_id: 5 }] : []]],
        [/DELETE FROM tokes_users/, () => [{ affectedRows: 1 }]],
    ]);
    const { deleted } = await platformDelete(db, [{ platform: 'twitch', id: '222' }]);
    assert.equal(deleted.twitch_chatter_sightings, 4);
    assert.equal(deleted.tokes_users, 1);
    assert.ok(!db.calls.some((c) => /DELETE FROM `(twitch_mod_actions|twitch_ai_mod_queue|kbd_banlist)`/.test(c.sql)), 'moderation records stay');
    assert.ok(db.calls.some((c) => /is_bot_account = 1/.test(c.sql)), 'the bot account is excluded');
    assert.deepEqual(await platformDelete(db, []), { deleted: {} });
});

test('the /privacy delete prompt shows every kept category in whole lines under the field limit', async () => {
    const { keptFields } = await import('../commands/tools/privacy.js');
    const fields = keptFields(KEPT_CATEGORIES);
    assert.ok(fields.length >= 2);
    for (const f of fields) assert.ok(f.value.length <= 1024);
    assert.equal(fields.map((f) => f.value).join('\n').split('\n').length, KEPT_CATEGORIES.length, 'no category cut');
});

// ---- translation opt-out is a privacy record: /privacy delete keeps it, so the opt-out survives ----
test('translation_user_prefs is kept as a privacy record (the opt-out must survive /privacy delete)', () => {
    assert.equal(TABLE_MAP.translation_user_prefs.action, 'keep');
    assert.equal(TABLE_MAP.translation_user_prefs.kept, 'privacy_records');
    assert.deepEqual(TABLE_MAP.translation_user_prefs.columns, ['user_id']);
    assert.equal(TABLE_MAP.voice_transcription_optouts.kept, TABLE_MAP.translation_user_prefs.kept);
});
