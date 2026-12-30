/*
 * The switch "Also add the next streams to Discord events" where staff meet it: the Twitch schedules page, its address and
 * /integrations twitch events. What it does is in tests/twitch-schedule-events.test.js.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import axios from 'axios';
import express from 'express';
import { PermissionsBitField } from 'discord.js';
import { parseHTML } from 'linkedom';
import pool from '../utils/db.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { miniDb } from './fixtures/mini-sql.js';
import { settled } from '../core/twitch-schedule-events.js';
import { whatIsMissing } from '../core/bot-permissions.js';
import { collectNeeds } from '../core/perm-drift.js';

const views = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'dashboard/views');
const G = '100000000000000001', CH = '400000000000000001';

function page(...syncs) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-events-')), file = path.join(dir, 'p.ejs');
    fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/streaming'))}) %>`);
    try {
        const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(file, {
            guild: { id: G, name: 'Maple Hollow', icon: null, memberCount: 10 }, page: 'twitch-schedules', roles: [], channels: [{ id: CH, name: 'schedule', type: 0 }], voiceChannels: [],
            consolidatedStreamers: [], teamSubscriptions: [], scheduleTemplates: [], autoTrackConfigs: [], streamEndedSubs: [], settings: {}, twitchRoleSyncConfig: null, twitchRoleSyncMembers: [], twitchAnalyticsData: null,
            twitchScheduleSyncs: syncs.map((s, i) => ({ id: i + 1, channel_id: CH, twitch_username: `streamer${i + 1}`, is_enabled: 1, weekly_refresh: 0, sync_interval_minutes: 360, last_synced: null, events_coming: 0, events_waiting: 0, events_problem: null, events_missing: null, ...s })),
        });
        return parseHTML(`<html><body>${html}</body></html>`).document;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const words = (n) => (n?.textContent || '').replace(/\s+/g, ' ').trim();
const row = (doc, i) => words([...doc.querySelectorAll('.cf-table tbody tr')][i]?.querySelector('[data-label="Mode"]'));

test('both forms have the switch, off, with a label and what it does', () => {
    const doc = page({});
    for (const id of ['cfk-events-new', 'cfk-events-edit']) {
        const box = doc.getElementById(id);
        assert.deepEqual([box.getAttribute('name'), box.hasAttribute('checked'), words(doc.querySelector(`label[for="${id}"]`))], ['discordEvents', false, 'Also add the next streams to Discord events']);
        assert.match(words(doc.getElementById(box.getAttribute('aria-describedby'))), /cancelled when the streamer takes the stream out.*Create Events/);
    }
    // An unticked box sends nothing, so the dialog says 0 first; the add form leaves it out.
    const sent = [...doc.querySelectorAll('#twitch-sched-edit-form [name="discordEvents"]')].map((n) => [n.getAttribute('type'), n.getAttribute('value')]);
    assert.deepEqual(sent, [['hidden', '0'], ['checkbox', null]]);
});

test('each schedule says how many events are coming, and the dialog opens with what is set', () => {
    const doc = page({ discord_events: 1, events_coming: 12 }, { discord_events: 0 }, {}, { discord_events: 1, events_coming: 3, is_enabled: 0 });
    assert.deepEqual([0, 1, 2, 3].map((i) => row(doc, i)), ['Edited in place Discord events: 12 coming', 'Edited in place', 'Edited in place', 'Edited in place']);
    const opens = [...doc.querySelectorAll('button[onclick^="openTwitchSchedEdit"]')].map((b) => JSON.parse(b.getAttribute('onclick').match(/\((.*)\)/s)[1]).events);
    assert.deepEqual(opens, [true, false, false, true]);
    assert.ok(!doc.getElementById('cfk-events-permission') && !doc.getElementById('cfk-events-full'));
});

test('a missing permission and a full server are said in words', () => {
    const events_missing = whatIsMissing({ members: { me: { permissions: new PermissionsBitField(['ManageEvents']) } } }, 'add Discord events', ['CreateEvents']);
    const missing = page({ discord_events: 1, events_missing }, { discord_events: 0, events_missing });
    assert.equal(words(missing.getElementById('cfk-events-permission')), 'The bot cannot add Discord events: its role needs Create Events. Switch that on in Server Settings, Roles. Then press Sync now.');
    assert.ok(!page({ discord_events: 0, events_missing }).getElementById('cfk-events-permission'), 'nobody switched it on');
    assert.ok(!page({ discord_events: 1, events_problem: 'permission' }).getElementById('cfk-events-permission'), 'it was given since');
    const full = page({ discord_events: 1, events_coming: 5, events_problem: 'full', events_waiting: 1 }, { discord_events: 1, events_problem: 'full', events_waiting: 3 });
    assert.match(words(full.getElementById('cfk-events-full')), /^4 streams wait for a place.*100 open events per server/);
    assert.equal(row(full, 0), 'Edited in place Discord events: 5 coming, 1 waiting');
    assert.match(words(page({ discord_events: 1, events_problem: 'full', events_waiting: 1 }).getElementById('cfk-events-full')), /^1 stream waits/);
});

test('the permission check of the servers knows about it too, only where it is switched on', async () => {
    const ask = async (on) => {
        pool.execute = async (sql) => [/discord_events = 1/.test(sql) && on ? [{ id: 1 }] : []];
        return (await collectNeeds(G)).filter((n) => n.perms?.includes('CreateEvents')).map((n) => [n.feature, n.page, n.quiet]);
    };
    assert.deepEqual([await ask(true), await ask(false)], [[['Discord events from a Twitch schedule', 'twitch-schedules', true]], []]);
});

// ── saving ──────────────────────────────────────────────────────────────────────────────────────

const soon = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
let worlds = 0;
function world({ permissions = ['CreateEvents'], syncs = 1 } = {}) {
    const db = miniDb({
        twitch_schedule_sync_config: Array.from({ length: syncs }, (_, i) => ({ id: i + 1, guild_id: G, streamer_id: i + 1, discord_channel_id: CH, is_enabled: 1, discord_events: 0, events_problem: null, events_waiting: 0, schedule_source: 'twitch', layout: 'month', paused_reason: null })),
        streamers: Array.from({ length: syncs }, (_, i) => ({ streamer_id: i + 1, platform_user_id: `4${i + 1}`, username: `streamer_${i + 1}`, platform: 'twitch' })), twitch_schedule_events: [],
    });
    const rows = db.tables.twitch_schedule_events, config = db.tables.twitch_schedule_sync_config, events = new Map();
    db.on(/^INSERT IGNORE/, (q, p) => { rows.push({ guild_id: p[0], streamer_id: p[1], segment_id: p[2], sync_id: p[3], event_id: null, starts_at: p[4], shown: null, removed: 0, touched_at: new Date() }); return { affectedRows: 1 }; })
        .on(/LEFT JOIN twitch_schedule_sync_config c/, () => rows.filter((e) => !config.some((c) => c.id === e.sync_id && c.discord_events)).map((e) => ({ ...e, username: 'streamer_1' })))
        .on(/^DELETE FROM twitch_schedule_events WHERE starts_at </, () => ({ affectedRows: 0 })).on(/logging_config|log_/, () => []);
    pool.execute = db.execute; pool.query = db.query;
    const client = { user: { id: '100000000000000901' }, isDefaultBot: true };
    const guild = { id: G, client, members: { me: { id: client.user.id, permissions: new PermissionsBitField(permissions) } }, scheduledEvents: {
        fetch: async () => new Map([...events].filter(([, e]) => e.status === 1)),
        create: async (o) => { const e = { id: String(events.size + 1), status: 1, creatorId: client.user.id, client, name: o.name, description: o.description, scheduledStartTimestamp: +o.scheduledStartTime }; events.set(e.id, e); return e; },
        edit: async (id, o) => Object.assign(events.get(id), { status: o.status ?? 1 }),
    } };
    client.guilds = { cache: new Map([[G, guild]]) };
    global.botManager = { guildBotMapping: new Map([[G, `bot${++worlds}`]]), getClient: () => client, getClientForGuild: () => client };   // a manager of its own
    process.env.TWITCH_CLIENT_ID ||= 'test'; process.env.TWITCH_CLIENT_SECRET ||= 'test';
    axios.post = async () => ({ data: { access_token: 't', expires_in: 3600 } });
    axios.get = async () => ({ data: { data: { segments: [{ id: 'a', title: 'Cozy farming', start_time: soon(24), end_time: soon(27), category: null }] }, pagination: {} } });
    return { config, guild, open: () => [...events.values()].filter((e) => e.status === 1).map((e) => e.name) };
}
const quiet = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); await settled(); };

test('saved through its address the events are made at once, and cancelled when it is switched off', async () => {
    const { default: router } = await import('../dashboard/routes/api/features/twitch-schedules.js');
    const app = express();
    app.use(express.json());
    app.use('/api/guilds/:guildId/twitch-schedules', router);
    const w = world(), web = http.createServer(app);
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    const patch = async (id, body) => (await fetch(`http://127.0.0.1:${web.address().port}/api/guilds/${G}/twitch-schedules/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
    try {
        assert.equal(await patch(1, { discordEvents: true }), 200);
        await quiet();
        assert.deepEqual([w.config[0].discord_events, w.open()], [1, ['streamer_1: Cozy farming']]);
        assert.equal(await patch(1, { discordEvents: false }), 200);
        await quiet();
        assert.deepEqual([w.config[0].discord_events, w.open()], [0, []]);
        assert.deepEqual([await patch(1, {}), await patch(9, { discordEvents: true })], [400, 404]);
    } finally { web.close(); }
});

test('/integrations twitch events does the same, for one streamer or all, and names a missing permission', async () => {
    const { default: command } = await import('../commands/admin/integrations.js');
    const run = async (w, { on, streamer = null }) => {
        let said = null;
        await command.twitchEvents({ guild: w.guild, deferReply: async () => {}, editReply: async (o) => { said = o; }, options: { getBoolean: () => on, getString: () => streamer } });
        await quiet();
        return typeof said === 'string' ? said : said.content;
    };
    let w = world({ syncs: 2 });
    assert.equal(await run(w, { on: true, streamer: '@Streamer_2' }), "The next streams of **streamer\\_2** are added to this server's Discord events and follow the schedule.");
    assert.deepEqual(w.config.map((c) => c.discord_events), [0, 1]);
    assert.match(await run(w, { on: true }), /^The next streams of \*\*streamer\\_1\*\*, \*\*streamer\\_2\*\* are added/);
    assert.match(await run(w, { on: false }), /not added to Discord events any more, and the coming ones are cancelled\.$/);
    assert.deepEqual([w.config.map((c) => c.discord_events), w.open()], [[0, 0], []]);
    assert.match(await run(w, { on: true, streamer: 'nobody' }), /does not post a Twitch schedule of \*\*nobody\*\*/);
    w = world({ permissions: ['ManageEvents'] });
    assert.match(await run(w, { on: true }), /its role needs Create Events\. Switch that on in Server Settings, Roles\. Then run `\/integrations twitch sync`\.$/);
    assert.deepEqual([w.config[0].events_problem, w.open()], ['permission', []]);
    assert.match(await run(world({ syncs: 0 }), { on: true }), /does not post any Twitch schedule yet/);
});
