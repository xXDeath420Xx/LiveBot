import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ACTION_TYPES, CONDITION_TYPES, EVENT_TYPES } from './fixtures/stream-bot-steps.js';
import { openPage, demo, ROOT } from './fixtures/page-script.js';
import { importPage } from '../scripts/site-shots/stream-bot-import-demo.mjs';
import { GAPS, INTEGRATIONS, CATEGORIES } from '../core/stream-bot/import/catalog.js';
import { parseFirebot } from '../core/stream-bot/import/firebot.js';
import { parseStreamerbot } from '../core/stream-bot/import/streamerbot.js';
import { SB_SUBACTION_NAMES } from '../core/stream-bot/import/streamerbot-types.js';
import { buildPlan } from '../core/stream-bot/import/mapper.js';
import { reportOf, pageJson } from '../core/stream-bot/import/report.js';
import { firebotFiles, streamerbotFiles } from './fixtures/stream-bot-import.js';

/*
 * Import, SBOT-8: the page said "not in CertiFried yet" about things that had been there for months. What an import leaves out is now
 * either something CertiFried has (with the step, condition or page to use) or something it does not have, and the names used in those
 * texts are compared with the real steps, conditions and triggers here. No database, no network.
 */
const labels = new Set([...ACTION_TYPES, ...CONDITION_TYPES, ...EVENT_TYPES].map((x) => x.label));

test('every step, condition and trigger a text names exists under that name', () => {
    const wrong = [];
    for (const [key, g] of Object.entries(GAPS)) for (const [, name] of g.todo.matchAll(/"([^"]+)"/g)) if (!labels.has(name)) wrong.push(`${key}: ${name}`);
    assert.deepEqual(wrong, []);
    for (const [key, g] of Object.entries(GAPS)) {
        assert.equal(typeof g.have, 'boolean', key);
        if (g.have) assert.ok(g.todo, `${key} is here, so it says how to add it`);
        assert.doesNotMatch(`${g.label} ${g.todo}`, /\byet\b|phase|planned|coming soon/i, `${key}: no plans or dates`);
    }
    for (const [key, i] of Object.entries(INTEGRATIONS)) assert.ok([true, false, 'instead'].includes(i.have) && i.todo, key);
});

test('every kind of thing the parsers leave out has its own text, and every text is still used', () => {
    const dir = path.join(ROOT, 'core/stream-bot/import');
    const src = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && f !== 'catalog.js').map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    const literal = new Set([...src.matchAll(/'([a-z]+(?:\.[a-z_]+)?)'/g)].map((m) => m[1]));
    assert.deepEqual(Object.keys(GAPS).filter((k) => !literal.has(k)), [], 'no text without a use');
    const used = new Set([...src.matchAll(/(?:\bgap\(|gap: |gaps\.push\(|\|\| )'([a-z]+\.[a-z_]+|code)'/g)].map((m) => m[1]));
    assert.deepEqual([...used].filter((k) => !(k in GAPS)), [], 'no kind without a text');
});

const ctx = { channels: [{ platform: 'twitch', platformUserId: '900000001' }], channelBots: [{ id: 12, platform: 'twitch', channelId: '900000001' }], builtins: new Set(['so']) };
const code = (name) => Number(Object.keys(SB_SUBACTION_NAMES).find((k) => SB_SUBACTION_NAMES[k] === name));

test('the preview says what was left out and what to do, with a step\'s own name when there is no match', () => {
    const exported = { data: { commands: [{ id: 'c1', command: '!go', sources: 1 }, { id: 'c2', command: '!web', sources: 1 }], actions: [
        { id: 'a1', name: 'Go', enabled: true, triggers: [{ id: 't1', type: 401, commandId: 'c1' }], subActions: [{ type: code('CreateClip'), index: 0 }, { type: code('ToastNotification'), title: 'x', index: 1 }, { type: code('RunExecutable'), index: 2 }] },
        { id: 'a2', name: 'Web', enabled: true, triggers: [{ id: 't2', type: 401, commandId: 'c2' }], subActions: [{ type: code('ToastNotification'), title: 'x', index: 0 }] }] } };
    const plan = buildPlan([parseStreamerbot({ exported })], ctx);
    const go = plan.items.find((i) => i.name === '!go');
    assert.equal(go.status, 'changed');
    assert.ok(go.why.includes('Left out: Toast notification (no match in CertiFried). The rest of the automation was brought over without them.'), go.why.join(' | '));
    assert.ok(go.why.some((w) => /^Left out: Start a program on your PC\. Add the program in CertiFried Studio .*"Run a program on your PC"/.test(w)), go.why.join(' | '));
    const web = plan.items.find((i) => i.name === '!web');
    assert.equal(web.status, 'skipped');
    assert.match(web.why[0], /^Nothing in it could be brought over: Toast notification \(no match in CertiFried\)/);
    const gaps = reportOf(plan).gaps;
    assert.deepEqual(gaps.map((g) => [g.key, g.have, g.count]), [['unknown.effect', false, 2], ['program.run', true, 1]]);
    assert.ok(gaps.every((g) => typeof g.todo === 'string' && !('phase' in g) && !('why' in g)));
});

test('things that came over are not called missing: VIP commands, saved rewards, pattern commands', () => {
    const plan = buildPlan([parseFirebot({ files: firebotFiles() }), parseStreamerbot({ files: streamerbotFiles() })], ctx);
    const keys = plan.gaps.map((g) => g.key);
    for (const k of ['command.roles', 'rewards.manage', 'command.regex_trigger', 'trigger.viewer_arrived']) assert.ok(!keys.includes(k), k);
    assert.ok(plan.items.some((i) => i.kind === 'reward' && i.target));
});

test('the page keeps the two kinds apart: add by hand, and not in CertiFried', async () => {
    const report = { counts: {}, groups: {}, media: [], obs: [], checklist: [{ service: 'crowdcontrol', label: 'Crowd Control', todo: 'x', have: 'instead', from: ['Streamer.bot'] }, { service: 'z', label: 'Z', todo: 'y', have: false, from: ['Firebot'] }],
        gaps: [{ key: 'a', label: 'Sub-commands', have: true, todo: 'Add a switch', count: 2, examples: ['!x'] }, { key: 'b', label: 'A random sound', have: false, todo: 'Upload them', count: 1, examples: [] }] };
    const { locals } = await importPage(demo, { root: ROOT });
    const importData = pageJson({ preview: { id: 'p1', files: {}, stripped: {}, viewers: {}, report }, categories: CATEGORIES });
    const page = await openPage({ view: 'stream-bot/import', locals: { ...locals, importData }, scripts: ['stream-bot-import.js'] });
    const rows = (id) => page.$$(`#${id} tbody tr`).map((r) => [...r.querySelectorAll('td')].map((c) => c.textContent.trim().replace(/\s+/g, ' ')));
    assert.equal(page.text('#sbi-byhand summary'), 'Add these by hand (1)');
    assert.deepEqual(rows('sbi-byhand'), [['Sub-commands!x', '2 times', 'Add a switch']]);
    assert.equal(page.text('#sbi-gaps summary'), 'Not in CertiFried (1)');
    assert.deepEqual(rows('sbi-gaps'), [['A random sound', '1 time', 'Upload them']]);
    const list = page.$$('#sbi-connect .cf-list-item').map((c) => c.textContent);
    assert.match(list[0], /Done another way/);
    assert.match(list[1], /Not available/);
});
