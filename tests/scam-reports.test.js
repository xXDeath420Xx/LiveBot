import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

/*
 * Reports about scammers and sellers (/engage report, the Trading page; core/scam-reports.js): staff decide, one server's word stays in
 * that server, and what a member sent goes no further by itself. The tables are arrays here; no MariaDB, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const G = '100000000000000001', OTHER = '100000000000000002';
const OWNER = '100000000000000010', MOD = '100000000000000020', MANAGER = '100000000000000021', THEM = '100000000000000030', PEER = '100000000000000031', MEMBER = '100000000000000033', GONE = '100000000000000040';
let reports = [], list = [];
let broken = false;     // the watchlist cannot be written
let staffChannel = null;
const real = { execute: pool.execute, query: pool.query };
const ours = (r) => ['user', 'seedbank', 'website', 'other'].includes(r.report_type);   // the others are core/domain-reports.js's
const isOpen = (r) => ours(r) && ['pending', 'investigating'].includes(r.status);
const copies = (rows) => [rows.map((r) => ({ ...r }))];
pool.execute = pool.query = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    const like = (v) => String(v ?? '').toLowerCase().includes(String(params[1]).replaceAll('%', '').toLowerCase());
    if (/^SELECT COUNT\(\*\) AS total FROM scam_reports/.test(q)) return [[{ total: reports.filter((r) => r.guild_id === params[0] && r.reported_user_id !== params[1] && isOpen(r)).length }]];
    if (/^SELECT \* FROM scam_reports WHERE guild_id = \? AND \(reported_user_id IS NULL/.test(q)) return [reports.filter((r) => r.guild_id === params[0] && r.reported_user_id !== params[1] && isOpen(r)).sort((a, b) => (a.status === 'investigating') - (b.status === 'investigating') || a.id - b.id)];
    if (/^SELECT \* FROM scam_reports WHERE id = \? AND guild_id = \?/.test(q)) return copies(reports.filter((r) => r.id === params[0] && r.guild_id === params[1] && ours(r)));
    if (/^SELECT COUNT\(\*\) AS n FROM scam_reports WHERE guild_id = \? AND reported_user_id/.test(q)) return [[{ n: reports.filter((r) => r.guild_id === params[0] && r.reported_user_id === params[1] && isOpen(r)).length }]];
    if (/^SELECT COUNT\(\*\) AS n FROM scam_reports/.test(q)) return [[{ n: reports.filter((r) => r.guild_id === params[0] && r.report_type !== 'user' && (like(r.entity_name) || like(r.website)) && isOpen(r)).length }]];
    if (/^SELECT COUNT\(\*\) as count FROM scam_reports/.test(q)) return [[{ count: reports.filter((r) => r.reported_user_id === params[0] && r.guild_id === params[1] && r.status !== 'dismissed').length }]];
    if (/^UPDATE scam_reports SET status = \?, resolved_by = \?, resolved_at = \S+ WHERE id = \? AND guild_id = \?/.test(q)) {
        const r = reports.find((x) => x.id === params[2] && x.guild_id === params[3] && isOpen(x));
        if (r) Object.assign(r, { status: params[0], resolved_by: params[1] });
        return [{ affectedRows: r ? 1 : 0 }];
    }
    if (/^UPDATE scam_reports SET status = \?, resolved_by = \?, resolved_at = NULL WHERE id = \?$/.test(q)) { Object.assign(reports.find((x) => x.id === params[2]), { status: params[0], resolved_by: params[1] }); return [{ affectedRows: 1 }]; }
    if (/^INSERT INTO scam_reports/.test(q)) { reports.push({ id: 90, guild_id: params[0], reporter_id: params[1], reported_user_id: params[2], reported_username: params[3], report_type: 'user', scam_type: params[4], description: params[5], status: 'pending', created_at: new Date() }); return [{ insertId: 90 }]; }
    if (/^SELECT \* FROM scammer_watchlist WHERE guild_id = \? AND entity_type = 'user' AND user_id = \?/.test(q)) return [list.filter((e) => e.guild_id === params[0] && e.entity_type === 'user' && e.user_id === params[1])];
    if (/^SELECT \* FROM scammer_watchlist WHERE guild_id = \? AND entity_type <> 'user'/.test(q)) return [list.filter((e) => e.guild_id === params[0] && e.entity_type !== 'user' && (like(e.entity_name) || like(e.website)))];
    if (/^SELECT \* FROM scammer_watchlist WHERE id = \? AND guild_id = \?/.test(q)) return [list.filter((e) => e.id === params[0] && e.guild_id === params[1])];
    if (/^SELECT \* FROM scammer_watchlist WHERE guild_id = \? ORDER BY/.test(q)) return [list.filter((e) => e.guild_id === params[0])];
    if (/scammer_watchlist/.test(q) && broken) throw new Error('table is locked');
    const entry = { id: list.length + 1, username: null, entity_name: null, website: null, report_count: 1, created_at: new Date('2026-12-20') };
    if (/^INSERT INTO scammer_watchlist \(guild_id, entity_type, user_id/.test(q)) { list.push({ ...entry, guild_id: params[0], entity_type: 'user', user_id: params[1], username: params[2], reason: params[3], added_by: params[4], report_id: params[5] }); return [{ affectedRows: 1 }]; }
    if (/^INSERT INTO scammer_watchlist/.test(q)) { list.push({ ...entry, guild_id: params[0], entity_type: params[1], user_id: null, entity_name: params[2], website: params[3], reason: params[4], added_by: params[5] }); return [{ affectedRows: 1 }]; }
    if (/^UPDATE scammer_watchlist/.test(q)) { const e = list.find((x) => x.id === params[3]); Object.assign(e, { username: params[0], reason: params[1], report_count: e.report_count + 1 }); return [{ affectedRows: 1 }]; }
    if (/^DELETE FROM scammer_watchlist/.test(q)) { list = list.filter((e) => !(e.id === params[0] && e.guild_id === params[1])); return [{ affectedRows: 1 }]; }
    if (/FROM staff_contact_config/.test(q)) return [staffChannel ? [{ id: '200000000000000001' }] : []];
    if (/FROM trade_escrow/.test(q)) return [[{ total: 0, completed: 0, disputed: 0 }]];
    if (/FROM trade_reviews/.test(q)) return [[{ avg_rating: null, review_count: 0 }]];
    return [/^SELECT/i.test(q) ? [] : { affectedRows: 1, insertId: 1 }];
};
const handler = await import('../commands/community/engage-report-handler.js');
const { handleReputation } = await import('../commands/community/engage-trade-handler.js');
const { default: engage } = await import('../commands/community/engage.js');
const { SCAM_TYPES, decideReport } = await import('../core/scam-reports.js');
const { actorIn } = await import('../core/staff-rights.js');
const { default: router } = await import('../dashboard/routes/api/features/scam-reports.js');
const { openPage, viaApp } = await import('./fixtures/page-dom.js');

const user = (id, username) => ({ id, username, tag: username, displayName: username, bot: false, displayAvatarURL: () => 'https://cdn.example/a.png' });
const member = (id, username, position, ...may) => ({ id, displayName: username, user: user(id, username), permissions: new PermissionsBitField(may), roles: { highest: { position }, cache: new Collection() } });
const members = new Collection([member(OWNER, 'owner', 60), member(MOD, 'mod', 20, P.ModerateMembers), member(MANAGER, 'manager', 20, P.ManageGuild), member(THEM, 'them', 5), member(PEER, 'peer', 20), member(MEMBER, 'member', 1)].map((m) => [m.id, m]));
const shared = [];   // what reached the shared ban list
const guild = {
    id: G, name: 'Test', ownerId: OWNER, roles: { everyone: { id: G }, cache: new Collection() }, channels: { cache: new Collection(), fetch: async () => staffChannel },
    members: { cache: members, fetch: async (o) => {
        const ids = [].concat(o?.user ?? o);
        if (Array.isArray(o?.user)) return members.filter((m) => ids.includes(m.id));
        if (!members.has(ids[0])) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return members.get(ids[0]);
    } },
};
guild.client = { users: { cache: new Collection(), fetch: async () => { throw new Error('Unknown User'); } }, globalBanManager: { reportUser: async (...a) => { shared.push(a); return { success: true }; } } };
const report = (id, more = {}) => ({ id, guild_id: G, reporter_id: MEMBER, reported_user_id: THEM, reported_username: 'them', report_type: 'user', scam_type: 'trade_scam', entity_name: null, website: null, description: 'Took the item and left',
    evidence_urls: null, loss_amount: null, status: 'pending', resolved_by: null, created_at: new Date('2026-12-20'), ...more });

const app = express();
let summary;
app.use(express.json(), (req, res, next) => { Object.assign(req, { guildObject: guild, user: { id: req.get('x-as'), username: 'who' } }); res.on('finish', () => { summary = res.locals.changeSummary ?? summary; }); next(); });
app.use('/api/guilds/:guildId/scam-reports', router);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const origin = `http://127.0.0.1:${server.address().port}`;
after(async () => { server.closeAllConnections?.(); server.close(); Object.assign(pool, real); await pool.end().catch(() => {}); });
beforeEach(() => { reports = []; list = []; broken = false; staffChannel = null; shared.length = 0; summary = undefined; });

/** One command as somebody; everything they are told, with the fields of embeds. */
function interaction(who, options = {}) {
    const told = [];
    const text = (m) => [m.content, ...(m.embeds ?? []).map((e) => { const d = e.data ?? e; return [d.title, d.description, ...(d.fields ?? []).map((f) => `${f.name}: ${f.value}`)].join('\n'); })].filter(Boolean).join('\n');
    const say = async (m) => { told.push(typeof m === 'string' ? m : text(m)); return { createMessageComponentCollector: () => ({ on: (event, fn) => { if (event === 'collect') i.pressed = fn; }, stop: () => {} }) }; };
    const i = { told, guild, guildId: G, client: guild.client, user: members.get(who).user, member: members.get(who), reply: say, editReply: say, followUp: say, update: say, deferReply: async () => {},
        options: { getUser: () => options.user ?? null, getString: (name) => options[name] ?? null } };
    return i;
}

