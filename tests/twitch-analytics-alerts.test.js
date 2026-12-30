import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import axios from 'axios';
import pool from '../utils/db.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { alertSettings, channelChoices, saveAlertSettings } from '../dashboard/services/twitch-alert-settings.js';
import { dispatch, dispatchChatterWatch, dispatchRecordPeak } from '../core/twitch-analytics-alerts.js';
import { _test as aggregator } from '../jobs/twitch-analytics-aggregator.js';
import { detectBigMoments, redactAnswer, redactPII, suggestClipTitles } from '../core/twitch-ai.js';
import { init as startCron } from '../core/twitch-analytics-cron.js';

/*
 * "Alerts and tools" on the Twitch analytics page: every admin of the server sees and saves it, the bot owner's own
 * parts stay the owner's, the public share view never has it. The alerts on it can arrive, the switch that takes
 * personal details out of AI texts works, and one process runs the timers.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const GUILD = '100000000000000001', CHANNEL = '200000000000000001', MODS = '200000000000000002', MEMBER = '300000000000000001';

const unknown = (code) => Object.assign(new Error('Unknown'), { code });
const guild = {
    channels: { cache: new Map([
        [CHANNEL, { id: CHANNEL, name: 'stream-news', type: 0, rawPosition: 2 }], [MODS, { id: MODS, name: 'mods', type: 5, rawPosition: 1 }],
        ['200000000000000003', { id: '200000000000000003', name: 'Lounge', type: 2, rawPosition: 0 }]]) },
    members: { fetch: async (id) => { if (id === MEMBER) return { id }; throw unknown(10007); } },
};

// ── the page ────────────────────────────────────────────────────────────────────────────────

const engine = createViewEngine({ viewsDir: path.join(root, 'dashboard/views'), publicDir: path.join(root, 'dashboard/public'), cache: false });
const view = read('dashboard/views/twitch-analytics.ejs');
const pane = view.slice(view.indexOf('<!-- ===== ALERTS AND TOOLS'), view.indexOf('<!-- /tab-pane admin: ALERTS AND TOOLS --><% } %>') + '<!-- /tab-pane admin: ALERTS AND TOOLS --><% } %>'.length);
function render(locals) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cf-tw-alerts-')), 'pane.ejs');
    fs.writeFileSync(file, `<% const d = data, TZO = {}, relAgo = () => '1h ago'; %>${pane}`);
    return engine.renderFile(file, { guildId: GUILD, range: '7d', isSuperAdmin: false, shareMode: false, broadcaster: { tier_b_scopes: [] },
        channels: channelChoices(guild), data: {}, ...locals, _locals: {} });
}
const OWNER_ONLY = ['streamerbot_bridge_url', 'streamerbot_bridge_enabled', 'ai_ollama_url', 'ai_ollama_model', 'ai_daily_call_cap', 'Backfill history', '/admin/twitch-analytics/ai-usage'];
const FOR_ADMINS = ['alert_channel_id', 'unfollow_channel_id', 'notify_hype_train', 'notify_record_peak', 'notify_goal_reached', 'notify_raid_in', 'notify_chatter_watch',
    'weekly_digest_enabled', 'chat_sampling_enabled', 'known_bot_autoban_enabled', 'kbd_mode', 'ai_enabled', 'ai_cloud_consent', 'ai_pii_redaction'];

test('admins get the settings of their server; the bot owner\'s own parts stay his; the public view has none of it', () => {
    const admin = render({}), owner = render({ isSuperAdmin: true });
    for (const name of FOR_ADMINS) assert.ok(admin.includes(`name="${name}"`), name);
    for (const s of OWNER_ONLY) { assert.ok(!admin.includes(s), `${s} is hidden from admins`); assert.ok(owner.includes(s), `${s} is there for the owner`); }
    assert.equal(render({ shareMode: true }).replace(/<!--[\s\S]*?-->/g, '').trim(), '');
    // The tab itself: one link, for everybody but the share view; no text still sends people to the old name.
    assert.match(view, /<% if \(!locals\.shareMode\) \{ %><a href="#tab=admin"/);
    assert.doesNotMatch(view, /Admin →|Alert configuration/);
});

test('every switch on the page is one that is saved, and the two that could never fire are gone', () => {
    const html = render({ isSuperAdmin: true });
    const saved = Object.keys(alertSettings({}, { owner: true }));
    const names = new Set([...html.matchAll(/<(?:input|select)[^>]* name="([a-z_]+)"/g)].map((m) => m[1]).filter((n) => !['login', 'label'].includes(n)));
    assert.deepEqual([...names].filter((n) => !saved.includes(n)), [], 'on the page, not saved');
    assert.deepEqual(saved.filter((n) => !names.has(n)), [], 'saved, not on the page: every save would switch it off');
    for (const gone of ['notify_first_time_chatter', 'notify_charity_milestone', 'notify_anomaly_critical']) assert.ok(!names.has(gone), gone);
});

test('channels are chosen by name; a saved one that cannot be found stays chosen', () => {
    const html = render({ data: { alertsConfig: { alert_channel_id: CHANNEL, unfollow_channel_id: '200000000000000009' } } });
    assert.match(html, new RegExp(`<option value="${CHANNEL}" selected>#stream-news</option>`));
    assert.ok(html.indexOf('#mods') < html.indexOf('#stream-news'), 'in the order of the server');
    assert.ok(!html.includes('#Lounge'), 'no voice channels');
    assert.match(html, /<option value="200000000000000009" selected>Channel not found: deleted, or hidden from the bot<\/option>/);
    assert.match(render({ channels: channelChoices({ channels: { cache: new Map([[CHANNEL, { id: CHANNEL, name: '<b>', type: 0 }]]) } }) }), /#&lt;b&gt;/);
});

test('what was on stays on in the form while Twitch\'s ban permission is missing; a server that never saved sees what is on', () => {
    const html = render({ data: { alertsConfig: { kbd_mode: 'enforce', known_bot_autoban_enabled: 1 } } });
    assert.match(html, /<option value="enforce" selected>/);
    assert.match(html, /name="known_bot_autoban_enabled" value="1" checked>/);
    assert.match(render({}), /<option value="enforce" disabled>/);
    assert.match(render({}), /name="chatter_identities_enabled" value="1" checked>/, 'remembering who chats runs until it is switched off');
});

test('the watch list says when it reports nobody', () => {
    const data = { chatterWatch: [{ id: 1, chatter_user_login: 'someone' }], alertsConfig: { alert_channel_id: CHANNEL } };
    assert.match(render({ data }), /data-watch-off/);
    assert.doesNotMatch(render({ data: { ...data, alertsConfig: { alert_channel_id: CHANNEL, notify_chatter_watch: 1 } } }), /data-watch-off/);
});

// ── saving ──────────────────────────────────────────────────────────────────────────────────

function store(row) {
    const db = { row: row || null, execute: async (sql, params) => {
        if (/^SELECT/.test(sql)) return [db.row ? [db.row] : []];
        const cols = /\(([^)]+)\)\s+VALUES/.exec(sql)[1].split(',').map((c) => c.trim());
        db.saved = Object.fromEntries(cols.map((c, i) => [c, params[i]]));
        db.row = { ...db.row, ...db.saved };
        return [{ affectedRows: 1 }];
    } };
    return db;
}
const form = { alert_channel_id: CHANNEL, notify_chatter_watch: '1', streamerbot_bridge_url: 'ws://127.0.0.1:9', streamerbot_bridge_enabled: '1', ai_ollama_url: 'http://127.0.0.1:9', ai_daily_call_cap: '9999' };

test('an admin cannot change the addresses our server connects to, nor the daily AI limit; the owner can', async () => {
    const db = store({ streamerbot_bridge_url: 'ws://own', ai_ollama_url: null, ai_daily_call_cap: 200 });
    assert.equal(await saveAlertSettings({ db, guildId: GUILD, broadcasterId: '1', body: form, guild }), 'ok');
    assert.equal(db.row.streamerbot_bridge_url, 'ws://own');
    for (const c of ['streamerbot_bridge_url', 'streamerbot_bridge_enabled', 'ai_ollama_url', 'ai_ollama_model', 'ai_daily_call_cap']) assert.ok(!(c in db.saved), c);
    assert.equal(db.saved.alert_channel_id, CHANNEL);
    assert.equal(db.saved.notify_chatter_watch, 1);
    await saveAlertSettings({ db, guildId: GUILD, body: form, guild, owner: true });
    assert.equal(db.saved.ai_ollama_url, 'http://127.0.0.1:9');
    assert.equal(db.saved.ai_daily_call_cap, 9999);
});

test('a channel of another server is not saved; one that was saved before is kept', async () => {
    const other = '200000000000000099';
    let db = store();
    await saveAlertSettings({ db, guildId: GUILD, body: { alert_channel_id: other, unfollow_channel_id: MODS }, guild });
    assert.equal(db.saved.alert_channel_id, null);
    assert.equal(db.saved.unfollow_channel_id, MODS);
    db = store({ alert_channel_id: other });
    await saveAlertSettings({ db, guildId: GUILD, body: { alert_channel_id: other }, guild });
    assert.equal(db.saved.alert_channel_id, other);
    db = store();
    await saveAlertSettings({ db, guildId: GUILD, body: { alert_channel_id: other }, guild: null });
    assert.equal(db.saved.alert_channel_id, other, 'no bot connected: nothing to check against');
});

test('the weekly summary goes to a member only; nothing is saved otherwise', async () => {
    const db = store();
    assert.equal(await saveAlertSettings({ db, guildId: GUILD, body: { weekly_digest_dm_user_id: '300000000000000099' }, guild }), 'member');
    assert.equal(db.saved, undefined);
    assert.equal(await saveAlertSettings({ db, guildId: GUILD, body: { weekly_digest_dm_user_id: MEMBER }, guild }), 'ok');
    const down = { ...guild, members: { fetch: async () => { throw unknown(500); } } };
    assert.equal(await saveAlertSettings({ db: store(), guildId: GUILD, body: { weekly_digest_dm_user_id: '300000000000000099' }, guild: down }), 'ok', 'Discord not answering is not "no member"');
});

// ── the alerts ──────────────────────────────────────────────────────────────────────────────

/** Runs fn with these settings saved for one server and returns the embeds that were posted. */
async function posted(cfg, fn, answer = () => null) {
    const sent = [];
    const real = pool.execute, manager = globalThis.botManager;
    pool.execute = async (sql, params) => answer(sql, params) || [/FROM twitch_analytics_alerts_config/.test(sql) ? [{ guild_id: GUILD, alert_channel_id: CHANNEL, broadcaster_login: 'streamer', ...cfg }] : []];
    globalThis.botManager = { getClientForGuild: () => ({ channels: { cache: new Map([[CHANNEL, { guildId: GUILD, isTextBased: () => true, send: async (m) => sent.push(m.embeds[0].data) }]]), fetch: async () => null } }) };
    try { await fn(); } finally { pool.execute = real; globalThis.botManager = manager; }
    return sent;
}

