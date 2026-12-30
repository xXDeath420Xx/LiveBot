import './fixtures/test-log-dir.js';
import { inServers } from './fixtures/in-servers.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { miniDb } from './fixtures/mini-sql.js';

/*
 * A Twitch schedule with nothing on it (7 of 17 on 2026-12-29): the bot said nothing, an old picture stood in the
 * channel for months, the page listed the sync as if it ran, and the public link showed a broken picture. Now the old
 * post is rewritten (never a new one), the page says so, and the public page has words. Pool, Twitch, Discord are fakes.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001', CH = '100000000000000005', MSG = '100000000000000007';
const { default: pool } = await import('../utils/db.js');
const { default: TwitchScheduleManager, NOTHING_PLANNED } = await import('../core/twitch-schedule-manager.js');

const tables = { twitch_schedule_sync_config: [], guild_settings: [] };
const db = miniDb(tables);
const real = { execute: pool.execute, query: pool.query, fetch: globalThis.fetch };
Object.assign(pool, { execute: db.execute, query: db.query });
after(async () => { globalThis.fetch = real.fetch; Object.assign(pool, { execute: real.execute, query: real.query }); await pool.end().catch(() => {}); });

function setup(more = {}) {
    const row = {
        id: 1, guild_id: G, streamer_id: 3, discord_channel_id: CH, schedule_hash: 'aaaabbbbccccdddd', last_message_id: MSG, change_detected_at: null,
        force_refresh: 0, layout: 'month', schedule_source: 'twitch', platform_user_id: '42', username: 'rowanpike_plays', profile_image_url: null, ...more,
    };
    tables.twitch_schedule_sync_config.splice(0, 1, row);
    const sent = [];
    let status = 200;
    globalThis.fetch = async (url, o) => { sent.push({ url: String(url), method: o.method, body: JSON.parse(o.body) }); return { status, ok: status < 300, text: async () => '', json: async () => ({ id: MSG }) }; };
    const m = new TwitchScheduleManager(inServers({ token: 'fake-token', isDefaultBot: true, channels: { fetch: async (id) => ({ id }) } }));
    m.getPlannedStreams = async () => ({ answered: true, segments: [] });
    return { m, row, sent, answer: (s) => { status = s; }, check: (o) => m.syncSchedule({ ...row }, o) };
}
const longAgo = () => new Date(Date.now() - 11 * 60_000);

test('the old post says nothing is planned, after the usual wait, once, and without its picture', async () => {
    const t = setup();
    await t.check();
    assert.equal(t.row.schedule_hash, NOTHING_PLANNED);
    assert.ok(t.row.change_detected_at instanceof Date);
    await t.check();
    assert.deepEqual(t.sent, [], 'the streamer may still be editing');
    t.row.change_detected_at = longAgo();
    await t.check();
    assert.equal(t.sent.length, 1);
    assert.equal(t.sent[0].method, 'PATCH');
    assert.ok(t.sent[0].url.endsWith(`/channels/${CH}/messages/${MSG}`));
    assert.deepEqual(t.sent[0].body.attachments, []);
    assert.match(t.sent[0].body.embeds[0].description, /^Nothing is planned on Twitch at the moment\./);
    assert.equal(t.sent[0].body.embeds[0].image, undefined);
    assert.equal(t.row.change_detected_at, null);
    await t.check();
    assert.equal(t.sent.length, 1, 'said once');
});

test('nothing is posted for a sync that never had a post, and Twitch being down is not "nothing planned"', async () => {
    const never = setup({ last_message_id: null, schedule_hash: null });
    await never.check({ skipCooldown: true });
    assert.equal(never.row.schedule_hash, NOTHING_PLANNED);
    assert.equal(never.row.change_detected_at, null);
    assert.deepEqual(never.sent, []);
    const down = setup();
    down.m.getPlannedStreams = async () => ({ answered: false, segments: [] });
    await down.check({ skipCooldown: true });
    assert.equal(down.row.schedule_hash, 'aaaabbbbccccdddd');
    assert.deepEqual(down.sent, []);
});

test('"Sync now" rewrites it at once; a deleted post is forgotten, a Discord hiccup tried again', async () => {
    const now = setup();
    now.answer(503);
    await now.check({ skipCooldown: true });
    assert.equal(now.sent.length, 1);
    assert.ok(now.row.change_detected_at, 'still to be done');
    now.answer(404);
    await now.check({ skipCooldown: true });
    assert.equal(now.row.last_message_id, null);
    assert.equal(now.row.change_detected_at, null);
});

test('the Schedules tab says what is wrong and when it last posted', async () => {
    const { createViewEngine } = await import('../dashboard/services/view-engine.js');
    const views = path.join(root, 'dashboard/views');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-'));
    const base = { channel_id: CH, is_enabled: 1, sync_interval_minutes: 360, layout: 'month', background_mode: 'default' };
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/streaming'))}) %>`);
        const html = await createViewEngine({ viewsDir: views, cache: false }).renderFile(file, {
            guild: { id: G, name: 'Acme Gaming' }, roles: [], channels: [{ id: CH, name: 'schedule' }], voiceChannels: [], teamSubscriptions: [], scheduleTemplates: [], autoTrackConfigs: [],
            streamEndedSubs: [], settings: {}, twitchRoleSyncConfig: null, twitchRoleSyncMembers: [], twitchAnalyticsData: null, consolidatedStreamers: [],
            twitchScheduleSyncs: [
                { ...base, id: 1, twitch_username: 'quiet_one', schedule_hash: NOTHING_PLANNED, last_synced: null },
                { ...base, id: 2, twitch_username: 'was_busy', schedule_hash: NOTHING_PLANNED, last_synced: new Date('2026-07-01T15:10:00Z') },
                { ...base, id: 3, twitch_username: 'busy_one', schedule_hash: 'aaaabbbbccccdddd', last_synced: new Date() },
            ],
        });
        const row = (name) => { const i = html.indexOf(`https://twitch.tv/${name}"`); return html.slice(i, html.indexOf('</tr>', i)); };
        assert.match(row('quiet_one'), /Nothing posted yet[\s\S]*Nothing planned on Twitch/);
        assert.match(row('was_busy'), /Last posted [\s\S]*Nothing planned on Twitch/);
        assert.doesNotMatch(row('busy_one'), /Nothing planned/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the public page has words when there is nothing to show', async () => {
    const { scheduleSharePage } = await import('../dashboard/services/schedule-share-page.js');
    const planned = scheduleSharePage('rowanpike_plays');
    assert.match(planned.bodyHtml, /<img src="\/schedule\/rowanpike_plays\.png"/);
    for (const [state, words] of [['none', /Nothing is planned on Twitch at the moment/], ['unknown', /cannot be shown right now/]]) {
        const page = scheduleSharePage('rowanpike_plays', { state });
        assert.match(page.bodyHtml, words);
        assert.doesNotMatch(page.bodyHtml + page.headHtml, /<img|\.png/, `${state}: no broken picture`);
        assert.equal(page.ogImage, null);
    }
    const { readTwitchSchedule, _forget } = await import('../dashboard/services/public-twitch-schedule.js');
    _forget();
    let asked = 0;
    const api = { getTwitchUser: async (n) => { asked++; return n === 'nobody' ? null : { id: '42' }; }, getPlannedStreams: async () => ({ answered: true, segments: [] }) };
    assert.equal((await readTwitchSchedule('RowanPike', { api })).state, 'none');
    await readTwitchSchedule('rowanpike', { api });
    assert.equal(asked, 1, 'the page and its picture ask Twitch once');
    assert.equal((await readTwitchSchedule('nobody', { api })).state, 'unknown');
    assert.equal((await readTwitchSchedule('late', { api: { ...api, getPlannedStreams: async () => ({ answered: false, segments: [] }) } })).state, 'unknown');
    assert.equal((await readTwitchSchedule('late', { api: { ...api, getPlannedStreams: async () => ({ answered: true, segments: [{ id: 's' }] }) } })).state, 'planned', 'a missing answer is not remembered');
    _forget();
});
