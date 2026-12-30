import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import './fixtures/stream-bot-steps.js';
import { parseStreamElements } from '../core/stream-bot/import/streamelements.js';
import { buildPlan } from '../core/stream-bot/import/mapper.js';
import { applyPlan, createImportStore } from '../core/stream-bot/import/apply.js';
import { planRemoval, removeImport } from '../core/stream-bot/import/remove.js';
import { createImportService } from '../core/stream-bot/import/index.js';
import { importPage } from '../scripts/site-shots/stream-bot-import-demo.mjs';
import { openPage, demo, ROOT } from './fixtures/page-script.js';

/*
 * Import, SBOT-34: a past import can be opened again, and "Remove what this import added" takes out what nobody turned on, used or
 * changed since, and nothing else. The stores are kept in memory (one test looks at the SQL); the page runs in a small DOM.
 */
const later = (d) => new Date(new Date(d).getTime() + 60_000).toISOString();

/** The parts of the stream bot store and the import store that an import and its removal use, in memory. */
function memory() {
    let n = 0;
    const T0 = '2026-12-01T10:00:00.000Z';
    const autos = new Map(), commands = new Map(), timers = new Map(), items = new Map(), imports = new Map(), values = new Map();
    const uses = { other: new Set() };
    const store = {
        countAutomations: async () => autos.size, listAutomations: async () => [...autos.values()], getAutomation: async (pid, id) => autos.get(Number(id)) || null,
        createAutomation: async (pid, a) => { const id = ++n; autos.set(id, { ...structuredClone(a), id, enabled: false, created_at: T0, updated_at: T0 }); return id; },
        updateAutomation: async (pid, id, a) => { autos.set(id, { ...autos.get(id), ...structuredClone(a), id }); },
        deleteAutomation: async (pid, id) => autos.delete(Number(id)), listChannels: async () => [],
        variableStore: { get: async (p, o, k) => values.get(k) ?? null, set: async (p, o, k, v) => { values.set(k, v); return {}; } },
    };
    const key = (s, k, i) => `${s}|${k}|${i}`;
    const importStore = {
        createImport: async () => { const id = ++n; imports.set(id, { id, sources: 'streamelements', createdAt: T0, summary: null, report: null }); return id; },
        finishImport: async (id, { summary, report }) => { Object.assign(imports.get(id), structuredClone({ summary, report })); },
        getImport: async (pid, id) => (imports.has(id) ? structuredClone(imports.get(id)) : null),
        listItems: async () => [...items.values()], getItem: async (pid, s, k, i) => items.get(key(s, k, i)) || null,
        upsertItem: async (pid, x) => { const k = key(x.source, x.kind, x.sourceId); items.set(k, { id: items.get(k)?.id || ++n, source: x.source, kind: x.kind, source_id: String(x.sourceId), target_kind: x.targetKind, target_ref: x.targetRef, data: x.data ? structuredClone(x.data) : null, import_id: x.importId }); },
        setItemData: async (pid, id, data) => { for (const r of items.values()) if (r.id === id) r.data = structuredClone(data); },
        deleteItem: async (pid, id) => { for (const [k, r] of items) if (r.id === id) items.delete(k); },
        channelBotsFor: async () => [], channelCommandExists: async (id) => commands.has(id), channelCommandByName: async (ch, name) => [...commands.values()].find((c) => c.name === name) || null,
        insertChannelCommand: async (c) => { const id = ++n; commands.set(id, { id, name: c.name, is_enabled: 0, use_count: 0, created_by: c.createdBy, created_at: T0, updated_at: null }); return id; },
        getChannelCommand: async (id) => commands.get(id) || null, deleteChannelCommand: async (id) => { commands.delete(id); },
        insertBotTimer: async (pid, v, by) => { const id = ++n; timers.set(id, { id, profile_id: pid, name: v.name, message: v.message, extra_messages: JSON.stringify(v.extraMessages), rotation: v.rotation, interval_min: v.intervalMin, is_enabled: 0, only_live: v.onlyLive ? 1 : 0, min_chat_lines: v.minChatLines, automation_id: v.automationId, platforms: v.platforms, send_count: 0, created_by: by }); return id; },
        getTimer: async (id) => timers.get(id) || null, getBotTimerFull: async (id) => timers.get(id) || null, deleteTimer: async (pid, id) => { timers.delete(id); },
        automationUses: async () => ({ timers: [...timers.values()].filter((t) => t.automation_id).map((t) => ({ id: t.id, automationId: t.automation_id })), other: uses.other }),
    };
    return { store, importStore, autos, commands, timers, items, imports, uses, auto: (name) => [...autos.values()].find((a) => a.name.endsWith(name)) };
}

const se = (command, over = {}) => ({ _id: command, command, reply: 'Hello', aliases: [], keywords: [], cooldown: { user: 0, global: 0 }, accessLevel: 100, enabled: true, type: 'say', cost: 0, ...over });
const FILE = () => ({ streamelements: { commands: [se('plain'), se('vips', { accessLevel: 400 }), se('subs', { accessLevel: 250 }), se('deaths', { accessLevel: 400, reply: 'Deaths: ${count}', count: 7 })],
    timers: [{ _id: 't1', name: 'Socials', enabled: true, chatLines: 0, messages: ['One', 'Two'], interval: { online: 15, offline: 30 }, onlineEnabled: true, offlineEnabled: false }] } });