test('the watch list and a new record are posted when switched on, and only then', async () => {
    assert.equal((await posted({ notify_chatter_watch: 1 }, () => dispatchChatterWatch('1', 'someone', 'Someone', null))).length, 1);
    assert.equal((await posted({ notify_chatter_watch: 0 }, () => dispatchChatterWatch('1', 'someone', 'Someone', null))).length, 0);
    const [record] = await posted({ notify_record_peak: 1 }, () => dispatchRecordPeak('1', 1200, 900));
    assert.match(record.description, /up to \*\*1,200\*\* viewers .* 900\./);
    assert.equal((await posted({ notify_record_peak: 1 }, () => dispatchRecordPeak('1', 900, 900))).length, 0);
    assert.equal((await posted({ notify_record_peak: 1 }, () => dispatchRecordPeak('1', 50, 0))).length, 0, 'a first stream is no record');
    assert.equal((await posted({ notify_record_peak: 0 }, () => dispatchRecordPeak('1', 1200, 900))).length, 0);
    assert.equal((await posted({ notify_raid_in: 1 }, () => dispatch(null, 'channel.raid', { to_broadcaster_user_id: '1', from_broadcaster_user_name: 'A', viewers: 5 }))).length, 1);
});

test('when a stream ends its highest number is compared with the streams before it', async () => {
    const answer = (peak, before) => (sql) => (/FROM twitch_stream_snapshots/.test(sql) ? [[{ peak_viewers: peak, avg_viewers: 10 }]]
        : /MAX\(peak_viewers\)/.test(sql) ? [[{ peak: before }]] : /^\s*UPDATE/.test(sql) ? [{ affectedRows: 1 }] : null);
    const close = () => aggregator.closeSession('1', 7, new Date(Date.UTC(2026, 11, 1, 18)), new Date(Date.UTC(2026, 11, 1, 21)));
    const cfg = { notify_record_peak: 1, ai_enabled: 0, ai_auto_recap: 0 };
    assert.equal((await posted(cfg, close, answer(80, 60))).length, 1);
    assert.equal((await posted(cfg, close, answer(50, 60))).length, 0);
});

