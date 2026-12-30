import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    TWITCH_ADDED, KICK_ADDED, kickAddedEnabled, PLAN_LABELS, missingFrom, reconnectPrompt, permissionsBanner, serverItems,
} from '../core/stream-bot/scope-plan.js';
import { STREAM_BOT_SCOPES, FORBIDDEN_SCOPES, REAPPROVE, reapproveNeeded, coverage } from '../core/stream-bot/scopes.js';
import { KICK_BASE_SCOPES, KICK_CHANNEL_BOT_SCOPES, kickScopesFor, KICK_SCOPE_LABELS, missingKickScopes } from '../core/stream-bot/kick-scopes.js';
import { ALLOWED_GOOGLE_SCOPES, BOT_SCOPES as YT_BOT_SCOPES, VIEWER_SCOPES as YT_VIEWER_SCOPES } from '../core/stream-bot/youtube/config.js';
import { grantFor } from '../core/stream-bot/channel-grant.js';
import { LATER_SCOPES, scopeRows } from '../dashboard/services/stream-bot-view.js';
import { bannerFor } from '../dashboard/routes/stream-bot-permissions.js';

/*
 * The 2026-11-23 scope plan (core/stream-bot/scope-plan.js): which sign-in asks for each added scope, the "Reconnect to enable"
 * prompt and the "CertiFried needs updated permissions" banner. DB-free (fake store and db).
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('scope lists: every Stream bot addition is requested, labelled and re-approvable; nothing forbidden', () => {
    for (const s of TWITCH_ADDED.streamBot) {
        assert.ok(STREAM_BOT_SCOPES.includes(s), `requested: ${s}`);
        assert.ok(REAPPROVE.some((r) => r.scope === s), `re-approve label: ${s}`);
        assert.ok(PLAN_LABELS[s], `plan label: ${s}`);
        assert.equal(REAPPROVE.find((r) => r.scope === s).label, PLAN_LABELS[s], `same words on both lists: ${s}`);
    }
    assert.ok(STREAM_BOT_SCOPES.includes('user:read:follows'), 'owner lifted the follows ban on 2026-11-23');
    assert.equal(FORBIDDEN_SCOPES.includes('user:read:follows'), false);
    for (const s of FORBIDDEN_SCOPES) assert.equal(STREAM_BOT_SCOPES.includes(s), false, s);
    assert.equal(new Set(STREAM_BOT_SCOPES).size, STREAM_BOT_SCOPES.length, 'no duplicates');
    // Every feature the Stream bot grant knows stays covered by the full grant.
    for (const f of coverage({ streamBot: STREAM_BOT_SCOPES })) assert.equal(f.covered, true, f.key);
    assert.deepEqual(reapproveNeeded(STREAM_BOT_SCOPES), []);
    const rows = scopeRows();
    assert.deepEqual(rows.filter((r) => r.later).map((r) => r.scope), Object.keys(LATER_SCOPES));
});

test('"Not used yet" on Connections is true: every other permission is named in the code that uses it, that one is not', () => {
    // The scope lists themselves and the sign-ins that ask for them say nothing about use.
    const lists = /core\/stream-bot\/(scopes|scope-plan)\.js$|routes\/auth-twitch-(streambot|broadcaster|write)\.js$|services\/stream-bot-view\.js$/;
    const files = ['core', 'services', 'dashboard/routes', 'dashboard/services'].flatMap((d) => fs.readdirSync(path.join(ROOT, d), { recursive: true }).map((f) => `${d}/${String(f).replaceAll('\\', '/')}`)).filter((f) => f.endsWith('.js') && !lists.test(f));
    const code = files.map(read).join('\n').replace(/^\s*(\/\/|\*).*$/gm, '');
    const named = (s) => code.includes(`'${s}'`);
    assert.deepEqual(STREAM_BOT_SCOPES.filter((s) => !LATER_SCOPES[s] && !named(s) && !named(s.replace(':manage:', ':read:'))), [], 'a permission nothing uses must say so');
    assert.deepEqual(Object.keys(LATER_SCOPES).filter(named), [], 'one that is used must not say "Not used yet"');
});

test('scope lists: channel.moderate v2 is fully covered by the Stream bot grant and by the analytics grant', () => {
    // Twitch: channel.moderate v2 needs (read or manage) blocked_terms, chat_settings, unban_requests, banned_users,
    // chat_messages, warnings, plus moderator:read:moderators and moderator:read:vips.
    const need = ['blocked_terms', 'chat_settings', 'unban_requests', 'banned_users', 'chat_messages', 'warnings'];
    const has = (list, x) => list.includes(`moderator:read:${x}`) || list.includes(`moderator:manage:${x}`);
    for (const x of need) assert.ok(has(STREAM_BOT_SCOPES, x), `stream bot: ${x}`);
    for (const s of ['moderator:read:moderators', 'moderator:read:vips']) assert.ok(STREAM_BOT_SCOPES.includes(s));
    const broadcaster = read('dashboard/routes/auth-twitch-broadcaster.js');
    const analytics = [...broadcaster.matchAll(/'((?:moderator|channel|user|moderation|bits|clips):[a-z_:]+)'/g)].map((m) => m[1]);
    for (const s of TWITCH_ADDED.analytics) assert.ok(analytics.includes(s), `analytics grant asks for ${s}`);
    for (const x of need) assert.ok(has(analytics, x), `analytics: ${x}`);
    const write = read('dashboard/routes/auth-twitch-write.js');
    for (const s of TWITCH_ADDED.write) assert.match(write, new RegExp(`'${s}'`), `write grant asks for ${s}`);
});

test('Kick: the added scopes join the sign-in only once the owner switches them on (portal first)', () => {
    assert.deepEqual(kickScopesFor({}), [...KICK_BASE_SCOPES]);
    assert.deepEqual(kickScopesFor({ KICK_SCOPES_2026_11: '1' }), [...KICK_BASE_SCOPES, ...KICK_ADDED]);
    assert.equal(kickAddedEnabled({ KICK_SCOPES_2026_11: 'yes' }), false, 'only exactly 1');
    for (const s of KICK_ADDED) assert.ok(KICK_SCOPE_LABELS[s], `label: ${s}`);
    // Without the switch (CI), an existing sign-in is not told it lacks kicks:read.
    if (!kickAddedEnabled()) {
        assert.deepEqual([...KICK_CHANNEL_BOT_SCOPES], [...KICK_BASE_SCOPES]);
        assert.deepEqual(missingKickScopes(KICK_BASE_SCOPES), []);
    }
    // The sign-in route reads the shared list.
    assert.match(read('dashboard/routes/auth-tokes-bot.js'), /KICK_CHANNEL_BOT_SCOPES\.join\(' '\)/);
});

test('YouTube: nothing added while Google verifies (the stream bot and viewer sign-ins ask for what they did before)', () => {
    assert.equal(ALLOWED_GOOGLE_SCOPES.length, 2);
    assert.deepEqual([...YT_BOT_SCOPES], [ALLOWED_GOOGLE_SCOPES[0]]);
    assert.deepEqual([...YT_VIEWER_SCOPES], [ALLOWED_GOOGLE_SCOPES[1]]);
    assert.doesNotMatch(read('core/stream-bot/scope-plan.js'), /googleapis|youtube\./);
});

test('missing scope → reconnect prompt', () => {
    const old = STREAM_BOT_SCOPES.filter((s) => !TWITCH_ADDED.streamBot.includes(s));
    assert.deepEqual(missingFrom(old, TWITCH_ADDED.streamBot), [...TWITCH_ADDED.streamBot]);
    assert.deepEqual(missingFrom(STREAM_BOT_SCOPES, TWITCH_ADDED.streamBot), []);
    assert.deepEqual(missingFrom(null, ['user:read:follows']), [], 'unknown grant: nothing claimed missing');
    assert.deepEqual(missingFrom('moderator:manage:vips', ['moderator:read:vips']), [], 'manage satisfies read');
    assert.equal(reconnectPrompt('twitch', 'the following list', 'user:read:follows', old), 'Reconnect Twitch to enable the following list.');
    assert.equal(reconnectPrompt('twitch', null, 'moderator:manage:unban_requests', old), 'Reconnect Twitch to enable Unban requests in Studio Web.');
    assert.equal(reconnectPrompt('twitch', 'x', 'user:read:follows', STREAM_BOT_SCOPES), null);
    assert.equal(reconnectPrompt('kick', null, 'kicks:read', ['user:read']), 'Reconnect Kick to enable KICKs gifts and leaderboards.');
});

test('the banner: shows what reconnecting turns on, one Reconnect link per platform, nothing when up to date', () => {
    const old = STREAM_BOT_SCOPES.filter((s) => !TWITCH_ADDED.streamBot.includes(s));
    const b = permissionsBanner({ twitch: { scopes: old, wanted: STREAM_BOT_SCOPES, extraLabels: reapproveNeeded(old) } });
    assert.equal(b.show, true);
    assert.equal(b.title, 'CertiFried needs updated permissions for new features');
    assert.match(b.text, /^Reconnect Twitch to turn them on\./);
    assert.equal(b.items.length, 1);
    assert.equal(b.items[0].href, '/auth/twitch/streambot');
    assert.ok(b.items[0].enables.includes('Following list and follow-back check'));
    assert.equal(b.items[0].enables.filter((l) => l === 'Full moderation history from Twitch').length, 1, 'one label for two scopes');
    assert.ok(!b.items[0].enables.some((l) => /:/.test(l)), 'plain words, not scope names');
    assert.equal(permissionsBanner({ twitch: { scopes: STREAM_BOT_SCOPES, wanted: STREAM_BOT_SCOPES, extraLabels: [] } }).show, false);
    assert.equal(permissionsBanner({}).show, false);
    const both = permissionsBanner({ twitch: { scopes: old, wanted: STREAM_BOT_SCOPES }, kick: { scopes: ['user:read'], wanted: ['user:read', 'kicks:read'], labels: KICK_SCOPE_LABELS } });
    assert.deepEqual(both.items.map((i) => i.platform), ['twitch', 'kick']);
    assert.match(both.text, /Reconnect Twitch and Kick/);
    assert.equal(both.items[1].href, '/tokes-bot/auth/kick?returnTo=/stream/bot/connections');
    assert.deepEqual(both.items[1].enables, ['KICKs gifts and leaderboards']);
    // A long list is cut to 8 with a count of the rest.
    const many = permissionsBanner({ twitch: { scopes: ['user:bot'], wanted: STREAM_BOT_SCOPES, extraLabels: reapproveNeeded(['user:bot']) } });
    assert.equal(many.items[0].enables.length, 8);
    assert.ok(many.items[0].more > 0);
});

test('bannerFor: reads the Stream bot grant and Kick sign-ins with a fake store and db; never throws', async () => {
    const old = STREAM_BOT_SCOPES.filter((s) => !TWITCH_ADDED.streamBot.includes(s));
    const store = {
        async getTwitchGrant() { return { status: 'active', scopes: old }; },
        async listChannels() { return [{ platform: 'kick', platform_user_id: '42' }, { platform: 'twitch', platform_user_id: '7' }]; },
    };
    const sqls = [];
    const db = { async query(sql, p) { sqls.push([sql, p]); return [[{ scopes: 'user:read chat:write' }]]; } };
    const b = await bannerFor({ store, db, profileId: 1, kickWanted: ['user:read', 'chat:write', 'kicks:read'] });
    assert.deepEqual(b.items.map((i) => i.platform), ['twitch', 'kick']);
    assert.equal(sqls.length, 1, 'one query per Kick channel');
    assert.deepEqual(sqls[0][1], ['42']);
    assert.doesNotMatch(sqls[0][0], /access_token\s*,|SELECT\s+\*/i, 'never reads a token');
    // Dead grant: no Twitch item (Connections already says reconnect). Broken store: no banner, no throw.
    const dead = await bannerFor({ store: { ...store, async getTwitchGrant() { return { status: 'needs_reauth', scopes: old }; } }, db, profileId: 1, kickWanted: ['user:read'] });
    assert.equal(dead.show, false);
    const broken = await bannerFor({ store: { async getTwitchGrant() { throw new Error('db'); }, async listChannels() { throw new Error('db'); } }, db, profileId: 1 });
    assert.equal(broken.show, false);
});

