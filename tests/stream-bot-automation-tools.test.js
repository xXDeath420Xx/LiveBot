import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import './fixtures/stream-bot-steps.js';
import { openPage, renderPage } from './fixtures/page-script.js';
import { createAutomationToolsRouter } from '../dashboard/routes/stream-bot-automation-tools.js';
import { automationSummary, catalog, runView, RUN_SOURCE } from '../dashboard/services/stream-bot-view.js';
import { testFields, cleanTyped, testEvent, handEvent } from '../core/stream-bot/by-hand.js';
import { copyName } from '../core/stream-bot/copy-name.js';
import { checkConditions } from '../core/stream-bot/conditions.js';
import { EVENT_TYPES } from '../core/stream-bot/events.js';
import { LIMITS, validateActions, actionType, clientParams } from '../core/stream-bot/actions.js';

/*
 * The automation list and the Test button (SBOT-13, SBOT-21, SBOT-51): search, filters, Copy and Run now, a test with a certain amount,
 * message, reward or role, and a name for everything that can start a run. No database, no network.
 */
const CHANNELS = [{ platform: 'kick', platform_user_id: 700 }, { platform: 'twitch', platform_user_id: '900000001' }];
const cheer = { id: 5, name: 'Big cheers', enabled: true, trigger_type: 'cheer', trigger_config: {}, conditions: [{ type: 'amount', min: 1000 }, { type: 'role', roles: ['moderator'], mode: 'any' }], actions: [{ type: 'chat.send', platform: 'event', text: 'Thanks' }] };
const passes = (a, ev) => checkConditions(a.conditions, ev, { test: true }).ok;

// ── the made-up event ──
test('a test takes the amount, message and role that were typed; without them it is the made-up event', () => {
    const plain = testEvent(cheer, CHANNELS, cleanTyped({}));
    assert.deepEqual([plain.amount, plain.platform, plain.channelId, plain.test, passes(cheer, plain)], [500, 'twitch', '900000001', true, false]);
    assert.equal(passes(cheer, testEvent(cheer, CHANNELS, cleanTyped({ amount: '1500', roles: ['moderator'] }))), true);
    const none = testEvent(cheer, CHANNELS, cleanTyped({ roles: [], message: 'hi' }));
    assert.deepEqual([none.user.roles, none.message], [[], 'hi']);
    assert.deepEqual(cleanTyped({ amount: 'lots', message: 7, roles: ['king', 'vip'], profile: 3 }), { roles: ['vip'] });
});

test('a chat test says the command, and a reward test is for the reward the automation waits for unless another is typed', () => {
    const chat = (match) => testEvent({ trigger_type: 'chat', trigger_config: { match, platforms: ['kick'] } }, CHANNELS, {});
    assert.deepEqual([chat({ mode: 'command', text: 'hug' }).message, chat({ mode: 'command', text: '!hug' }).message, chat({ mode: 'contains', text: 'gg' }).message], ['!hug', '!hug', 'gg']);
    assert.equal(chat({ mode: 'command', text: '!hug' }).platform, 'kick');
    const by = (c) => ({ trigger_type: 'redemption', trigger_config: {}, conditions: [c] });
    for (const c of [{ type: 'text', field: 'reward', mode: 'exact', text: 'Hydrate' }, { type: 'metadata', path: 'rewardId', op: 'eq', value: 'abc-1' }, { type: 'metadata', path: 'rewardId', op: 'in', value: 'abc-1|abc-2' }, { type: 'metadata', path: 'reward', op: 'contains', value: 'Hydr' }]) {
        assert.equal(passes(by(c), testEvent(by(c), CHANNELS, {})), true, JSON.stringify(c));
        assert.equal(passes(by(c), testEvent(by(c), CHANNELS, cleanTyped({ reward: 'Confetti' }))), false, `another reward: ${JSON.stringify(c)}`);
    }
    // The reward in the trigger itself (trigger_config.reward).
    const tied = (typed) => testEvent({ trigger_type: 'redemption', trigger_config: { reward: { id: 'abc-1', title: 'Hydrate' } } }, CHANNELS, typed).metadata;
    assert.deepEqual([tied({}).reward, tied({}).rewardId, tied({ reward: 'hydrate' }).rewardId], ['Hydrate', 'abc-1', 'abc-1']);
    assert.notEqual(tied({ reward: 'Confetti' }).rewardId, 'abc-1');
    assert.equal(testEvent({ trigger_type: 'gone' }, CHANNELS, {}), null);
});