test('a decision takes Timeout Members, asked live, and nobody decides about themselves or somebody of their rank', async () => {
    const as = async (who, more = {}, decision = 'confirmed') => { reports = [report(1, more)]; const r = await decideReport({ guild, actor: await actorIn(guild, who), id: 1, decision }); return r.ok ? reports[0].status : r.text; };
    assert.equal(await as(MANAGER), 'You need the Timeout Members permission in this server to do that.');
    assert.equal(await as(MOD, { reported_user_id: MOD }), 'This report is about you, so somebody else has to decide it.');
    assert.match(await as(MOD, { reported_user_id: PEER }), /same rank as you or a higher one, so you cannot decide about them/);
    assert.equal(await as(MOD, { guild_id: OTHER }), 'This report is not there any more.', 'a number of another server');
    assert.equal(await as(MOD, { report_type: 'phishing_url' }), 'This report is not there any more.', 'one about a web address, which the CertiFried team decides');
    assert.deepEqual([await as(MOD), await as(OWNER, { reported_user_id: PEER }), await as(MOD, { reported_user_id: GONE }), await as(MOD, {}, 'investigating')], ['confirmed', 'confirmed', 'confirmed', 'investigating']);
    assert.match(await as(MOD, { status: 'confirmed' }), /already handled by another staff member/);
});