// ── personal details in AI texts ────────────────────────────────────────────────────────────

test('e-mail addresses, phone numbers, links and card numbers go; dates, logins, numbers and the shape stay', () => {
    const answer = JSON.stringify({ reason: 'posted jo@example.com and +49 170 1234567, see https://example.com/x', quote: 'call 0170 1234567', i: 1234567890, confidence: 0.9,
        repeat_offenders: ['player123456789'], when: '2026-12-29 14:30', tags: ['4111 1111 1111 1111'], ok: true, none: null });
    assert.deepEqual(JSON.parse(redactAnswer(answer)), { reason: 'posted [email] and [phone], see [url]', quote: 'call 0170 1234567', i: 1234567890, confidence: 0.9,
        repeat_offenders: ['player123456789'], when: '2026-12-29 14:30', tags: ['[card]'], ok: true, none: null });
    assert.equal(redactAnswer('write to jo@example.com'), 'write to [email]', 'an answer that is not JSON');
    assert.equal(redactPII('peak 1200, 3 raids, 12345678 views'), 'peak 1200, 3 raids, 12345678 views');
});

test('an AI text is cleaned before it is shown or stored, unless the channel switched that off', async () => {
    const run = async (on) => {
        const stored = [];
        const real = { execute: pool.execute, post: axios.post };
        pool.execute = async (sql, params) => {
            if (/FROM twitch_clips_catalog/.test(sql)) return [[{ broadcaster_id: '1', title: 'x' }]];
            if (/COUNT\(\*\) AS n/.test(sql)) return [[{ n: 0 }]];
            if (/FROM twitch_analytics_alerts_config/.test(sql)) return [[{ guild_id: GUILD, ai_enabled: 1, ai_daily_call_cap: 200, ai_pii_redaction: on }]];
            if (/INTO twitch_ai_insights/.test(sql)) stored.push(params[2]);
            return [[]];
        };
        axios.post = async () => ({ data: { response: JSON.stringify({ titles: ['Mail me at jo@example.com'] }) } });
        try { return { titles: (await suggestClipTitles('clip')).titles, stored }; } finally { pool.execute = real.execute; axios.post = real.post; }
    };
    assert.deepEqual(await run(1), { titles: ['Mail me at [email]'], stored: ['["Mail me at [email]"]'] });
    assert.deepEqual((await run(0)).titles, ['Mail me at jo@example.com']);
});