test('main dashboard: a server whose analytics or write grant lacks the new scopes gets its own Reconnect links; up to date or dead grants none', async () => {
    const G = '100000000000000001';
    const oldRead = 'moderator:read:followers user:read:chat';
    const fullRead = [oldRead, ...TWITCH_ADDED.analytics].join(' ');
    const oldWrite = 'channel:manage:broadcast moderator:manage:banned_users';
    const fullWrite = [oldWrite, ...TWITCH_ADDED.write].join(' ');
    const items = serverItems([{ broadcaster_twitch_username: 'maple', token_scopes: oldRead, tier_b_scopes: oldWrite, has_tier_b: 1 }], G);
    assert.deepEqual(items.map((i) => i.href), [`/auth/twitch/broadcaster/${G}`, `/auth/twitch/broadcaster-write/${G}`]);
    assert.deepEqual(items[0].enables, ['Full moderation history from Twitch']);
    assert.deepEqual(items[1].enables, ['AutoMod level changes (Lockdown)', 'Mark or clear suspicious users (nothing uses it yet)']);
    assert.match(items[0].label, /maple/);
    assert.deepEqual(serverItems([{ token_scopes: fullRead, tier_b_scopes: fullWrite, has_tier_b: 1 }], G), [], 'up to date: nothing');
    assert.deepEqual(serverItems([{ token_scopes: oldRead, tier_b_scopes: null, has_tier_b: 0 }], G).length, 1, 'no write grant: only analytics');
    assert.deepEqual(serverItems([{ token_scopes: oldRead, broadcaster_token_status: 'needs_reauth', tier_b_scopes: oldWrite, has_tier_b: 1, tier_b_token_status: 'needs_reauth' }], G), [], 'dead grants: the analytics page already says reconnect');
    assert.deepEqual(serverItems([{ token_scopes: oldRead }], 'x'), [], 'a bad guild id gives nothing');
    // Two streamers on one server: one link per grant type.
    assert.equal(serverItems([{ token_scopes: oldRead }, { token_scopes: oldRead }], G).length, 1);
    // In the banner: one "Twitch" in the text even with several Twitch items.
    const b = permissionsBanner({ server: items });
    assert.equal(b.show, true);
    assert.match(b.text, /^Reconnect Twitch to turn them on/);
    // bannerFor with a guild: one more query, keyed by the guild; never a token column.
    const sqls = [];
    const db = { async query(sql, p) { sqls.push([sql, p]); return [[{ token_scopes: oldRead, has_tier_b: 0 }]]; } };
    const store = { async getTwitchGrant() { return null; }, async listChannels() { return []; } };
    const withGuild = await bannerFor({ store, db, profileId: 1, guildId: G });
    assert.equal(withGuild.items.length, 1);
    assert.deepEqual(sqls.map((s) => s[1]), [[G]]);
    assert.doesNotMatch(sqls[0][0], /SELECT\s+\*|broadcaster_token\s*,|tier_b_token\s*,/i);
    const none = await bannerFor({ store, db: { async query() { return [[]]; } }, profileId: 1 });
    assert.equal(none.show, false, 'no grants anywhere: no banner');
    // The route only passes a guild the user manages.
    assert.match(read('dashboard/routes/stream-bot-permissions.js'), /managedGuilds\(req\.user\)\.some/);
});