// ── the routes ──
function box({ automations, run = { runId: 902, status: 'ok' } }) {
    const calls = [];
    const rows = structuredClone(automations);
    return { calls, rows, sb: {
        store: { ensureProfile: async () => ({ id: 7 }), listChannels: async () => CHANNELS, listAutomations: async () => rows, getAutomation: async (pid, id) => rows.find((a) => pid === 7 && a.id === id) || null,
            createAutomation: async (pid, a) => { rows.push({ ...a, id: 100 + rows.length }); return rows.at(-1).id; }, getRun: async () => ({ steps: [{ at: '1', type: 'chat.send', status: 'dry' }], checks: [], skipReason: null }) },
        ingest: { recordTest: async () => 44 }, hub: { notify: (pid, kind, m) => calls.push(['notify', m.type]) },
        engine: { runAutomation: async (profile, a, ev, o) => { calls.push(['run', a.id, ev, o]); if (run instanceof Promise) return run; return run; } } } };
}
async function ask(b, method, url, body, { user = { id: '100000000000000999', username: 'juniper' }, ...o } = {}) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; next(); });
    app.use('/', createAutomationToolsRouter({ getSb: async () => b.sb, waitMs: 30, ...o }));
    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
        const r = await fetch(`http://127.0.0.1:${srv.address().port}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
        return { status: r.status, body: await r.json() };
    } finally { srv.close(); }
}
const url = (id, what) => `/stream/bot/api/automations/${id}/${what}`;

test('Test passes on what was typed and stays a test; nobody signed out gets anywhere', async () => {
    const b = box({ automations: [cheer] });
    const r = await ask(b, 'POST', url(5, 'test'), { dryRun: true, overrides: { amount: 1500, roles: ['moderator'] } });
    assert.deepEqual([r.status, r.body.runId, r.body.steps.length], [200, 902, 1]);
    const [, id, ev, o] = b.calls[0];
    assert.deepEqual([id, ev.amount, ev.user.roles, ev.test], [5, 1500, ['moderator'], true]);
    assert.deepEqual(o, { source: 'test', eventId: 44, test: true, dryRun: true, skipTrigger: true });
    for (const what of ['test', 'run', 'copy']) {
        assert.equal((await ask(b, 'POST', url(5, what), {}, { user: null })).status, 401);
        assert.equal((await ask(b, 'POST', url(99, what))).status, 404);
    }
    assert.equal(b.calls.length, 1);
});

test('Run now carries it out for real and without a viewer, only while it is on, and does not wait for ever', async () => {
    const b = box({ automations: [cheer, { ...cheer, id: 6, enabled: false }] });
    assert.deepEqual((await ask(b, 'POST', url(5, 'run'))).body, { ok: true, runId: 902, status: 'ok' });
    const [, , ev, o] = b.calls[0];
    assert.deepEqual([ev.user, ev.message, ev.test, ev.metadata.via], [null, null, undefined, 'dashboard']);
    assert.deepEqual(o, { source: 'dashboard', manual: true });
    const off = await ask(b, 'POST', url(6, 'run'));
    assert.deepEqual([off.status, b.calls.length], [409, 1]);
    assert.match(off.body.error, /switched off/);
    const slow = box({ automations: [cheer], run: new Promise(() => {}) });
    assert.deepEqual((await ask(slow, 'POST', url(5, 'run'))).body, { ok: true, runId: null, status: 'running' });
    assert.equal(handEvent(cheer, 'dashboard').type, 'cheer');
});

test('Copy: everything the same, another name, switched off', async () => {
    const b = box({ automations: [cheer, { ...cheer, id: 6, name: 'Big cheers (copy)' }] });
    const r = await ask(b, 'POST', url(5, 'copy'));
    const made = b.rows.at(-1);
    assert.deepEqual([r.body.id, made.id, made.name, made.enabled], [made.id, made.id, 'Big cheers (copy 2)', false]);
    assert.deepEqual([made.trigger_type, made.conditions, made.actions], [cheer.trigger_type, cheer.conditions, cheer.actions]);
    assert.deepEqual(b.calls, [['notify', 'automations_changed']]);
    assert.ok(copyName('x'.repeat(100), []).length === 100);
});

// ── the pages ──
const HUG = { ...cheer, id: 1, name: 'Fun: !hug', trigger_type: 'chat', trigger_config: { match: { mode: 'command', text: '!hug' } } };
const LIST = [HUG, { ...HUG, id: 2, name: 'Fun: !dice', enabled: false, trigger_config: { match: { mode: 'regex', text: '^(?:!dice|!roll)(?:\\s|$)' } } },
    { ...cheer, id: 3, last_run_at: '2026-11-18T20:00:00Z' }, { ...cheer, id: 4, name: 'Raid thanks', trigger_type: 'raid', last_run_at: '2026-11-19T20:00:00Z' },
    { ...cheer, id: 7, name: 'Music: !sr', trigger_type: 'chat', trigger_config: { match: { mode: 'command', text: '!sr' } } }, { ...cheer, id: 8, name: 'Follow: thanks', trigger_type: 'follow' }];
const listLocals = (list = LIST) => ({ active: 'automations', pageTitle: 'Automations', profile: { id: 7 }, max: LIMITS.automations, hasVoice: false, automations: list.map((a) => automationSummary(a, { studio: true, overlay: true })) });
const openList = (o = {}) => openPage({ view: 'stream-bot/automations', locals: listLocals(), scripts: ['stream-bot.js'], ...o });
const shown = (p) => p.$$('[data-auto]').filter((r) => !r.hidden).map((r) => Number(r.getAttribute('data-auto')));

test('the list: search by name or command, trigger, group and state, last run first, and what was chosen comes from the address', async () => {
    const p = await openList();
    assert.deepEqual(shown(p), [1, 2, 3, 4, 7, 8]);
    await p.type(p.$('#sb-auto-q'), 'ROLL');
    assert.deepEqual(shown(p), [2], 'the words of a pattern are found, and shown as they are typed');
    assert.match(p.text('[data-auto="2"]'), /When: Chat message “!dice, !roll”/);
    assert.equal(p.text('#sb-auto-count'), '1 of 6');
    await p.type(p.$('#sb-auto-q'), 'nothing like this');
    assert.equal(p.$('#sb-auto-none').hidden, false);
    await p.click(p.$('#sb-auto-clear'));
    await p.change(p.$('#sb-auto-group'), 'Fun');
    assert.deepEqual(shown(p), [1, 2]);
    await p.change(p.$('#sb-auto-on'), '1');
    assert.deepEqual(shown(p), [1]);
    const back = await openList({ search: '?when=cheer&sort=run' });
    assert.deepEqual([shown(back), back.$('#sb-auto-when').value], [[3], 'cheer']);
    const byRun = await openList({ search: '?sort=run' });
    assert.deepEqual(shown(byRun).slice(0, 2), [4, 3]);
    assert.equal((await renderPage('stream-bot/automations', listLocals(LIST.slice(0, 3)))).includes('sb-auto-filters'), false, 'a short list needs no filter');
});

test('the list: Copy opens the copy, Run now asks first and says in the row what came of it', async () => {
    const p = await openList({ routes: { 'POST /stream/bot/api/automations/3/copy': { ok: true, id: 55 }, 'POST /stream/bot/api/automations/3/run': { ok: true, runId: 902, status: 'partial' },
        'POST /stream/bot/api/automations/2/run': { status: 409, ok: false, error: 'It is switched off. Switch it on first, or open it and use Test.' } } });
    p.answer(false);
    await p.click(p.$('[data-run-automation="3"]'));
    assert.equal(p.fetched.length, 0);
    p.answer(true);
    await p.click(p.$('[data-run-automation="3"]'));
    assert.match(p.text('[data-auto="3"] .cf-status-line'), /Finished, some actions failed\. Open the run/);
    await p.click(p.$('[data-run-automation="2"]'));
    assert.match(p.text('[data-auto="2"] .cf-status-line'), /switched off/);
    await p.click(p.$('[data-copy-automation="3"]'));
    assert.equal(p.window.location.href, '/stream/bot/automations/55');
});

const editor = (automation, routes = {}) => openPage({ view: 'stream-bot/automation-edit', scripts: ['stream-bot.js'], routes, locals: { active: 'automations', pageTitle: automation.name, profile: { id: 7 }, automation,
    editorData: { automation, catalog: catalog({ studio: true, overlay: true }), automations: [], guilds: [], guildChannels: {}, linkedPlatforms: ['twitch'], atLimit: false, max: LIMITS.automations, studio: null } } });

test('the editor: Test shows a field for what the event carries, and sends what is typed', async () => {
    const p = await editor(cheer, { 'POST /stream/bot/api/automations/5/test': { ok: true, status: 'ok', dryRun: true, steps: [] } });
    const visible = () => ['amount', 'message', 'reward', 'role'].filter((k) => !p.$(`#sb-test-${k}-row`).hidden);
    assert.deepEqual(visible(), ['amount', 'message', 'role']);
    assert.equal(p.text('#sb-test-amount-desc'), 'Empty for 500 bits.');
    await p.click(p.$('#sb-test-run'));
    assert.deepEqual(p.fetched.at(-1).body, { dryRun: true, overrides: {} });
    p.$('#sb-test-amount').value = '1500';
    p.$('#sb-test-role').value = 'none';
    await p.click(p.$('#sb-test-run'));
    assert.deepEqual(p.fetched.at(-1).body.overrides, { amount: '1500', roles: [] });
    await p.change(p.$('#sb-trigger-type'), 'redemption');
    assert.deepEqual(visible(), ['amount', 'message', 'reward', 'role']);
    await p.change(p.$('#sb-trigger-type'), 'stream.online');
    assert.deepEqual(visible(), []);
    for (const t of EVENT_TYPES) assert.doesNotThrow(() => testFields(t.type));
});