test('confirmed: on the watchlist with the words the staff chose, counted once per report, and open again when that fails', async () => {
    const confirm = async (id, reason) => decideReport({ guild, actor: await actorIn(guild, MOD), id, decision: 'confirmed', reason });
    reports = [report(1), report(2), report(3, { report_type: 'seedbank', reported_user_id: null, reported_username: null, entity_name: 'Fast Shop', website: 'shop.example' }), report(4)];
    await confirm(1);
    await confirm(2, ' Sold one thing twice ');
    await confirm(3, '');
    assert.deepEqual(list.map((e) => [e.user_id ?? e.entity_name, e.reason, e.report_count, e.added_by]), [[THEM, 'Sold one thing twice', 2, MOD], ['Fast Shop', null, 1, MOD]]);
    assert.match((await confirm(4, 'x'.repeat(1025))).text, /at most 1024 characters.+It is 1025 now/);
    broken = true;
    await assert.rejects(confirm(4), /table is locked/);
    assert.deepEqual([reports[3].status, reports[3].resolved_by], ['pending', null], 'somebody can try again');
});

test('a member\'s report stays in this server: it is not filed on the shared ban list', async () => {
    const i = interaction(MEMBER, { user: user(THEM, 'them'), type: 'trade_scam' });
    i.showModal = async () => {};
    const form = { ...interaction(MEMBER), fields: { getTextInputValue: (name) => (name === 'description' ? 'Took the item and left' : '') } };
    i.awaitModalSubmit = async () => form;
    await handler.handleScammerReport(i);
    assert.deepEqual([reports.length, reports[0].description], [1, 'Took the item and left']);
    assert.deepEqual(shared, [], 'the moderators of every other server would have read it');
    assert.match(form.told[0], /Report #90 Submitted[\s\S]*Type: Trade scam/);
});

test('the staff are told who said what, but not in a channel every member can read', async () => {
    const alerted = async (everybodyReads) => {
        let sent;
        staffChannel = { isTextBased: () => true, permissionsFor: () => new PermissionsBitField(everybodyReads ? [P.ViewChannel] : []), send: async (m) => { sent = m; } };
        const i = interaction(MEMBER, { user: user(THEM, 'them'), type: 'trade_scam' });
        i.showModal = async () => {};
        i.awaitModalSubmit = async () => ({ ...interaction(MEMBER), fields: { getTextInputValue: (name) => (name === 'description' ? 'Took the item and left' : '') } });
        await handler.handleScammerReport(i);
        return JSON.stringify(sent.embeds[0].data);
    };
    assert.match(await alerted(false), /member \(<@100000000000000033>\).*them.*Took the item and left/);
    const open = await alerted(true);
    assert.match(open, /New Scam Report #90.*Every member can read this channel/);
    for (const secret of [MEMBER, THEM, 'Took the item']) assert.ok(!open.includes(secret), secret);
});

test('/engage report check and a trader\'s reputation know this server only', async () => {
    const check = async (options) => { const i = interaction(MEMBER, options); await handler.handleCheck(i); return i.told[0]; };
    const reputation = async () => { const i = interaction(MEMBER, { user: user(THEM, 'them') }); await handleReputation(i); return i.told[0]; };
    const elsewhere = { id: 9, guild_id: OTHER, entity_type: 'user', user_id: THEM, username: 'them', reason: 'Another server says so', report_count: 1, created_at: new Date() };
    list = [elsewhere, { id: 10, guild_id: OTHER, entity_type: 'seedbank', entity_name: 'Fast Shop', website: 'shop.example', reason: 'Another server says so', created_at: new Date() }];
    reports = [report(1, { guild_id: OTHER })];
    assert.match(await check({ user: user(THEM, 'them') }), /^Not on the watchlist/);
    assert.match(await check({ vendor: 'fast' }), /^Not on the watchlist/);
    assert.doesNotMatch(await reputation(), /SCAMMER|Another server/);
    reports = [report(1), report(2)];
    assert.match(await check({ user: user(THEM, 'them') }), /^Not decided yet[\s\S]*2 reports about them that are not decided yet/);
    reports = [report(1, { status: 'confirmed' })];
    assert.match(await check({ user: user(THEM, 'them') }), /^Not on the watchlist/, 'taken off again: the old report does not hang on');
    list = [{ ...elsewhere, guild_id: G, reason: 'Sold one thing twice' }];
    assert.match(await check({ user: user(THEM, 'them') }), /^KNOWN SCAMMER[\s\S]*Reason: Sold one thing twice/);
    assert.match(await reputation(), /KNOWN SCAMMER[\s\S]*watchlist of this server[\s\S]*Sold one thing twice/);
});

test('/engage report review: staff only, the first report one may decide, and the buttons do what the page does', async () => {
    reports = [report(1, { reported_user_id: MOD }), report(2, { reported_user_id: PEER, reported_username: 'peer' }), report(3)];
    const no = interaction(MANAGER);
    await handler.handleReview(no);
    await handler.handleListReports(no);
    assert.deepEqual(no.told, Array(2).fill('You need the Timeout Members permission in this server to do that.'));
    const i = interaction(MOD);
    await handler.handleReview(i);
    assert.match(i.told[0], /^Report #3 - Pending Review\n\*\*2 open report/, 'not the one about them, and not one they could only look at');
    await i.pressed({ ...i, user: i.user, customId: 'report_confirm_3' });
    assert.deepEqual([reports[2].status, list[0].user_id], ['confirmed', THEM]);
    assert.match(i.told.at(-1), /Other servers do not see this\. .+\/globalban report/);
    reports.length = 2;
    const stuck = interaction(MOD);
    await handler.handleReview(stuck);
    assert.match(stuck.told[0], /somebody above you has to decide/);
});

test('the log of used commands does not say whom a member reported: that person may read it', async () => {
    const { keepsOptionsPrivate } = await import('../core/command-words.js');
    assert.deepEqual(['engage report scammer', 'engage report check', 'engage suggest view'].map((path) => keepsOptionsPrivate(path)), [true, true, false]);
});

test('the names of the kinds fit every server, in the command too', () => {
    const json = JSON.stringify(engage.data.toJSON().options.find((o) => o.name === 'report'));
    assert.doesNotMatch(json.replace(/"value":"[a-z_]+"/g, ''), /seed|clone|genetic/i);
    assert.deepEqual(engage.data.toJSON().options.find((o) => o.name === 'report').options.find((o) => o.name === 'scammer').options[1].choices.map((c) => c.value), Object.keys(SCAM_TYPES), 'what is stored stays the same');
});

test('the page: a moderator decides, reads who sent it, and takes somebody off again; anybody else sees the numbers', async () => {
    reports = [report(1, { description: '<b>Took</b> the item', evidence_urls: 'https://example.com/a\nhttps://example.com/b', loss_amount: '$50' }), report(2, { report_type: 'seedbank', reported_user_id: null, reported_username: null, entity_name: 'Fast Shop', website: 'shop.example' })];
    const locals = { guild: { id: G } };
    const other = await openPage('_scam-reports', { locals, answer: viaApp(origin, MANAGER) });
    assert.match(other.text('cfk-scamrep-rows'), /2 open reports.*Only moderators can see them.*Timeout Members/);
    assert.equal(other.asked.filter(([m]) => m !== 'GET').length, 0);

    const p = await openPage('_scam-reports', { locals, answer: viaApp(origin, MOD) });
    assert.match(p.text('cfk-scamrep-rows'), /themReport 1, Trade scam, by member, .+<b>Took<\/b> the itemEvidence: https:\/\/example\.com\/a, https:\/\/example\.com\/bLost: \$50/);
    assert.equal(p.all('#cfk-scamrep-rows b, #cfk-scamrep-rows a').length, 0, 'words stay words');
    await p.press('Confirm');
    assert.equal(list.length, 0, 'first what members will read');
    p.all('#cfk-scamrep-rows textarea')[0].value = 'Took an item without paying';
    await p.press('Put on the watchlist');
    assert.deepEqual([list[0].user_id, list[0].reason, reports[0].status], [THEM, 'Took an item without paying', 'confirmed']);
    assert.match(summary ?? '', /^Put them on the watchlist \(scam report 1\)$/);
    assert.match(p.text('cfk-watch-rows'), /them1 confirmed report, added by mod, .+Took an item without payingReport to the shared ban listTake off/);
    assert.equal(p.all('#cfk-watch-rows a')[0].getAttribute('href'), `/manage/${G}?page=global-ban&report=${THEM}`);
    await p.press('Look into it');
    assert.match(p.text('cfk-scamrep-rows'), /Fast Shopmod is looking into it/);
    await p.press('Dismiss');
    assert.match(p.text('cfk-scamrep-rows'), /No open reports/);
    await p.press('Take off');
    assert.deepEqual(p.dialog.asked, ['Dismiss report 2 about Fast Shop?', 'Take them off the watchlist?']);
    assert.deepEqual([list.length, summary], [0, 'Took them off the watchlist']);
    assert.match(p.text('cfk-watch-rows'), /Nobody is on the watchlist/);
    assert.deepEqual(p.unnamed(), []);
});