test('graceful degrade: a feature whose scope the grant lacks gets the reconnect message, not a crash', async () => {
    const old = STREAM_BOT_SCOPES.filter((s) => !TWITCH_ADDED.streamBot.includes(s));
    const store = {
        async profilesForChannel() { return [{ profileId: 3 }]; },
        async getTwitchGrant() { return { status: 'active', twitch_user_id: '99', twitch_login: 'maple', scopes: old }; },
    };
    const g = await grantFor({ store, broadcasterId: '99', scope: 'user:read:follows' });
    assert.equal(g.ok, false);
    assert.equal(g.state, 'missing_scope');
    assert.match(g.message, /read the channels you follow/);
    assert.equal(g.reconnectHref, '/stream/bot/connections');
    const ok = await grantFor({ store: { ...store, async getTwitchGrant() { return { status: 'active', twitch_user_id: '99', scopes: STREAM_BOT_SCOPES }; } }, broadcasterId: '99', scope: 'user:read:follows' });
    assert.equal(ok.ok, true);
});

test('the banner script and its includes: same-origin links only, textContent only, shown on Stream bot and Studio Web pages', () => {
    const js = read('dashboard/public/js/scope-banner.js');
    assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|document\.write/);
    assert.match(js, /\/stream\/bot\/api\/permissions/);
    assert.match(read('dashboard/views/stream-bot/_foot.ejs'), /\/js\/scope-banner\.js/);
    assert.match(read('dashboard/views/partials/studio-web-shell-open.ejs'), /\/js\/scope-banner\.js/);
    // The main dashboard: the servers list and the manage page (with the server id).
    assert.match(read('dashboard/views/servers-tailwind.ejs'), /\/js\/scope-banner\.js/);
    assert.match(read('dashboard/views/manage-tailwind.ejs'), /scope-banner\.js" data-guild="<%= guild\.id %>"/);
    assert.match(read('dashboard/server.js'), /routes\/stream-bot-permissions\.js/);
    // The route never sends to Discord or Twitch chat.
    assert.doesNotMatch(read('dashboard/routes/stream-bot-permissions.js'), /sendChat|\.send\(|webhook|channels\.cache/);
});