const CTX = { channels: [{ platform: 'twitch', platformUserId: '900000001' }], channelBots: [{ id: 12, platform: 'twitch', channelId: '900000001' }], builtins: new Set() };
const run = async (m) => (await applyPlan({ ...m, profileId: 1, plan: buildPlan([parseStreamElements(FILE())], CTX) })).importId;
const names = (list) => list.map((x) => x.name).sort();

test('nothing touched: everything goes but the counter, and the same file brings it all back', async () => {
    const m = memory();
    const id = await run(m);
    assert.deepEqual([m.autos.size, m.commands.size, m.timers.size], [3, 1, 1]);
    const out = await removeImport({ ...m, profileId: 1, importId: id });
    assert.equal(out.removed, 5);
    assert.deepEqual(out.left, []);
    assert.deepEqual([m.autos.size, m.commands.size, m.timers.size], [0, 0, 0]);
    assert.deepEqual([...m.items.values()].map((x) => x.kind), ['counter'], 'a counter cannot be told apart from the streamer\'s own');
    const past = m.imports.get(id);
    assert.equal(past.summary.removed, 5);
    assert.deepEqual(names(past.report.results.filter((r) => r.removed)), ['!deaths', '!plain', '!subs', '!vips', 'Socials']);
    assert.equal((await planRemoval({ ...m, profileId: 1, importId: id })).remove.length, 0, 'once is enough');
    await run(m);
    assert.deepEqual([m.autos.size, m.commands.size, m.timers.size], [3, 1, 1]);
    assert.equal(await removeImport({ ...m, profileId: 1, importId: 999 }), null);
});

test('what was turned on, used or changed stays, each with its reason', async () => {
    const m = memory();
    const id = await run(m);
    m.auto('!vips').enabled = true;
    m.auto('!subs').actions = [{ type: 'chat.send', platform: 'event', text: 'My own words' }];
    const [cmd] = m.commands.values();
    cmd.use_count = 2;
    const [timer] = m.timers.values();
    timer.message = 'My own words';
    const out = await removeImport({ ...m, profileId: 1, importId: id });
    assert.equal(out.removed, 1, 'only !deaths');
    assert.deepEqual(Object.fromEntries(out.left.map((x) => [x.name, x.why])), { '!vips': 'It is on', '!subs': 'You changed it', '!plain': 'You changed or used it', Socials: 'It may have been changed' });
    assert.deepEqual([m.autos.size, m.commands.size, m.timers.size], [2, 1, 1]);
    // A command that was only opened and saved counts as changed too.
    cmd.use_count = 0;
    cmd.updated_at = later(cmd.created_at);
    assert.equal((await planRemoval({ ...m, profileId: 1, importId: id })).remove.length, 0);
});

test('an automation something else uses stays, and so does what it runs', async () => {
    const m = memory();
    const id = await run(m);
    const [vips, subs, deaths] = ['!vips', '!subs', '!deaths'].map((n) => m.auto(n));
    await m.store.createAutomation(1, { name: 'My own', trigger_type: 'follow', trigger_config: {}, conditions: [], actions: [{ type: 'if', check: {}, then: [{ type: 'automation.run', automationId: subs.id }], else: [] }] });
    m.uses.other.add(deaths.id);
    const p = await planRemoval({ ...m, profileId: 1, importId: id });
    assert.deepEqual(names(p.remove), ['!plain', '!vips', 'Socials']);
    assert.deepEqual(p.left.map((x) => x.why), ['Something you kept uses it', 'Something you kept uses it']);
    assert.ok(vips.id);
});

test('a second import removes only what it created itself', async () => {
    const m = memory();
    await run(m);
    const second = await run(m);
    assert.deepEqual((await planRemoval({ ...m, profileId: 1, importId: second })).remove, []);
});

test('the store: what uses an automation is read from timers, store items, decks, overlays and settings; deletes name the profile', async () => {
    const sent = [];
    const answers = { store_items: [{ v: 5 }], decks: [{ v: '{"buttons":[{"automationId":6},{"automationId": "7"}]}' }], overlays: [{ v: { tiers: [{ automationId: 8 }] } }] };
    const db = { query: async (sql, params) => {
        sent.push([sql.replace(/\s+/g, ' '), params]);
        if (/tokes_timers/.test(sql)) return [[{ id: 3, automation_id: 4 }]];
        const t = Object.keys(answers).find((k) => sql.includes(`stream_bot_${k}`));
        if (!t && /stream_bot_profiles/.test(sql)) throw new Error('no such table');
        return [t ? answers[t] : []];
    } };
    const s = createImportStore({ db });
    const uses = await s.automationUses(9);
    assert.deepEqual([uses.timers, [...uses.other].sort()], [[{ id: 3, automationId: 4 }], [5, 6, 7, 8]], 'a missing table is no reason to stop');
    sent.length = 0;
    await s.deleteItem(9, 1);
    await s.deleteTimer(9, 2);
    assert.match(sent[0][0], /^DELETE FROM `stream_bot_import_items` WHERE profile_id = \? AND id = \?$/);
    assert.match(sent[1][0], /WHERE id = \? AND profile_id = \? AND is_enabled = 0$/);
    assert.deepEqual([sent[0][1], sent[1][1]], [[9, 1], [2, 9]]);
});

