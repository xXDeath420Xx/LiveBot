/*
 * A chart with nothing to draw says so in a sentence instead of leaving a blank area: verification (last 30 days), the bans on the
 * overview's security panel, the AI checks on Protection settings. The pages' own scripts run here in a small DOM.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { dialogStandIn } from './fixtures/dialog.js';

const views = path.join(import.meta.dirname, '../dashboard/views');
const engine = createViewEngine({ viewsDir: views });
const G = '100000000000000001';

/** The partial's page after its script has asked `answers` ({ "<end of the address>": body }) and drawn. */
async function open(partial, answers) {
    const { parseHTML } = await import('linkedom');
    const html = engine.renderFile(path.join(views, `partials/manage/${partial}.ejs`), { guild: { id: G, name: 'Maple Hollow' }, pageTitle: 'Test' });
    const { window, document } = parseHTML(`<html><body>${html}</body></html>`);
    window.HTMLElement.prototype.scrollIntoView = () => {};
    const context = {
        document, window: { addEventListener() {}, matchMedia: () => ({ matches: false }) }, console, URLSearchParams, Date, Math, JSON, Promise, Map, Set, Error, Intl,
        CustomEvent: window.CustomEvent, Event: window.Event, localStorage: { getItem: () => null, setItem() {} }, location: { search: '' },
        setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, CFDialog: dialogStandIn({ yes: false }),
        fetch: async (url) => {
            const key = Object.keys(answers).find((k) => url.split('?')[0].endsWith(k));
            return { ok: !!key, status: key ? 200 : 404, json: async () => (key ? answers[key] : { error: 'not in this test' }) };
        },
    };
    const script = [...document.querySelectorAll('script')].map((s) => s.textContent).filter((s) => s.trim()).at(-1);
    vm.runInNewContext(script, context);
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    return { shown: (id) => !document.getElementById(id).hasAttribute('hidden'), text: (id) => document.getElementById(id).textContent.trim(), count: (sel) => document.querySelectorAll(sel).length };
}

test('verification: no bars for a month without anything, a sentence in their place', async () => {
    const stats = { verified: 0, failed: 0, timedOut: 0, wrong: 0, kicked: 0, banned: 0, held: 0, pruneHeld: 0, pruned: 0, pendingVerify: 0, pendingPrune: 0, rate: null, days: 30, daily: [] };
    const page = (s) => open('verification', { '/verification/': { stats: { ...stats, ...s }, config: null, describe: 'Off', defaults: {}, actor: {} } });
    const none = await page({});
    assert.deepEqual([none.shown('vfChart'), none.shown('cfk-vf-chart-empty')], [false, true]);
    assert.match(none.text('cfk-vf-chart-empty'), /^Nobody has verified, failed or been auto-pruned in the last 30 days\./);
    const some = await page({ verified: 2, daily: [{ day: new Date().toISOString().slice(0, 10), passed: 2, failed: 0, pruned: 0 }] });
    assert.deepEqual([some.shown('vfChart'), some.shown('cfk-vf-chart-empty')], [true, false]);
    assert.equal(some.count('#vfChart .vf-day .p'), 1);
});

test('security overview: no bans in 30 days is a sentence, without an empty chart and its legend', async () => {
    const day = (total) => ({ date: '2026-12-01', automated: total, manual: 0, total });
    const page = (banChart, bans30d) => open('_security-overview', { '/insight/overview': { score: { level: 'Good', percent: 80, on: 8, total: 10 }, protections: [], threats: { total: 0, byProtection: [] }, bans30d, banChart, topRules: [], recentBans: [], lockdowns: [], lastScans: [] } });
    const none = await page([day(0), day(0)], { automated: 0, manual: 0 });
    assert.deepEqual([none.text('sovBanTotals'), none.shown('sovBanChart')], ['Nobody was banned in 30 days.', false]);
    const some = await page([day(0), day(3)], { automated: 3, manual: 0 });
    assert.deepEqual([some.text('sovBanTotals'), some.shown('sovBanChart'), some.count('#sovChart g')], ['3 automatic · 0 by people or other bots', true, 2]);
});

test('protection settings: no AI checks is a sentence, without a frame and a legend of zeros', async () => {
    const ai = (n) => ({ configured: true, settings: { avatar: { mode: 'off', confidence: 0.9 }, text: { mode: 'off', confidence: 0.9 }, nsfw: { advise: false }, dailyCap: 50 }, today: { used: 0, cap: 50 }, model: 'demo', perMinute: 5, series: [{ date: '2026-12-01', text: n }] });
    const none = await open('protection-settings', { '/ai': ai(0) });
    assert.deepEqual([none.shown('psAiChart'), none.shown('psAiLegend'), none.shown('cfk-ps-ai-none')], [false, false, true]);
    const some = await open('protection-settings', { '/ai': ai(4) });
    assert.deepEqual([some.shown('psAiChart'), some.shown('psAiLegend'), some.shown('cfk-ps-ai-none')], [true, true, false]);
});