test('limits: one number for the editor and the server, far above what anybody has', () => {
    assert.ok(LIMITS.steps >= 100 && LIMITS.automations >= 1000);
    assert.equal(catalog().limits.steps, LIMITS.steps);
    const many = (n) => Array.from({ length: n }, () => ({ type: 'delay', seconds: 1 }));
    assert.equal(validateActions(many(LIMITS.steps), {}).ok, true);
    assert.match(validateActions(many(LIMITS.steps + 1), {}).errors[0], /At most 100 actions/);
});

test('two things that did nothing are gone: the Style box of the alert step and the overlay token on Devices', async () => {
    assert.equal(actionType('overlay.alert').fields.some((f) => f.name === 'style'), false);
    const old = { type: 'overlay.alert', title: 'Hi', message: '', durationMs: 5000, style: 'default' };
    const saved = validateActions([old], {});
    assert.deepEqual([saved.ok, saved.value[0].style], [true, undefined], 'a step saved before still saves');
    assert.deepEqual(await clientParams(old, async (x) => x), { title: 'Hi', message: '', durationMs: 5000 });
    const p = await openPage({ view: 'stream-bot/devices', scripts: ['stream-bot.js'], locals: { active: 'devices', pageTitle: 'Devices', devices: [] }, routes: { 'POST /stream/bot/api/devices/pairing-code': { ok: true, code: 'ABCD-1234', expiresAt: '2026-11-20T20:00:00Z' } } });
    assert.doesNotMatch(p.html, /Overlay token|sb-token/);
    await p.submit(p.$('#sb-pair-form'));
    assert.deepEqual([p.$('#sb-pair-code').value, p.$('#sb-pair-code').getAttribute('type')], ['ABCD-1234', 'password'], 'pairing Studio works as before, with the code covered');
    assert.equal(p.text('#sb-pair-status'), 'The code is ready.', 'and nowhere else on the page');
});

