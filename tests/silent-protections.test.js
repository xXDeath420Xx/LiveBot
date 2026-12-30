/*
 * A protection that is on and tells nobody. The overview's "needs attention" list says it (core/settings-agreement.js); its own page said
 * nothing: in 6 servers a raid alert would reach nobody, and in 2 AutoMod escalation was on without a rule (29 December 2026).
 */
import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import pool from '../utils/db.js';
import { openPage } from './fixtures/page-dom.js';
import { settingsFrom, OBF_ACTIONS, ESC_ACTIONS, QR_ACTIONS, OCR_ACTIONS } from '../core/message-threat-logic.js';

const G = '100000000000000971', CHANNEL = '300000000000000971';
let modLog = null, down = false, asked = 0;
const answer = async (sql) => {
    if (/FROM moderation_config/.test(sql)) { asked++; if (down) throw new Error('away'); return [[{ mod_log_channel_id: modLog }]]; }
    return [[]];
};
const real = { execute: pool.execute, query: pool.query };
pool.execute = answer; pool.query = answer;
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });
beforeEach(() => { modLog = null; down = false; asked = 0; });
const { silentAmong } = await import('../core/protection-alert.js');

test('silent: on, without a channel of its own and without a log to stand in', async () => {
    const configs = { raid: { enabled: 1, alert_channel_id: null }, selfbot: { enabled: 0 }, spam: { enabled: 1, alert_channel_id: CHANNEL } };
    assert.deepEqual(await silentAmong(G, configs), ['raid']);
    modLog = CHANNEL;
    assert.deepEqual(await silentAmong(G, configs), [], 'the mod log stands in');
    asked = 0;
    assert.deepEqual(await silentAmong(G, { raid: {}, selfbot: null, spam: { enabled: 1, threat_channel_id: CHANNEL } }), []);
    assert.equal(asked, 0, 'nothing is read when nothing is silent');
});

test('the raid page says it beside the alert channel of each protection it is true for', async () => {
    const page = (silentProtections) => openPage('advanced-protection', { locals: {
        guild: { id: G }, roles: [], channels: [], raidIncidents: [], selfbotDetections: [], raidConfig: { enabled: 1 }, selfbotConfig: { enabled: 1 }, adaptiveSpamConfig: null,
        inviteFilterConfig: null, inviteFilterEntries: { users: [], roles: [], channels: [] }, silentProtections,
    }, answer: async () => ({ status: 200, body: {} }) });
    const p = await page(['raid']);
    assert.match(p.text('cfk-silent-raid'), /^Raid detection is on, but nobody is told when it acts/);
    assert.deepEqual([p.$('cfk-silent-selfbot'), p.$('cfk-silent-spam')], [null, null]);
    assert.equal((await page([])).$('cfk-silent-raid'), null);
    const root = path.join(import.meta.dirname, '..');
    assert.match(fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8'), /silentAmong\(guildId, \{ raid: raidConfig, selfbot: selfbotConfig, spam: adaptiveSpamConfig \}\)/);
    assert.match(fs.readFileSync(path.join(root, 'dashboard/views/manage-tailwind.ejs'), 'utf8'), /'advanced-protection': \{[^\n]*silentProtections: locals\.silentProtections/);
});

test('the threats page says that escalation is on without a rule', async () => {
    const page = async (row) => {
        const state = {
            actor: { canConfigure: true, canBan: true }, migrated: true, settings: settingsFrom(row), limits: { ocrRules: 50, ignored: 50 }, qrDecoder: true,
            options: { obf: OBF_ACTIONS, esc: ESC_ACTIONS, qr: QR_ACTIONS, ocr: OCR_ACTIONS, ocrTypes: ['contains'], webhooks: ['ignore', 'log', 'delete'] },
            breaker: { limit: 5, windowMinutes: 10, recentBans: 0, trippedAt: null }, botPerms: { ban: true, timeout: true, delete: true, manageGuild: true }, automodRule: { name: 'x', patterns: 1 },
            channels: [], botTopPosition: 5, roles: [], ignored: [], ocrRules: [], counts: {}, stats: [], reviewPingMembers: [],
        };
        return openPage('message-threats', { locals: { guild: { id: G }, roles: [], channels: [] }, answer: async (m, url) => ({ status: 200, body: /\/message-threats\/?$/.test(url) ? state : { ok: true, rules: [], reviews: [], detections: [], rows: [] } }) });
    };
    const shown = async (row) => { const p = await page(row); return [!p.$('cfk-esc-no-rule').hasAttribute('hidden') && !p.$('cfk-esc-no-rule').hidden, p.text('mtEscBadge')]; };
    assert.deepEqual(await shown({ esc_enabled: 1, esc_rule_ids: null }), [true, 'On, no rule chosen']);
    assert.deepEqual(await shown({ esc_enabled: 1, esc_rule_ids: '["500000000000000001"]' }), [false, 'On · 1 rule(s) enforced']);
    assert.deepEqual(await shown({ esc_enabled: 0, esc_rule_ids: null }), [false, 'Off']);
});
