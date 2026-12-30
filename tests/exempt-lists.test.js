import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { G, GONE, HELPER, MANAGER, MOD, OWNER, THEM, close, db, world } from './fixtures/moderation-world.js';
import { openPage, viaApp } from './fixtures/page-dom.js';
import pool from '../utils/db.js';
import { changeLogMiddleware } from '../core/dashboard-changes.js';
import { saveSelfbotSettings, selfbotExemptRoles, selfbotForm } from '../core/selfbot-settings.js';
import { setTrusted } from '../core/anti-nuke-settings.js';

/*
 * Three lists that only a command could change, or nothing at all, are on their pages (audit of 29 December 2026, MOD-19): whom anti-nuke
 * trusts, the roles self-bot detection leaves alone, and the roles the shared ban list leaves alone.
 */
// The tables of this test, next to those of the moderation stand-in.
const trusted = new Map();
let selfbot = null;
const rest = pool.execute;
pool.execute = pool.query = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT .+ FROM anti_nuke_whitelist/.test(q)) return [[...trusted].map(([user_id, added_at]) => ({ user_id, added_at })), []];
    if (/^INSERT IGNORE INTO anti_nuke_whitelist/.test(q)) { const isNew = !trusted.has(params[1]); if (isNew) trusted.set(params[1], new Date()); return [{ affectedRows: isNew ? 1 : 0 }, []]; }
    if (/^DELETE FROM anti_nuke_whitelist/.test(q)) return [{ affectedRows: trusted.delete(params[1]) ? 1 : 0 }, []];
    if (/^SELECT exempt_roles FROM selfbot_detection_config/.test(q)) return [selfbot ? [selfbot] : [], []];
    const m = /^INSERT INTO selfbot_detection_config \((.+?)\)/.exec(q);
    if (m) { selfbot = { ...selfbot, ...Object.fromEntries(m[1].split(', ').map((c, i) => [c, params[i]])) }; return [{ affectedRows: 1 }, []]; }
    return rest(sql, params);
};
let w = world();
const app = express();
app.use(express.json(), (req, _res, next) => { req.guildObject = w.guild; req.user = { id: req.get('x-as') || OWNER, username: 'session-name' }; next(); });
app.use(changeLogMiddleware());
app.use('/api/guilds/:guildId/protection-settings', (await import('../dashboard/routes/api/features/protection-settings.js')).default);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(async () => { server.closeAllConnections?.(); server.close(); await close(); });
const origin = `http://127.0.0.1:${server.address().port}`;
const settle = () => new Promise((r) => setTimeout(r, 40));
const ask = async (method, path, body, as) => { const r = await viaApp(origin, as ?? OWNER)(method, `/api/guilds/${G}/protection-settings${path}`, body && JSON.stringify(body)); return [r.status, r.body]; };

test('whom anti-nuke trusts: changed on the page, said in the server, counted at once', async () => {
    w = world();
    const dropped = [];
    w.guild.client.antiNukeManager = { invalidateWhitelistCache: (...a) => dropped.push(a) };
    assert.deepEqual(await ask('POST', '/trusted', { id: THEM }), [200, { message: 'Anti-nuke no longer counts what them does.' }]);
    assert.deepEqual(await ask('POST', '/trusted', { id: THEM }), [200, { message: 'them was on the list already.' }]);
    const [, d] = await ask('GET', '/trusted');
    assert.deepEqual([d.canChange, d.users.map((u) => [u.id, u.displayName, u.inServer, !!u.addedAt])], [true, [[THEM, 'them', true, true]]]);
    assert.deepEqual(await ask('DELETE', `/trusted/${THEM}`), [200, { message: 'Anti-nuke counts what them does again.' }]);
    assert.deepEqual(await ask('DELETE', `/trusted/${THEM}`), [200, { message: 'them was not on the list.' }]);
    assert.deepEqual(dropped, Array(4).fill([G, THEM]));
    await settle();
    assert.deepEqual(db.changes.map((c) => [c.summary, c.user_id]), [['Put them on the trusted list of anti-nuke', OWNER], ['Took them off the trusted list of anti-nuke', OWNER]], 'Recent changes: only what changed something');
    assert.equal(await setTrusted({ id: G, client: {} }, { id: GONE }, true, { by: { id: OWNER }, where: 'Dashboard' }), true, 'a dashboard process has no manager of its own');
    trusted.clear();
});

test('who may change it, and what is refused', async () => {
    w = world();
    for (const [as, status] of [[HELPER, 403], [MOD, 403], [MANAGER, 200], [OWNER, 200]]) assert.equal((await ask('POST', '/trusted', { id: THEM }, as))[0], status, as);
    assert.equal((await ask('DELETE', `/trusted/${THEM}`, null, HELPER))[0], 403);
    assert.equal((await ask('GET', '/trusted', null, HELPER))[1].canChange, false);
    assert.equal((await ask('POST', '/trusted', { id: 'me' }))[0], 400);
    assert.equal((await ask('POST', '/trusted', { id: '100000000000000099' }))[0], 404);
    assert.deepEqual([...trusted.keys()], [THEM]);
    trusted.clear();
});