// ── one process ─────────────────────────────────────────────────────────────────────────────

test('a big moment told less than 30 minutes ago is not told again, whatever restarted since', async () => {
    const real = pool.execute;
    pool.execute = async (sql) => {
        if (/SELECT is_live/.test(sql)) return [[{ is_live: 1 }]];
        if (/STDDEV/.test(sql)) return [[{ avg_c: 10, sd_c: 2 }]];
        if (/peak_c/.test(sql)) return [[{ c: 100, v: 50 }]];
        if (/type = 'big_moment'/.test(sql)) return [[{ id: 1 }]];
        throw new Error('no AI is asked');
    };
    try { assert.match((await detectBigMoments('1')).note, /recent alert/); } finally { pool.execute = real; }
});

test('the timers run in the bot process only, once, and no page starts them', () => {
    mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    try {
        assert.equal(startCron({ env: { CF_PROCESS_ROLE: 'dashboard' } }), false);
        assert.equal(startCron({ env: { CF_PROCESS_ROLE: 'worker' } }), false);
        assert.equal(startCron({ env: {} }), true);
        assert.equal(startCron({ env: {} }), true);
    } finally { mock.timers.reset(); }
    assert.doesNotMatch(read('dashboard/routes/twitch-analytics-page.js'), /twitch-analytics-cron/);
    assert.match(read('index.js'), /^ {2}startTwitchAnalyticsCron\(\);/m);
});
