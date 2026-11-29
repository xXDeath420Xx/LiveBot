import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Auto-publish chosen channels only (migration 516, auto_publisher_config.channel_ids). DB-free. What has to stay true:
 *   - channel_ids NULL = every announcement channel (today's behaviour, every other server)
 *   - a list = only those channels; a message in another announcement channel is not published and not logged
 *   - a saved value that cannot be read (or holds no ids) publishes nothing: it fails closed, never widens
 *   - going back to every channel is only ever explicit: /alerts autopublish all-channels, or "Every announcement
 *     channel" on the dashboard. remove-channel refuses the last channel; the dashboard refuses an empty
 *     "Only these channels" and keeps chosen channels that were deleted until they are deselected
 *   - bots, non-announcement channels and system messages are still skipped before the settings are read
 *   - a crosspost failure is still logged per channel (auto-publisher.failed, throttled per channel)
 *   - /alerts autopublish gets add-channel / remove-channel / channels / all-channels in its existing group
 *     (no new top-level command) and the deployed JSON still fits the mount rules
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const rules = await import('../core/auto-publisher-rules.js');
const { handleAutoPublisher } = await import('../core/auto-publisher.js');
const autopublish = await import('../commands/admin/alerts/autopublish.js');

const A = '100000000000000001';   // announcement channels
const B = '100000000000000002';
const C = '100000000000000003';
const T = '100000000000000009';   // a text channel
const GONE = '100000000000000099'; // a chosen channel that was deleted

test('the saved list: NULL is every channel; an unreadable or id-less value publishes nothing', () => {
    for (const v of [null, undefined, '']) assert.equal(rules.parseChannelIds(v), null, `parseChannelIds(${JSON.stringify(v)})`);
    for (const v of ['[]', 'not json', '{"a":1}', '["x", 12]', [], ['junk']]) {
        assert.deepEqual(rules.parseChannelIds(v), [], `parseChannelIds(${JSON.stringify(v)}) fails closed`);
        assert.equal(rules.channelListUnreadable(v), true);
        assert.equal(rules.shouldPublishIn(v, A), false, `nothing is published for ${JSON.stringify(v)}`);
    }
    assert.deepEqual(rules.parseChannelIds(`["${A}","${B}","${A}"]`), [A, B], 'a JSON string (jsonStrings pools), deduplicated');
    assert.deepEqual(rules.parseChannelIds([A, 'junk']), [A], 'an array, non-snowflakes dropped');
    assert.equal(rules.channelListUnreadable(null), false);
    assert.equal(rules.channelListUnreadable([A]), false);
    assert.deepEqual(rules.configFromRow({ is_enabled: 1, channel_ids: 'garbage' }), { is_enabled: true, channel_ids: [], channel_ids_unreadable: true });
    assert.deepEqual(rules.configFromRow({ is_enabled: 1, channel_ids: null }), { is_enabled: true, channel_ids: null, channel_ids_unreadable: false });
    assert.deepEqual(rules.configFromRow({ is_enabled: 1 }), { is_enabled: true, channel_ids: null, channel_ids_unreadable: false }, 'before migration 516');
    assert.deepEqual(rules.configFromRow(undefined), { is_enabled: false, channel_ids: null, channel_ids_unreadable: false }, 'no row = off');
});

test('publish: every channel without a list, only the chosen ones with one', () => {
    assert.equal(rules.shouldPublishIn(null, A), true);
    assert.equal(rules.shouldPublishIn(`["${A}","${B}"]`, A), true);
    assert.equal(rules.shouldPublishIn([A, B], B), true);
    assert.equal(rules.shouldPublishIn([A, B], C), false);
});

test('a list to save keeps snowflakes the caller accepts, deduplicated and capped', () => {
    const isAnnouncement = (id) => [A, B, C].includes(id);
    assert.deepEqual(rules.normalizeChannelIds([A, B, A, T, 'x', ''], isAnnouncement), [A, B]);
    assert.deepEqual(rules.normalizeChannelIds(C, isAnnouncement), [C], 'one selected option posts a string');
    assert.equal(rules.normalizeChannelIds([], isAnnouncement), null);
    assert.equal(rules.normalizeChannelIds([T], isAnnouncement), null);
    const many = Array.from({ length: 150 }, (_, i) => String(200000000000000000n + BigInt(i)));
    assert.equal(rules.normalizeChannelIds(many).length, rules.MAX_AUTO_PUBLISH_CHANNELS);
    assert.equal(rules.channelIdsForDb([A, B]), JSON.stringify([A, B]));
    assert.equal(rules.channelIdsForDb(null), null, 'only an explicit null = every channel');
    for (const v of [[], ['junk'], undefined, '', 'x']) {
        assert.throws(() => rules.channelIdsForDb(v), /no channel ids to save/, `channelIdsForDb(${JSON.stringify(v)}) never means every channel`);
    }
});

test('add one channel; remove one, but never the last', () => {
    assert.deepEqual(rules.addChannelId(null, A), { ids: [A], changed: true, full: false });
    assert.deepEqual(rules.addChannelId(`["${A}"]`, B), { ids: [A, B], changed: true, full: false });
    assert.deepEqual(rules.addChannelId([A], A), { ids: [A], changed: false, full: false }, 'already chosen');
    assert.deepEqual(rules.addChannelId('garbage', A), { ids: [A], changed: true, full: false }, 'an unreadable list is replaced');
    const full = Array.from({ length: rules.MAX_AUTO_PUBLISH_CHANNELS }, (_, i) => String(300000000000000000n + BigInt(i)));
    assert.equal(rules.addChannelId(full, A).full, true);

    assert.deepEqual(rules.removeChannelId([A, B], A), { ids: [B], changed: true, last: false });
    assert.deepEqual(rules.removeChannelId([A, GONE], GONE), { ids: [A], changed: true, last: false }, 'a deleted channel can be removed by id');
    assert.deepEqual(rules.removeChannelId([A], A), { ids: [A], changed: false, last: true }, 'the last one is refused, not widened');
    assert.deepEqual(rules.removeChannelId([A], C), { ids: [A], changed: false, last: false });
    assert.deepEqual(rules.removeChannelId(null, A), { ids: null, changed: false, last: false });

    assert.equal(rules.describeScope(null), 'every announcement channel');
    assert.equal(rules.describeScope([A]), `only <#${A}>`);
    assert.equal(rules.describeScope([A, B]), `only <#${A}>, <#${B}>`);
    assert.match(rules.describeScope([]), /^no channels/);
});

test('dashboard save: every channel only when picked; an empty "only these" is refused; deleted chosen channels stay', () => {
    const isAnnouncement = (id) => [A, B, C].includes(id);
    // An older page without the scope choice leaves the channels alone.
    assert.deepEqual(rules.dashboardChannelChoice({ is_enabled: 'on' }, [A], isAnnouncement), { action: 'keep' });
    // "Every announcement channel" is the explicit way back.
    assert.deepEqual(rules.dashboardChannelChoice({ channel_scope: 'all', channel_ids: [A] }, [A], isAnnouncement), { action: 'set', ids: null });
    // (a) every chip removed: refused, not saved as every channel.
    const empty = rules.dashboardChannelChoice({ channel_scope: 'only' }, [A, B], isAnnouncement);
    assert.equal(empty.action, 'error');
    assert.match(empty.error, /choose_at_least_one/);
    // (b) every chosen channel was deleted: the page lists them as selected "deleted channel" options, so they are
    // posted and kept; an id that was never saved and is not an announcement channel is dropped.
    assert.deepEqual(rules.dashboardChannelChoice({ channel_scope: 'only', channel_ids: [GONE] }, [GONE], isAnnouncement), { action: 'set', ids: [GONE] });
    assert.deepEqual(rules.dashboardChannelChoice({ channel_scope: 'only', channel_ids: [A, GONE, T] }, `["${GONE}"]`, isAnnouncement), { action: 'set', ids: [A, GONE] });
    // Deselecting the deleted one removes it.
    assert.deepEqual(rules.dashboardChannelChoice({ channel_scope: 'only', channel_ids: A }, [A, GONE], isAnnouncement), { action: 'set', ids: [A] });
    // Only foreign / text ids selected: refused.
    assert.equal(rules.dashboardChannelChoice({ channel_scope: 'only', channel_ids: [T] }, null, isAnnouncement).action, 'error');
    assert.equal(rules.dashboardChannelChoice({ channel_scope: 'weird' }, null, isAnnouncement).action, 'error');
    // The channel fetch failed (cache only): a selected channel the cache does not know refuses the save with a
    // "reload" message instead of being dropped; a selection the cache knows still saves.
    const NEW = '100000000000000004';
    assert.deepEqual(rules.dashboardChannelChoice({ channel_scope: 'only', channel_ids: [A, NEW] }, [A], isAnnouncement, { stale: true }),
        { action: 'error', error: rules.STALE_CHANNEL_LIST_ERROR });
    assert.match(rules.STALE_CHANNEL_LIST_ERROR, /out_of_date_reload/);
    assert.deepEqual(rules.dashboardChannelChoice({ channel_scope: 'only', channel_ids: [A, GONE] }, [A, GONE], isAnnouncement, { stale: true }),
        { action: 'set', ids: [A, GONE] });
    assert.deepEqual(rules.dashboardChannelChoice({ channel_scope: 'only', channel_ids: [A, NEW] }, [A], isAnnouncement),
        { action: 'set', ids: [A] }, 'with a fresh fetch an id that is not an announcement channel is dropped');
});

// ── The message handler, with the settings and the feature log stubbed ──

function message({ channelId = A, channelType = 5, bot = false, type = 0, crosspostError = null } = {}) {
    const m = {
        id: '900000000000000001', url: 'https://discord.com/channels/1/2/3', type, poll: null,
        guild: { id: '800000000000000001' },
        channel: { id: channelId, type: channelType },
        author: { id: '700000000000000001', bot, username: 'kestrel', tag: 'kestrel' },
        crossposted: 0,
        async crosspost() { m.crossposted++; if (crosspostError) throw crosspostError; },
    };
    return m;
}

function deps(config) {
    const events = [];
    const loads = [];
    return {
        events, loads,
        loadConfig: async (guildId) => { loads.push(guildId); if (config instanceof Error) throw config; return config; },
        logFeatureEvent: async (guild, action, details) => { events.push({ action, details: details() }); },
    };
}

test('handler: no list publishes every announcement channel, as before', async () => {
    const d = deps(rules.configFromRow({ is_enabled: 1, channel_ids: null }));
    const m = message({ channelId: C });
    await handleAutoPublisher(m, d);
    assert.equal(m.crossposted, 1);
    assert.deepEqual(d.events.map(e => e.action), ['auto-publisher.published']);
});

test('handler: with chosen channels only those are published; others are left alone and not logged', async () => {
    const config = rules.configFromRow({ is_enabled: 1, channel_ids: JSON.stringify([A, B]) });
    const inList = message({ channelId: B });
    await handleAutoPublisher(inList, deps(config));
    assert.equal(inList.crossposted, 1);

    const other = message({ channelId: C });
    const d2 = deps(config);
    await handleAutoPublisher(other, d2);
    assert.equal(other.crossposted, 0);
    assert.deepEqual(d2.events, []);
});

test('handler: an unreadable saved list publishes nothing (fails closed)', async () => {
    const m = message({ channelId: A });
    const d = deps(rules.configFromRow({ is_enabled: 1, channel_ids: '{broken' }));
    await handleAutoPublisher(m, d);
    assert.equal(m.crossposted, 0);
    assert.deepEqual(d.events, []);
    assert.ok(/warnUnreadable\(guildId\)/.test(read('core/auto-publisher.js')), 'and it is logged as a warning');
});

test('handler: off, no row, bots, text channels and system messages are not published', async () => {
    for (const config of [{ is_enabled: false, channel_ids: [A] }, { is_enabled: false, channel_ids: null }, null]) {
        const m = message();
        await handleAutoPublisher(m, deps(config));
        assert.equal(m.crossposted, 0, JSON.stringify(config));
    }
    for (const opts of [{ bot: true }, { channelType: 0 }, { type: 6 }]) {
        const m = message(opts);
        const d = deps({ is_enabled: true, channel_ids: null });
        await handleAutoPublisher(m, d);
        assert.equal(m.crossposted, 0, JSON.stringify(opts));
        assert.deepEqual(d.loads, [], 'skipped before the settings are read');
    }
});

test('handler: a failed crosspost is logged per channel; a failed settings read is not a publish failure', async () => {
    const err = Object.assign(new Error('Missing Permissions'), { code: 50013 });
    const m = message({ channelId: A, crosspostError: err });
    const d = deps({ is_enabled: true, channel_ids: [A] });
    await handleAutoPublisher(m, d);
    assert.equal(d.events.length, 1);
    assert.equal(d.events[0].action, 'auto-publisher.failed');
    assert.equal(d.events[0].details.throttle.key, 'autopub-fail:' + A);
    assert.ok(d.events[0].details.fields.some(([k, v]) => k === 'Error code' && v === '50013'));

    const d2 = deps(new Error('db down'));
    const m2 = message();
    await handleAutoPublisher(m2, d2);
    assert.equal(m2.crossposted, 0);
    assert.deepEqual(d2.events, []);
});

// ── The command, with the settings stubbed ──

function interaction(sub, { channel = null, channelId = null, focused = '' } = {}) {
    const guildChannels = new Map([[A, { id: A, name: 'news', type: 5 }], [B, { id: B, name: 'patch-notes', type: 5 }]]);
    const i = {
        replies: [], responded: null,
        user: { id: '700000000000000001' },
        guild: { id: '800000000000000001', channels: { cache: guildChannels }, members: { me: null } },
        options: {
            getSubcommand: () => sub,
            getChannel: (name, required) => { if (!channel && required) throw new Error('required'); return channel; },
            getString: (name) => (name === 'channel-id' ? channelId : null),
            getFocused: () => focused,
        },
        async reply(r) { i.replies.push(r); },
        async respond(c) { i.responded = c; },
    };
    return i;
}

function store(config) {
    const saved = [];
    return {
        saved,
        getConfig: async () => config,
        setChannels: async (guildId, ids) => { saved.push(ids); return true; },
        enable: async () => true,
        disable: async () => true,
    };
}

test('command (c): remove-channel refuses the last chosen channel and points to all-channels; nothing is saved', async () => {
    const s = store({ is_enabled: true, channel_ids: [A] });
    const i = interaction('remove-channel', { channel: { id: A, type: 5 } });
    await autopublish.execute(i, s);
    assert.deepEqual(s.saved, [], 'not widened to every channel');
    assert.match(i.replies[0].content, /only chosen channel/);
    assert.match(i.replies[0].content, /\/alerts autopublish all-channels/);
    assert.match(i.replies[0].content, /\/alerts autopublish disable/);
});

test('command: remove-channel takes a deleted channel by id; all-channels is the explicit way back', async () => {
    const s = store({ is_enabled: true, channel_ids: [A, GONE] });
    const i = interaction('remove-channel', { channelId: GONE });
    await autopublish.execute(i, s);
    assert.deepEqual(s.saved, [[A]]);
    assert.match(i.replies[0].content, new RegExp(`deleted channel ${GONE} is no longer published`));

    const ac = interaction('remove-channel', { focused: '' });
    await autopublish.autocomplete(ac, s);
    assert.deepEqual(ac.responded, [{ name: '#news', value: A }, { name: `deleted channel ${GONE}`, value: GONE }], 'the list offers deleted channels too');

    const all = store({ is_enabled: true, channel_ids: [A] });
    const j = interaction('all-channels');
    await autopublish.execute(j, all);
    assert.deepEqual(all.saved, [null]);
    assert.match(j.replies[0].content, /every announcement channel again/);
});

test('command: enable after a failed settings read does not claim every channel', async () => {
    const i = interaction('enable');
    await autopublish.execute(i, store(null));
    assert.match(i.replies[0].content, /could not be read/);
    assert.doesNotMatch(i.replies[0].content, /every announcement channel/);
});

test('/alerts deploys with the channel subcommands inside its existing group, within the mount rules', async () => {
    const { buildDeployJson, commandChars, MAX_COMMAND_CHARS } = await import('../core/command-mounts.js');
    const alerts = (await import('../commands/admin/alerts.js')).default;
    const shoutout = (await import('../commands/admin/shoutout.js')).default;   // mounted under /alerts
    const out = buildDeployJson([alerts, shoutout], { applyRegistration: false });   // throws if over the limits
    assert.deepEqual(out.map(c => c.name), ['alerts'], 'no new top-level command');
    const json = out[0];
    assert.ok(json.options.length <= 25);
    assert.ok(commandChars(json) <= MAX_COMMAND_CHARS, `${commandChars(json)} characters`);
    const group = json.options.find(o => o.name === 'autopublish');
    assert.equal(group.type, 2);
    assert.deepEqual(group.options.map(o => o.name), ['enable', 'disable', 'status', 'add-channel', 'remove-channel', 'channels', 'all-channels']);
    const add = group.options.find(o => o.name === 'add-channel');
    assert.deepEqual(add.options.map(o => [o.name, o.type, o.channel_types, o.required]), [['channel', 7, [5], true]]);
    const remove = group.options.find(o => o.name === 'remove-channel');
    assert.deepEqual(remove.options.map(o => [o.name, o.type, o.required ?? false]), [['channel', 7, false], ['channel-id', 3, false]]);
    assert.deepEqual(remove.options[0].channel_types, [5], 'announcement channels only');
    assert.equal(remove.options[1].autocomplete, true);
    // Every new description is translated (the full check is tests/command-localization.test.js).
    for (const l of ['de', 'es-ES', 'fr', 'ja', 'pt-BR']) {
        const file = JSON.parse(read(`locales/commands/${l}.json`));
        for (const k of ['add-channel', 'add-channel.channel', 'remove-channel', 'remove-channel.channel', 'remove-channel.channel-id', 'channels', 'all-channels']) {
            assert.ok(file[`alerts.autopublish.${k}.description`], `${l}: alerts.autopublish.${k}`);
        }
    }
});

test('migration 516: adds channel_ids JSON NULL, idempotent, skipped without the table', async () => {
    const mig = await import('../migrations/516_auto_publisher_channels.js');
    assert.equal(typeof mig.up, 'function');
    assert.equal(typeof mig.down, 'function');
    assert.equal(mig.default.up, mig.up);
    const run = async (hasTable) => {
        const sql = [];
        const db = { query: async (q) => { sql.push(q); return [/information_schema/.test(q) ? (hasTable ? [{ 1: 1 }] : []) : []]; } };
        await mig.up(db);
        return sql;
    };
    assert.ok((await run(true)).some(q => /ALTER TABLE auto_publisher_config ADD COLUMN IF NOT EXISTS channel_ids JSON NULL/.test(q)));
    assert.ok(!(await run(false)).some(q => /ALTER/.test(q)), 'no table: nothing to alter');
});

test('the dashboard route: fresh channel fetch, explicit scope, pre-migration fallback', () => {
    const server = read('dashboard/server.js');
    const route = server.slice(server.indexOf("app.post('/manage/:guildId/update-autopublisher'"));
    const body = route.slice(0, route.indexOf('\n    });'));
    assert.ok(/await guild\.channels\.fetch\(\)/.test(body), 'validates against fetched channels, not a stale cache');
    assert.ok(/catch \(error\) \{ stale = true;/.test(body) && /\{ stale \}\)/.test(body), 'a failed fetch is passed on as stale');
    // The page loader: a failed read is flagged, never shown as "off, every channel".
    const loader = server.slice(server.indexOf('// Fetch autopublisher config'), server.indexOf('// Fetch forms with question'));
    assert.ok(/catch \(error\) \{[\s\S]*read_failed: true/.test(loader));
    assert.ok(body.indexOf('guild.channels.fetch()') < body.indexOf('dashboardChannelChoice(req.body, savedRows'), 'fetch before the check');
    assert.ok(/if \(choice\.action === 'error'\) return back\(/.test(body));
    assert.ok(/error\.code !== 'ER_BAD_FIELD_ERROR'/.test(body) && /if \(choice\.ids\) return back\('error=choosing_channels_needs/.test(body), 'before 516: the switch saves, a list says why it cannot');
});

async function renderUtilities(autoPublisherConfig, channels) {
    const { createViewEngine } = await import('../dashboard/services/view-engine.js');
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, cache: false });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopub-ut-'));
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/utilities'))}) %>`);
        return await engine.renderFile(file, {
            guild: { id: '222222222222222222', memberCount: 10 }, roles: [], channels,
            voiceChannels: [], categories: [], autoPublisherConfig, autorolesConfig: null, tempChannels: null,
        });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('the Utilities page: explicit scope, announcement channels only, deleted chosen channels stay selected', async () => {
    const channels = [
        { id: A, name: 'news', type: 5 }, { id: B, name: 'patch-notes', type: 5 }, { id: C, name: 'events <b>', type: 5 },
        { id: T, name: 'general', type: 0 },
    ];
    const html = await renderUtilities({ is_enabled: 1, channel_ids: JSON.stringify([A, GONE]) }, channels);
    assert.ok(/name="channel_scope" value="only" checked/.test(html), 'a saved list shows "Only these channels"');
    assert.ok(/name="channel_scope" value="all" >/.test(html));
    const select = html.slice(html.indexOf('id="autoPublisherChannels"'), html.indexOf('</select>', html.indexOf('id="autoPublisherChannels"')));
    assert.ok(new RegExp(`value="${A}"[^>]*selected`).test(select), 'chosen');
    assert.ok(new RegExp(`value="${B}"`).test(select) && !new RegExp(`value="${B}"[^>]*selected`).test(select), 'offered, not chosen');
    assert.ok(!select.includes(T), 'text channels are not offered');
    assert.ok(select.includes('#events &lt;b&gt;'), 'names are escaped');
    assert.ok(new RegExp(`<option value="${GONE}" selected>deleted channel \\(${GONE}\\)</option>`).test(select), '(b) a deleted chosen channel stays selected, so saving keeps it');
    assert.ok(/stays chosen until you deselect it/.test(html));
    assert.ok(/the chosen announcement channels are published/.test(html));

    const all = await renderUtilities({ is_enabled: 1, channel_ids: null }, channels);
    assert.ok(/name="channel_scope" value="all" checked/.test(all), 'no list shows "Every announcement channel"');

    const gone = await renderUtilities({ is_enabled: 1, channel_ids: JSON.stringify([GONE]) }, [{ id: T, name: 'general', type: 0 }]);
    assert.ok(new RegExp(`<option value="${GONE}" selected>`).test(gone), 'listed even with no announcement channels left');

    const none = await renderUtilities(null, [{ id: T, name: 'general', type: 0 }]);
    assert.ok(/This server has no announcement channels yet/.test(none));
});

test('the Utilities page: settings that could not be read show a notice and no auto-publish form', async () => {
    const channels = [{ id: A, name: 'news', type: 5 }];
    const html = await renderUtilities({ is_enabled: 0, read_failed: true }, channels);
    assert.ok(/The auto-publish settings could not be loaded/.test(html));
    assert.ok(!/update-autopublisher/.test(html), 'no form, so Save cannot write "off, every channel" over the real settings');
    assert.ok(!/name="channel_scope"/.test(html) && !/id="autoPublisherEnabled"/.test(html));
    assert.ok(/update-autoroles/.test(html), 'the rest of the page is unchanged');
    const ok = await renderUtilities({ is_enabled: 1, channel_ids: null }, channels);
    assert.ok(/update-autopublisher/.test(ok) && !/could not be loaded/.test(ok));
});
