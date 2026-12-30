import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

/*
 * Reports to the shared ban list and appeals against it, from one server (core/global-ban-reports.js): who files, that nobody else learns
 * who did and where, and that one server decides only for itself. Over the real routes and in the page; database and Discord are stand-ins.
 * The rights for accepting are asked in core/global-ban-manager.js (tests/global-ban-appeals.test.js).
 */
process.env.SUPER_ADMIN_IDS = '100000000000000099';
const G = '100000000000000001', OTHER = '100000000000000002';
const OWNER = '100000000000000010', MOD = '100000000000000020', MANAGER = '100000000000000021', THEM = '100000000000000030', PEER = '100000000000000031', BOT = '100000000000000032';
const GONE = '100000000000000040', BANNED = '100000000000000041', STRANGER = '100000000000000042';
const link = (guild) => `https://discord.com/channels/${guild}/400000000000000001/500000000000000001`;
const ENTRY = { id: 7, user_id: THEM, severity: 'high', category: 'scam', reason: `see ${link(OTHER)}`, evidence: JSON.stringify([link(OTHER), 'https://example.com/shot.png', 'javascript:alert(1)']), source: 'manual_report', active: 1, created_at: '2026-12-01',
    reporter_id: MANAGER, reporter_name: 'a-moderator', source_guild_id: OTHER };
const asked = [];
let appeals = [];
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    asked.push([q, params]);
    if (/FROM global_ban_appeals a JOIN/.test(q)) return [appeals];
    if (/COUNT\(\*\) as total FROM global_ban_entries/i.test(q)) return [[{ total: 1 }]];
    if (/FROM global_ban_entries/.test(q)) return [[Object.fromEntries(q.match(/^SELECT (.*?) FROM/)[1].split(',').map((c) => [c.trim(), ENTRY[c.trim()] ?? null]))]];
    if (/FROM global_ban_action_log WHERE user_id = \? AND guild_id = \?/.test(q)) return [[{ action: 'alert', details: `seen in ${params[1]}`, created_at: new Date() }]];
    if (/^SELECT COUNT/.test(q)) return [[{ n: 0 }]];
    return [/^SELECT/i.test(q) ? [] : { affectedRows: 1, insertId: 12 }];
};
const { default: router } = await import('../dashboard/routes/features/global-ban.js');
const { default: GlobalBanManager } = await import('../core/global-ban-manager.js');
const { reportPerson, appealsFor } = await import('../core/global-ban-reports.js');
const { withoutServer, evidenceTexts } = await import('../core/global-ban-privacy.js');
const { actorIn } = await import('../core/staff-rights.js');
const { openPage, viaApp } = await import('./fixtures/page-dom.js');

const person = (id, username, position, ...may) => ({ id, displayName: username, permissions: new PermissionsBitField(may), roles: { highest: { position } }, user: { id, username, tag: username, bot: id === BOT } });
const members = new Collection([person(OWNER, 'owner', 60), person(MOD, 'mod', 20, P.ModerateMembers), person(MANAGER, 'manager', 20, P.ManageGuild), person(THEM, 'them', 5), person(PEER, 'peer', 20)].map((m) => [m.id, m]));
const everybody = new Map([...members.values()].map((m) => m.user).concat([GONE, BANNED, STRANGER, BOT].map((id, i) => person(id, ['gone', 'banned', 'stranger', 'a-bot'][i], 0).user)).map((u) => [u.id, u]));
const filed = [];
const accepted = [];
const guild = {
    id: G, name: 'Test', ownerId: OWNER,
    members: { cache: new Collection(), fetch: async (o) => {
        const ids = [].concat(o?.user ?? o);
        const found = members.filter((m) => ids.includes(m.id));
        if (Array.isArray(o?.user)) return found;
        if (!found.size) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return found.first();
    } },
    bans: { fetch: async () => new Collection([[BANNED, { reason: 'Global Ban: scam (high)' }]]) },
};
guild.client = {
    users: { cache: new Collection(), fetch: async (id) => everybody.get(String(id)) ?? Promise.reject(new Error('Unknown User')) },
    globalBanManager: {
        reportUser: async (...a) => { filed.push(a); return { success: true, reportId: 12 }; },
        acceptAppealHere: async (...a) => { accepted.push(a); return { success: true, scope: 'server', unbanned: true }; },
    },
};
const app = express();
let summary;
app.use(express.json(), (req, res, next) => {
    Object.assign(req, { guildObject: guild, user: { id: req.get('x-as'), username: 'who', guilds: [{ id: G, permissions: '32' }] }, isAuthenticated: () => true });
    res.on('finish', () => { summary = res.locals.changeSummary; });
    next();
});
app.use('/api/guilds', router);
app.get('/api/guilds/:guildId/protection-settings/members', (req, res) => res.json({ members: [...everybody.values()].filter((u) => u.id === req.query.q || u.username === req.query.q).map((u) => ({ id: u.id, username: u.username, displayName: u.username })) }));
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const origin = `http://127.0.0.1:${server.address().port}`;
after(async () => { server.closeAllConnections?.(); server.close(); Object.assign(pool, real); await pool.end().catch(() => {}); });
beforeEach(() => { filed.length = accepted.length = asked.length = 0; appeals = []; summary = undefined; });
const ask = async (method, path, body, as = MOD) => { const r = await viaApp(origin, as)(method, `/api/guilds/${G}/global-ban/${path}`, body && JSON.stringify(body)); return [r.status, r.body]; };
const report = { user: THEM, category: 'scam', severity: 'high', reason: 'Asked for money and left', evidence: `${link(G)}\n\n https://example.com/shot.png ` };

