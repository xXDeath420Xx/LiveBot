import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODERATE_V2_SCOPES, moderateAction, modActionRow, handleModerate } from '../core/twitch-moderate.js';
import { normaliseModerate, attachModeration } from '../core/stream-bot/moderation/index.js';
import { STREAM_BOT_SCOPES } from '../core/stream-bot/scopes.js';
import { memModStore, fakeBox, publish } from './fixtures/wave-b-fakes.js';

/*
 * Wave B: EventSub channel.moderate v2 (core/twitch-moderate.js, core/twitch-eventsub-manager.js, the stream bot moderation
 * log). Fakes only: no subscription is created at Twitch and no database is touched.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const base = { broadcaster_user_id: '900', moderator_user_id: '11', moderator_user_login: 'quietmod', moderator_user_name: 'QuietMod' };

test('the action is read from its own object: timeout, delete, blocked terms, unban requests, slow mode, shared chat', () => {
    const t = moderateAction({ ...base, action: 'timeout', timeout: { user_id: '5', user_login: 'spammer', user_name: 'Spammer', reason: 'spam', expires_at: new Date(Date.now() + 600_000).toISOString() } });
    assert.equal(t.action, 'timeout');
    assert.equal(t.target.login, 'spammer');
    assert.ok(t.seconds >= 599 && t.seconds <= 600);
    const d = moderateAction({ ...base, action: 'delete', delete: { user_id: '5', user_login: 'spammer', message_id: 'abc', message_body: 'buy followers' } });
    assert.deepEqual(d.detail, { message: 'buy followers', messageId: 'abc' });
    assert.deepEqual(moderateAction({ ...base, action: 'add_blocked_term', automod_terms: { action: 'add', list: 'blocked', terms: ['free followers'] } }).detail.terms, ['free followers']);
    const u = moderateAction({ ...base, action: 'approve_unban_request', unban_request: { is_approved: true, user_id: '6', user_login: 'sorry', moderator_message: 'ok' } });
    assert.equal(u.detail.approved, true);
    assert.equal(moderateAction({ ...base, action: 'slow', slow: { wait_time_seconds: 30 } }).seconds, 30);
    assert.equal(moderateAction({ ...base, action: 'shared_chat_ban', source_broadcaster_user_id: '777', shared_chat_ban: { user_id: '8' } }).sharedFrom, '777');
    assert.equal(moderateAction({ action: 'ban' }), null);
});

test('twitch_mod_actions: actions channel.ban, channel.unban and chat clears already record are skipped; others are written', async () => {
    for (const a of ['ban', 'timeout', 'unban', 'untimeout', 'clear']) assert.equal(modActionRow(moderateAction({ ...base, action: a, [a]: { user_id: '5' } })), null, a);
    const calls = [];
    const db = { execute: async (sql, p) => { calls.push([sql, p]); return [{}]; } };
    assert.equal(await handleModerate({ ...base, action: 'vip', vip: { user_id: '5', user_login: 'friend' } }, { db }), 'moderate_ingested');
    assert.match(calls[0][0], /INSERT INTO twitch_mod_actions/);
    assert.equal(calls[0][1][1], 'vip');
    assert.equal(await handleModerate({ ...base, action: 'ban', ban: { user_id: '5' } }, { db }), 'moderate_already_recorded');
    assert.equal(calls.length, 1);
});

test('the subscription: version 2, scope-gated on every scope Twitch requires, which both grants now ask for', () => {
    const src = read('core/twitch-eventsub-manager.js');
    assert.match(src, /\{ name: 'channel\.moderate', version: '2',\n\s+condition: \(b\) => \(\{ broadcaster_user_id: String\(b\.id\), moderator_user_id: String\(b\.id\) \}\),\n\s+scope: \[\.\.\.MODERATE_V2_SCOPES\],/);
    assert.match(src, /required\.every\(s => scopeSatisfied\(auth\.scopes, s\)\)/, 'every listed scope is needed (an older grant gets no subscription)');
    const has = (list, s) => list.includes(s) || list.includes(s.replace(':read:', ':manage:'));
    for (const s of MODERATE_V2_SCOPES) assert.ok(has(STREAM_BOT_SCOPES, s), `stream bot grant: ${s}`);
    const analytics = [...read('dashboard/routes/auth-twitch-broadcaster.js').matchAll(/'((?:moderator|channel|user|moderation):[a-z_:]+)'/g)].map((m) => m[1]);
    for (const s of MODERATE_V2_SCOPES) assert.ok(has(analytics, s), `analytics grant: ${s}`);
});

test('the stream bot turns it into "mod.action" and keeps it in the moderation log; a delete marks the chat history line', async () => {
    const ev = normaliseModerate('channel.moderate', { ...base, action: 'warn', warn: { user_id: '5', user_login: 'loud', reason: 'calm down' } });
    assert.equal(ev.type, 'mod.action');
    assert.equal(ev.metadata.moderator, 'QuietMod');
    assert.equal(normaliseModerate('channel.ban', base), null);
    const f = fakeBox();
    const ms = memModStore();
    const mod = await attachModeration(f.box, { modStore: ms });
    await mod.saveSettings(f.profile, { history: { on: true } });
    await publish(f.box, { platform: 'twitch', type: 'chat', channelId: '900000001', user: { id: '5', login: 'loud', roles: [] }, message: 'LOUD', metadata: { messageId: 'abc' } });
    await publish(f.box, { ...normaliseModerate('channel.moderate', { ...base, broadcaster_user_id: '900000001', action: 'delete', delete: { user_id: '5', user_login: 'loud', message_id: 'abc', message_body: 'LOUD' } }) });
    const row = ms.s.logs.find((l) => l.kind === 'twitch');
    assert.equal(row.action, 'delete');
    assert.equal(row.actor, 'QuietMod');
    assert.equal(ms.s.chat[0].removed, 'mod');
});