test('everything that starts a run has a name on Run history', async () => {
    const fs = await import('node:fs');
    const used = new Set();
    for (const dir of ['core/stream-bot', 'dashboard/routes', 'dashboard/services', 'jobs']) {
        for (const f of fs.readdirSync(new URL(`../${dir}/`, import.meta.url), { recursive: true }).map(String).filter((x) => x.endsWith('.js'))) {
            const src = fs.readFileSync(new URL(`../${dir}/${f.replaceAll('\\', '/')}`, import.meta.url), 'utf8');
            for (const m of src.matchAll(/runAutomation\([^;]*?source: '([a-z_]+)'/g)) used.add(m[1]);
        }
    }
    assert.ok(used.size >= 9, [...used].join(', '));
    for (const s of [...used, 'dashboard', 'test']) assert.ok(RUN_SOURCE[s], `"${s}" would be shown as a code word`);
    const run = runView({ id: 1, automationId: 3, automationName: 'x', source: 'deck', status: 'ok', startedAt: '2026-11-18T20:00:00Z' });
    const html = await renderPage('stream-bot/runs', { active: 'runs', pageTitle: 'Run history', profile: { id: 7 }, runs: [run], filters: {}, statuses: [], automations: [], olderHref: null, newestHref: null });
    assert.match(html, /<td>Phone deck<\/td>/);
});