const LISTS = { guild: { id: G }, roles: [{ id: '300000000000000001', name: 'Staff', hexColor: '#5865f2' }, { id: '300000000000000002', name: 'Bots', hexColor: '#000000' }], channels: [] };
test('the page: find somebody, trust them, take them off again', async () => {
    w = world();
    w.guild.members.search = async () => new Map([[THEM, w.members.get(THEM)]]);
    const p = await openPage('_trusted-people', { locals: LISTS, answer: viaApp(origin, OWNER) });
    assert.match(p.text('cfk-trusted-rows'), /Nobody is on the list/);
    const search = p.all('#cfk-trusted-rows input')[0];
    await p.submit(p.all('#cfk-trusted-rows form')[0]);
    assert.match(p.text('cfk-trusted-rows'), /Write a name, a mention or a user ID first/);
    search.value = 'the';
    await p.submit(p.all('#cfk-trusted-rows form')[0]);
    await p.press('Trust', '#cfk-trusted-rows');
    assert.deepEqual([...trusted.keys()], [THEM]);
    assert.match(p.text('cfk-trusted-rows'), /themSince .+ no longer counts what them does\./);
    await p.press('Remove', '#cfk-trusted-rows');
    assert.equal(trusted.size, 0);
    assert.match(p.text('cfk-trusted-rows'), /Nobody is on the list.+counts what them does again/);
    assert.deepEqual(p.unnamed(), []);
    const helper = await openPage('_trusted-people', { locals: LISTS, answer: viaApp(origin, HELPER) });
    assert.deepEqual([helper.all('#cfk-trusted-rows button'), helper.text('cfk-trusted-rows')], [[], 'Nobody is on the listAnti-nuke counts everybody except the server owner and our own bots.'], 'nothing to press for somebody who may not');
});

test('self-bot detection: the form and the command save by the same rules', async () => {
    selfbot = null;
    const form = { enabled: 'on', min_response_time_ms: '5', message_burst_threshold: '20', message_burst_window_ms: 'x', pattern_threshold: '3', action: 'mute', alert_channel_id: '' };
    await saveSelfbotSettings(G, selfbotForm({ ...form, selfbot_shown: '1', selfbot_mute_minutes: '99999', selfbot_purge: 'on', exempt_roles: ['300000000000000001', 'x', '300000000000000001'] }));
    assert.deepEqual(selfbot, { guild_id: G, min_response_time_ms: 10, message_burst_threshold: 20, message_burst_window_ms: 1000, pattern_threshold: 3, mute_duration_minutes: 10080, enabled: 1, purge_messages: 1, action: 'mute', alert_channel_id: null, exempt_roles: '["300000000000000001"]' });
    assert.deepEqual(await selfbotExemptRoles(G), ['300000000000000001']);
    await saveSelfbotSettings(G, selfbotForm({ ...form, selfbot_shown: '1', selfbot_mute_minutes: '30', exempt_roles: '300000000000000002' }));
    assert.deepEqual([selfbot.purge_messages, selfbot.exempt_roles], [0, '["300000000000000002"]'], 'one role comes as text, a switch that is off not at all');
    await saveSelfbotSettings(G, selfbotForm(form));
    assert.deepEqual([selfbot.mute_duration_minutes, selfbot.exempt_roles], [30, '["300000000000000002"]'], 'a form from before keeps them');
    await saveSelfbotSettings(G, selfbotForm({ ...form, selfbot_shown: '1' }));
    assert.deepEqual([selfbot.exempt_roles, selfbot.mute_duration_minutes], ['[]', 60], 'nothing chosen is an answer');
    await saveSelfbotSettings(G, { action: 'lockdown' });
    assert.deepEqual([selfbot.action, selfbot.enabled], ['alert', 1], 'only what is given changes');
});

test('the pages show the lists as they are and send them back', async () => {
    const base = { ...LISTS, csrfToken: 't', raidIncidents: [], selfbotDetections: [], raidConfig: null, adaptiveSpamConfig: null, inviteFilterConfig: null, inviteFilterEntries: { users: [], roles: [], channels: [], invites: [] } };
    const ap = await openPage('advanced-protection', { locals: { ...base, selfbotConfig: { enabled: 1, action: 'mute', exempt_roles: ['300000000000000002'], purge_messages: 1, mute_duration_minutes: 45 } }, answer: async () => ({ status: 200, body: {} }) });
    const chosen = (p, id) => p.all(`#${id} option`).filter((o) => o.hasAttribute('selected')).map((o) => o.textContent);
    assert.deepEqual([chosen(ap, 'cfk-ap-selfbot-roles'), ap.$('cfk-ap-selfbot-mute').getAttribute('value'), ap.$('cfk-ap-selfbot-purge').hasAttribute('checked')], [['Bots'], '45', true]);

    const sent = [];
    const gb = await openPage('global-ban', { locals: { ...base, globalBanConfig: { enabled: 1, exempt_roles: ['300000000000000001'] } },
        answer: async (method, url, body) => { if (method === 'PUT') sent.push(JSON.parse(body)); return { status: 200, body: { success: true, entries: [], logs: [], reports: [], stats: null, pagination: { page: 1, pages: 1, total: 0 } } }; } });
    assert.deepEqual(chosen(gb, 'cfk-gb-exempt'), ['Staff']);
    for (const o of gb.all('#cfk-gb-exempt option')) o.selected = o.textContent === 'Bots';
    await gb.submit(gb.$('globalban-config-form'));
    assert.deepEqual(sent.map((b) => b.exempt_roles), [['300000000000000002']]);
});