test('who may report whom: Timeout Members, nobody of the same rank or above, no bots, and not oneself', async () => {
    const as = async (who, more = {}) => { const r = await reportPerson({ guild, manager: guild.client.globalBanManager, actor: await actorIn(guild, who), userId: THEM, ...report, ...more }); return r.ok ? 'filed' : r.text; };
    assert.equal(await as(MANAGER), 'You need the Timeout Members permission in this server to do that.');
    assert.equal(await as(STRANGER), 'You are not in this server, or Discord did not answer just now. Try again in a moment.');
    assert.match(await as(MOD, { userId: PEER }), /same rank as you or a higher one, so you cannot report them/);
    assert.match(await as(MOD, { userId: OWNER }), /cannot report them/);
    assert.equal(await as(MOD, { userId: BOT }), 'You cannot report bots.');
    assert.equal(await as(MOD, { userId: MOD }), 'You cannot report yourself.');
    assert.equal(await as(MOD, { userId: '100000000000000088' }), 'Discord knows nobody with this ID.');
    for (const gap of [{ reason: ' ' }, { evidence: '\n' }]) assert.match(await as(MOD, gap), /^Say what happened and what shows it/);
    assert.match(await as(MOD, { reason: 'x'.repeat(1025) }), /at most 1024 characters: that is what Discord shows in one field\. It is 1025 now/);
    assert.equal(await as(MOD, { category: 'ugly' }), 'Choose what they did and how bad it is.');
    assert.equal(filed.length, 0);
    assert.deepEqual([await as(MOD), await as(OWNER), await as(MOD, { userId: GONE })], ['filed', 'filed', 'filed'], 'also about somebody who left');
    assert.deepEqual(filed[0], [MOD, G, THEM, 'scam', 'high', [link(G), 'https://example.com/shot.png'], 'Asked for money and left']);
});

test('from the page: the same rules, and only this server\'s own history says who it was', async () => {
    assert.deepEqual(await ask('POST', 'reports', report, MANAGER), [400, { error: 'You need the Timeout Members permission in this server to do that.' }]);
    const [status, d] = await ask('POST', 'reports', report);
    assert.equal(status, 200);
    assert.match(d.message, /^them is reported \(report 12\)\. Three approvals from at least two servers/);
    assert.equal(summary, 'Reported them to the shared ban list (report 12)');
});

test('a link to a message says which server it was, so nobody gets it: not in the list, a record, an alert\'s button or an appeal', async () => {
    assert.equal(withoutServer(`a ${link(OTHER)}, b canary.discordapp.com/channels/1/2`), 'a [a message in the server that reported them] b [a message in the server that reported them]');
    assert.equal(withoutServer(`${link(G)} ${link(OTHER)}`, { own: G, instead: 'a message in another server' }), `${link(G)} [a message in another server]`);
    assert.deepEqual([evidenceTexts('plain words'), evidenceTexts('["a",null,""]'), evidenceTexts(null)], [['plain words'], ['a'], []]);
    const [, list] = await ask('GET', 'entries');
    const [, lookup] = await ask('GET', `lookup/${THEM}`);
    const record = await new GlobalBanManager({}).getUserRecord(THEM, G);
    for (const e of [list.entries[0], lookup.record.entries[0], record.entries[0]]) assert.deepEqual([e.reason, e.evidence], ['see [a message in the server that reported them]', ['[a message in the server that reported them]', 'https://example.com/shot.png', 'javascript:alert(1)']]);
    assert.deepEqual(record.actionLog.map((l) => l.details), [`seen in ${G}`], 'what other servers and the team did stays with them');
    for (const seen of [list, lookup, record]) for (const secret of [OTHER, ENTRY.reporter_name, ENTRY.reporter_id]) assert.ok(!JSON.stringify(seen).includes(secret), secret);
});

