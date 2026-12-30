import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { miniDb } from './fixtures/mini-sql.js';

/*
 * Streamers taken off the list, and streamers that are paused (core/streamer-departure.js):
 *   - Delete on the page erased message, roles and channel for good, although "Recently removed" promised everything
 *     back; it now marks the row as removed for 30 days, as the commands did
 *   - the daily sweep put a removed streamer back the same night when they were still a member, and paused somebody
 *     restored by staff again when they were not
 *   - a paused streamer looked like any other, could not be started again, and adding them said "already followed"
 * An in-memory database runs the queries (fixtures/mini-sql.js): no MariaDB, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001', OTHER = '100000000000000009', MEMBER = '100000000000000002', LEFT = '100000000000000003';
const { default: pool } = await import('../utils/db.js');
const dep = await import('../core/streamer-departure.js');

const ago = (days) => new Date(Date.now() - days * 86_400_000);
const tables = { subscriptions: [], streamers: [], live_announcements: [] };
const db = miniDb(tables);
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
Object.assign(pool, { execute: db.execute, query: db.query, getConnection: db.getConnection });
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const sub = (id, more = {}) => ({
    subscription_id: id, guild_id: G, streamer_id: id, announcement_channel_id: '55', custom_message: 'hello', live_role_id: '66', team_subscription_id: null,
    paused: 0, departed_at: null, departed_reason: null, tracking_origin: 'member', permanent: 0, ...more,
});
const row = (id) => tables.subscriptions.find((s) => s.subscription_id === id);
beforeEach(() => {
    tables.subscriptions.splice(0);
    tables.live_announcements.splice(0);
    tables.streamers.splice(0, tables.streamers.length, ...[1, 2, 3, 4, 5].map((id) => ({ streamer_id: id, platform: 'twitch', username: `s${id}`, discord_user_id: id === 2 ? LEFT : MEMBER })));
});

test('removing keeps every setting, and restoring brings the row back as it was', async () => {
    tables.subscriptions.push(sub(1), sub(2, { guild_id: OTHER }));
    tables.live_announcements.push({ guild_id: G, streamer_id: 1 }, { guild_id: OTHER, streamer_id: 2 });
    const before = { ...row(1) };
    assert.equal(await dep.removeSubscription(G, 2), null, 'a row of another server is not touched');
    assert.equal(await dep.removeSubscription(G, 1), 1);
    assert.equal(row(1).paused, 1);
    assert.equal(row(1).departed_reason, 'manual');
    assert.ok(row(1).departed_at instanceof Date);
    assert.deepEqual(tables.live_announcements.map((l) => l.guild_id), [G, OTHER], 'the record of a post stays: the stream check needs it to end the post');
    assert.equal(await dep.restartSubscriptions(G, { subscriptionIds: [1], departedOnly: true }), 1);
    assert.deepEqual(row(1), before);
});

test('what staff removed stays removed: no rejoin, ban label or daily sweep brings it back', async () => {
    tables.subscriptions.push(sub(1), sub(3, { paused: 1, departed_at: ago(2), departed_reason: 'leave' }));
    await dep.removeSubscription(G, 1);
    assert.equal(await dep.markReturned(G, MEMBER), 1, 'only the one that was paused for leaving');
    assert.equal(row(3).paused, 0);
    assert.equal(row(1).paused, 1);
    await dep.markDeparted(G, MEMBER, 'ban');
    assert.equal(row(1).departed_reason, 'manual');
    assert.equal(row(3).departed_reason, 'ban');
});

test('after 30 days a removal is final, except for a team that is still followed', async () => {
    tables.subscriptions.push(
        sub(1, { departed_reason: 'manual', paused: 1, departed_at: ago(31) }),
        sub(2, { departed_reason: 'manual', paused: 1, departed_at: ago(29) }),
        sub(3, { departed_reason: 'manual', paused: 1, departed_at: ago(40), team_subscription_id: 7 }),
        sub(4, { departed_reason: 'leave', paused: 1, departed_at: ago(90) }),
        sub(5));
    assert.equal(await dep.retireRemoved(), 1);
    assert.deepEqual(tables.subscriptions.map((s) => s.subscription_id), [2, 3, 4, 5]);
});

test('somebody staff restore after they left is followed for their own sake, so the next sweep leaves them alone', async () => {
    tables.subscriptions.push(sub(2, { paused: 1, departed_at: ago(3), departed_reason: 'sweep' }), sub(1, { paused: 1, departed_at: ago(3), departed_reason: 'manual' }));
    assert.equal(await dep.restartSubscriptions(G, { departedOnly: true, exceptManual: true }), 1);
    assert.equal(row(2).tracking_origin, 'external');
    assert.equal(await dep.markDeparted(G, LEFT, 'leave'), 0, 'departure tracking skips them now');
    assert.equal(await dep.restartSubscriptions(G, { departedOnly: true }), 1);
    assert.equal(row(1).tracking_origin, 'member', 'a member keeps following the membership');
});

test('"Start again" ends every kind of pause; "Recently removed" leaves the level rule alone', async () => {
    tables.subscriptions.push(sub(1, { paused: 1 }), sub(3));
    assert.equal(await dep.restartSubscriptions(G, { departedOnly: true }), 0);
    assert.equal(await dep.restartSubscriptions(G, { subscriptionIds: [] }), 0);
    assert.equal(await dep.restartSubscriptions(OTHER, { subscriptionIds: [1] }), 0, 'not from another server');
    assert.equal(await dep.restartSubscriptions(G, { streamerId: 1 }), 1);
    assert.equal(row(1).paused, 0);
    assert.equal(await dep.restartSubscriptions(G, { streamerId: 3 }), 0, 'somebody who is not paused is not "started again"');
});

test('the reason of a pause, in words', () => {
    const at = new Date('2026-12-28T15:18:00Z');
    assert.equal(dep.pauseState({ platform: 'twitch', paused: 0 }), null);
    assert.deepEqual(dep.pauseState({ platform: 'twitch', paused: 1, departed_at: at, departed_reason: 'leave' }),
        { kind: 'departed', text: 'Left the server since 28 December. Taken off the list on 27 January.', canRestart: true });
    assert.equal(dep.pauseState({ platform: 'kick', paused: 1 }, { levelGate: 3 }).text, "Below level 3, which this server's stream sign-up asks for.");
    assert.equal(dep.pauseState({ platform: 'kick', paused: 1 }).kind, 'paused');
    const rumble = dep.pauseState({ platform: 'rumble', paused: 0 });
    assert.equal(rumble.kind, 'platform');
    assert.equal(rumble.canRestart, false);
});

function interaction(options) {
    const said = [];
    return {
        said, guildId: G, guild: { id: G, name: 'Acme', }, user: { id: MEMBER, tag: 'u' }, deferred: false, replied: false,
        options: { getString: (k) => options[k] ?? null, getUser: () => null },
        deferReply: async () => {}, editReply: async (m) => { said.push(m); },
    };
}

test('/socials streamer add starts a paused or removed streamer again, and says so', async () => {
    const h = await import('../commands/community/social-streamer-handler.js');
    tables.streamers.push({ streamer_id: 8, platform: 'tiktok', platform_user_id: 'someone', username: 'someone', discord_user_id: null });
    tables.subscriptions.push(sub(8, { paused: 1, departed_at: ago(1), departed_reason: 'manual' }));
    const again = interaction({ platform: 'tiktok', username: 'someone' });
    await h.handleAdd(again);
    assert.match(again.said[0], /^someone on tiktok was paused in this server and is announced again/);
    assert.equal(row(8).paused, 0);
    assert.equal(row(8).custom_message, 'hello');
    const twice = interaction({ platform: 'tiktok', username: 'someone' });
    await h.handleAdd(twice);
    assert.match(twice.said[0], /already being tracked/);

    const mass = interaction({ platform: 'tiktok', usernames: 'someone' });
    row(8).paused = 1;
    await h.handleMassAdd(mass);
    assert.match(JSON.stringify(mass.said[0].embeds[0].toJSON()), /someone \(started again\)/);
    await h.handleRemove(interaction({ platform: 'tiktok', username: 'someone' }));
    assert.equal(row(8).departed_reason, 'manual');
    const edit = interaction({ platform: 'tiktok', username: 'someone' });
    await h.handleEdit(edit);
    assert.match(edit.said[0], /No tiktok streamer found/, 'a removed streamer is not on the list any more');
});

test('nobody but staff brings back what staff removed', async () => {
    const h = await import('../core/self-promo-handler.js');
    tables.guild_config = []; tables.twitch_teams = [];
    tables.streamers.push({ streamer_id: 8, platform: 'twitch', platform_user_id: '77', username: 'someone', discord_user_id: MEMBER });
    tables.subscriptions.push(sub(8, { paused: 1, departed_at: ago(1), departed_reason: 'manual' }));
    const { tracked, removed } = await h.isStreamerAlreadyTracked(G, 'twitch', '77');
    assert.deepEqual([tracked, removed], [true, true], 'the cross-platform sync leaves them out, a member is told');
    assert.equal(await h.createStreamerAndSubscription(G, 'twitch', '77', 'someone', MEMBER, '99'), false);
    assert.deepEqual([row(8).paused, row(8).announcement_channel_id], [1, '55'], 'untouched');
    assert.equal(await h.createStreamerAndSubscription(G, 'twitch', '77', 'someone', MEMBER, '99', null, { byStaff: true }), true);
    assert.equal(row(8).paused, 0);
    assert.equal(row(8).departed_at, null);
    assert.equal(row(8).announcement_channel_id, '99');
});

async function renderStreaming(consolidatedStreamers) {
    const { createViewEngine } = await import('../dashboard/services/view-engine.js');
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, cache: false });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'removed-'));
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/streaming'))}) %>`);
        return await engine.renderFile(file, {
            guild: { id: G, name: 'Acme Gaming' }, roles: [], channels: [], voiceChannels: [], teamSubscriptions: [], twitchScheduleSyncs: [],
            scheduleTemplates: [], autoTrackConfigs: [], streamEndedSubs: [], settings: { default_edit_on_end: 0, default_delete_on_end: 1 },
            twitchRoleSyncConfig: null, twitchRoleSyncMembers: [], twitchAnalyticsData: null, consolidatedStreamers,
        });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('the list says who is paused and why, with a way to start them again', async () => {
    const acc = (id, platform, more = {}) => ({ subscription_id: id, platform, platform_username: `s${id}`, pause: dep.pauseState({ platform, paused: 0, ...more }, { levelGate: 3 }) });
    const person = (id, subscriptions) => ({ id, name: `p${id}`, platforms: subscriptions.map((s) => s.platform), is_live: true, subscriptions });
    const html = await renderStreaming([
        person(1, [acc(11, 'twitch', { paused: 1 }), acc(12, 'kick', { paused: 1 })]),
        person(2, [acc(21, 'twitch'), acc(22, 'kick', { paused: 1, departed_at: new Date('2026-12-28T00:00:00Z'), departed_reason: 'kick' })]),
        person(3, [acc(31, 'twitch')]),
    ]);
    const rows = html.split('<tr class="streamer-row"').slice(1).map((r) => r.slice(0, r.indexOf('</tr>')));
    assert.match(rows[0], /is-warn">Paused</);
    assert.doesNotMatch(rows[0], /Live now/, 'somebody who is not announced is not shown as live');
    assert.match(rows[0], /Below level 3/);
    assert.match(rows[0], /data-st-restart="11,12"/);
    assert.match(rows[1], /Live now/);
    assert.match(rows[1], />Kick paused</);
    assert.match(rows[1], /Kicked from the server since 28 December/);
    assert.match(rows[1], /data-st-restart="22"/);
    assert.doesNotMatch(rows[2], /data-st-restart|data-st-pause-why/);
    assert.match(html, /3 streamers followed, 3 live now, 1 paused/);
    assert.doesNotMatch(html, /Removed before this list existed/);
});