test('the service: a past import says how much can go, and a removal is in the activity log', async () => {
    const m = memory();
    const log = [];
    const svc = createImportService({ ...m, db: { query: async () => [[]] }, activity: async (e) => { log.push(e); } });
    const id = await run(m);
    const past = await svc.past(1, id);
    assert.deepEqual([past.import.id, past.removal], [id, { remove: 5, left: 0 }]);
    assert.equal(await svc.past(1, 12345), null);
    await svc.remove(1, id);
    assert.deepEqual(log.map((e) => [e.area, e.action, e.after]), [['import', 'delete', { removed: 5, left: 0 }]]);
    await svc.remove(1, id);
    assert.equal(log.length, 1, 'nothing removed is nothing to log');
});

// ── the page ────────────────────────────────────────────────────────────────────────────────
const PAST = { id: 3, sources: 'firebot,streamerbot', createdAt: '2026-11-18T21:04:00.000Z', report: { results: [
    { source: 'firebot', kind: 'command', sourceId: 'a', name: '!hug', result: 'created', detail: 'Created, switched off', links: [{ label: 'Open', href: '/stream/bot/automations/5' }] },
    { source: 'firebot', kind: 'timer', sourceId: 't', name: 'Socials', result: 'created', detail: 'Created, switched off', links: [] }] } };

test('the page: each past import opens, says where things are now, and can be taken out again after a question', async () => {
    const { locals } = await importPage(demo, { root: ROOT });
    const gone = PAST.report.results.map((r, i) => (i ? r : { ...r, removed: true, links: [] }));
    const page = await openPage({ view: 'stream-bot/import', locals, scripts: ['stream-bot-import.js'], routes: {
        'GET /stream/bot/api/import/history/3': { ok: true, import: PAST, removal: { remove: 1, left: 1 } },
        'DELETE /stream/bot/api/import/history/3': { ok: true, removed: 1, left: [{ name: 'Socials', why: 'It is on' }], results: gone },
    } });
    const hrefs = page.$$('#sbi-result .cf-section-desc a').map((a) => a.getAttribute('href'));
    assert.deepEqual(hrefs, ['/stream/bot/automations', '/stream/bot/timers', '/studio/web/commands#swo', '/stream/bot/import/switchover'], 'timers are on the Timers tab, not on the Kick page');
    const open = page.$('[data-open-import="3"]');
    assert.equal(open.getAttribute('href'), '/stream/bot/import?open=3#sbi-result', 'a real link');
    await page.click(open);
    assert.equal(page.$('#sbi-result').hidden, false);
    assert.match(page.text('#sbi-res-title'), /^Import from Firebot and Streamer\.bot, /);
    assert.deepEqual(page.$$('#sbi-results .cf-list-title').map((x) => x.textContent), ['2 items created', '!hug', 'Socials']);
    assert.equal(page.$('#sbi-undo').hidden, false);

    page.answer(false);
    await page.click(page.$('#sbi-remove'));
    assert.equal(page.fetched.filter((f) => f.method === 'DELETE').length, 0, 'nothing happens without a yes');
    assert.match(page.confirms[0], /Remove 1 thing this import added\?/);
    page.answer(true);
    await page.click(page.$('#sbi-remove'));
    assert.match(page.text('#sbi-res-status'), /^1 thing removed\. Left as they are: Socials \(it is on\)\.$/);
    assert.match(page.$$('#sbi-results .cf-list-item')[1].textContent, /Removed again/);
    assert.equal(page.$$('#sbi-results a').length, 0, 'no link to something that is gone');
    assert.equal(page.$('#sbi-undo').hidden, true);
});

test('the page: the address of a past import opens it on load; without anything to remove there is no button', async () => {
    const { locals } = await importPage(demo, { root: ROOT });
    const routes = { 'GET /stream/bot/api/import/history/3': { ok: true, import: PAST, removal: { remove: 0, left: 2 } }, 'GET /stream/bot/api/import/history/4': { status: 404, ok: false, error: 'That import does not exist.' } };
    const page = await openPage({ view: 'stream-bot/import', locals, scripts: ['stream-bot-import.js'], routes, search: '?open=3' });
    assert.equal(page.$('#sbi-result').hidden, false);
    assert.equal(page.$('#sbi-undo').hidden, true);
    const other = await openPage({ view: 'stream-bot/import', locals, scripts: ['stream-bot-import.js'], routes, search: '?open=4' });
    assert.match(other.text('#sbi-res-status'), /That import does not exist/);
    const plain = await openPage({ view: 'stream-bot/import', locals, scripts: ['stream-bot-import.js'], routes });
    assert.equal(plain.$('#sbi-result').hidden, true);
});