test('a server sees the appeals of people who have to do with it, and accepts one for itself', async () => {
    const appeal = (id, user_id, more = {}) => ({ id, user_id, reason: `It was a mistake, ${link(OTHER)}`, evidence: null, created_at: '2026-12-20', severity: 'high', category: 'mass_dm', here: 0, ...more });
    appeals = [appeal(1, STRANGER), appeal(2, THEM), appeal(3, BANNED, { evidence: JSON.stringify([link(G)]) }), appeal(4, GONE, { here: 1 })];
    assert.deepEqual((await appealsFor(guild)).map((a) => a.id), [2, 3, 4], 'a member, somebody banned here, somebody the list acted on here');
    const [, d] = await ask('GET', 'appeals');
    assert.deepEqual([d.canAccept, d.appeals.map((a) => a.user.username ?? a.user.id), d.appeals[0].reason, d.appeals[1].evidence], [true, ['them', 'banned', 'gone'], 'It was a mistake, [a message in another server]', [link(G)]]);
    const [, none] = await ask('GET', 'appeals', undefined, MANAGER);
    assert.deepEqual([none.canAccept, none.appeals, none.why], [false, [], 'You need the Timeout Members permission in this server to do that.'], 'the texts are for moderators');
    assert.deepEqual(await ask('POST', 'appeals/3/accept', { note: ' Welcome back ' }), [200, { success: true, message: 'Accepted for this server. Their ban here is lifted.' }]);
    assert.deepEqual(accepted, [[MOD, 3, G, 'Welcome back']], 'who, which one, and only this server');
    assert.equal(summary, 'Accepted global ban appeal 3 for this server');
    assert.equal((await ask('POST', 'appeals/x/accept'))[0], 400);
});

test('the page: report somebody, accept an appeal after one question, and people\'s words stay words', async () => {
    appeals = [{ id: 3, user_id: BANNED, reason: '<img src=x> please', evidence: '["https://example.com/a"]', created_at: '2026-12-20', severity: 'high', category: 'mass_dm', here: 1 }];
    const locals = { guild: { id: G } };
    const p = await openPage('_global-ban-cases', { locals, answer: viaApp(origin, MOD) });
    p.dialog.yes = false;
    assert.equal(p.$('cfk-gbr-form').hidden, true, 'first who');
    p.all('#cfk-gbr-rows input')[0].value = 'them';
    await p.submit(p.all('#cfk-gbr-rows form')[0]);
    await p.press('Choose');
    assert.match(p.text('cfk-gbr-rows'), new RegExp(`User ID ${THEM}Somebody else`));
    p.$('cfk-gbr-reason').value = 'Asked for money and left';
    p.$('cfk-gbr-evidence').value = 'https://example.com/shot.png';
    await p.submit(p.$('cfk-gbr-form'));
    assert.match(p.dialog.asked[0], /^Report them to the moderators of every server that uses the list\? A report cannot be taken back\.$/);
    assert.equal(filed.length, 0, 'not sure: nothing sent');
    p.dialog.yes = true;
    await p.submit(p.$('cfk-gbr-form'));
    assert.deepEqual(filed[0].slice(2), [THEM, 'scam', 'medium', ['https://example.com/shot.png'], 'Asked for money and left']);
    assert.match(p.text('cfk-gbr-rows'), /them is reported \(report 12\)/);
    assert.equal(p.$('cfk-gbr-form').hidden, true);

    assert.match(p.text('cfk-gba-rows'), /Appeal 3, written .+\. On the list for mass dm, high\.<img src=x> pleaseEvidence: https:\/\/example\.com\/a/);
    assert.equal(p.all('#cfk-gba-rows img, #cfk-gba-rows a[href^="http"]').length, 0);
    await p.press('Accept for this server');
    assert.equal(accepted.length, 0, 'it says what happens first');
    p.all('#cfk-gba-rows input')[0].value = 'Welcome back';
    await p.press('Accept');
    assert.deepEqual(accepted, [[MOD, 3, G, 'Welcome back']]);
    assert.match(p.text('cfk-gba-head'), /Their ban here is lifted/);
    assert.deepEqual(p.unnamed(), []);

    const linked = await openPage('_global-ban-cases', { locals, search: `?page=global-ban&report=${GONE}`, answer: viaApp(origin, MOD) });
    assert.match(linked.text('cfk-gbr-rows'), new RegExp(`User ID ${GONE}`), 'the Trading page sends people here with somebody chosen');
    const other = await openPage('_global-ban-cases', { locals, answer: viaApp(origin, MANAGER) });
    assert.match(other.text('cfk-gbr-rows'), /Only moderators can report somebody.*Timeout Members/);
    assert.match(other.text('cfk-gba-rows'), /Only moderators can see the appeals.*Timeout Members/);
});
