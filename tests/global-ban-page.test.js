import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import express from 'express';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import { dialogStandIn } from './fixtures/dialog.js';

/*
 * The Global ban page's API (dashboard/routes/features/global-ban.js) over real HTTP with a stand-in database: what a server sees of
 * the shared list never says who reported somebody, and moderators can see the open reports and vote on them.
 */
process.env.SUPER_ADMIN_IDS = '100000000000000099';
const G = '100000000000000001';
const MOD = '100000000000000021';
const SUPER = '100000000000000099';
const HELPER = '100000000000000022';   // may open the dashboard, may not time out members
const ENTRY = {
    id: 7, user_id: '100000000000000050', username: 'target', severity: 'high', category: 'scam', reason: 'phishing', evidence: '["link"]', source: 'manual_report', ban_count: 1, verified: 1,
    active: 1, appealed: 0, appeal_approved: 0, created_at: '2026-12-01', updated_at: '2026-12-01', expires_at: null, confidence: 80, signal_guilds: 1,
    reporter_id: '100000000000000060', reporter_name: 'a-moderator', source_guild_id: '100000000000000002',
};
const REPORT = { id: 3, reporter_id: '100000000000000060', reporter_guild_id: '100000000000000002', target_user_id: ENTRY.user_id, category: 'scam', severity: 'high', status: 'approved', created_at: '2026-12-01', reason: 'x', evidence: '[]' };

/** The columns a SELECT asked for, of a row that has them all. */
const pick = (sql, row) => {
    const cols = sql.match(/^\s*SELECT ([\s\S]*?) FROM/i)[1];
    return cols.trim() === '*' ? { ...row } : Object.fromEntries(cols.split(',').map((c) => c.trim()).map((c) => [c, row[c]]));
};
const OPEN = {
    id: 5, target_user_id: '100000000000000051', category: 'mass_dm', severity: 'medium', status: 'pending', votes_approve: 1, votes_deny: 0, votes_required: 3, created_at: '2026-12-20',
    reason: 'Sent it to all of us, see https://discord.com/channels/100000000000000002/3/4.', evidence: '["ptb.discord.com/channels/100000000000000002/3/5 and https://example.com/shot.png",null]',
    reporter_id: '100000000000000060', reporter_guild_id: '100000000000000002', own: 0, my_vote: null,
};
const sent = [];
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql, params = []) => {
    sent.push([sql.replace(/\s+/g, ' ').trim(), params]);
    if (/LEFT JOIN global_ban_votes/.test(sql)) return [[OPEN], []];
    if (/COUNT\(\*\) AS open/.test(sql)) return [[{ open: 2 }], []];
    if (/FROM global_ban_reports WHERE id = \? AND status = "pending"/.test(sql)) return [[OPEN], []];
    if (/COUNT\(\*\) as total FROM global_ban_entries/i.test(sql)) return [[{ total: 1 }], []];
    if (/FROM global_ban_entries/.test(sql)) return [[pick(sql, ENTRY)], []];
    if (/FROM global_ban_reports/.test(sql)) return [[pick(sql, REPORT)], []];
    return [[], []];
};

const { default: router } = await import('../dashboard/routes/features/global-ban.js');
const votes = [];
const staff = { [MOD]: [P.ManageGuild, P.ModerateMembers], [HELPER]: [P.ManageGuild] };
const guild = {
    id: G, ownerId: '100000000000000011',
    members: { fetch: async (id) => { if (!staff[id]) throw new Error('Unknown Member'); return { id, permissions: new PermissionsBitField(staff[id]), roles: { highest: { position: 1 } } }; } },
    client: { globalBanManager: { voteOnReport: async (...a) => { votes.push(a); return a[3] === 'deny' ? { success: false, message: 'You have already voted on this report.' } : { success: true, message: 'Your vote is saved.' }; } } },
};
const app = express();
app.use(express.json(), (req, _res, next) => {
    req.guildObject = guild;
    req.user = { id: req.get('x-as'), username: 'who', guilds: [{ id: G, permissions: '32' }] };
    req.isAuthenticated = () => true;
    next();
}, router);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(async () => { server.closeAllConnections?.(); server.close(); Object.assign(pool, real); await pool.end().catch(() => {}); });
const get = async (path, as = MOD) => (await fetch(`http://127.0.0.1:${server.address().port}/${G}/global-ban/${path}`, { headers: { 'x-as': as } })).json();

test('the list and the record of one person leave out who reported them', async () => {
    const list = await get('entries');
    const record = await get(`lookup/${ENTRY.user_id}`);
    for (const e of [list.entries[0], record.record.entries[0]]) {
        assert.equal(e.id, 7);
        assert.equal(e.reason, 'phishing');
        assert.deepEqual(Object.keys(e).filter((k) => /reporter|source_guild/.test(k)), []);
    }
    const text = JSON.stringify([list, record]);
    for (const secret of [ENTRY.reporter_id, ENTRY.reporter_name, ENTRY.source_guild_id]) assert.ok(!text.includes(secret), secret);
});

const vote = async (body, as = MOD, id = 5) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/${G}/global-ban/reports/${id}/vote`, { method: 'POST', headers: { 'x-as': as, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return [r.status, await r.json()];
};

test('open reports: a moderator sees what was said, never who said it or where', async () => {
    const d = await get('reports');
    assert.equal(d.canVote, true);
    const [r] = d.reports;
    assert.deepEqual([r.id, r.user_id, r.category, r.approve, r.deny, r.needed, r.own, r.my_vote], [5, OPEN.target_user_id, 'mass_dm', 1, 0, 3, false, null]);
    assert.equal(r.reason, 'Sent it to all of us, see [a message in the server that reported them]');
    assert.deepEqual(r.evidence, ['[a message in the server that reported them] and https://example.com/shot.png']);
    for (const secret of [OPEN.reporter_id, OPEN.reporter_guild_id, 'reporter']) assert.ok(!JSON.stringify(d).includes(secret), secret);
    assert.deepEqual(sent.find(([sql]) => /LEFT JOIN global_ban_votes/.test(sql))[1], [MOD, MOD, MOD], 'own reports, own votes, and nothing about themselves');
});

test('open reports: without Timeout Members only the number, and no vote', async () => {
    const d = await get('reports', HELPER);
    assert.deepEqual([d.canVote, d.open, d.reports], [false, 2, []]);
    assert.match(d.why, /Timeout Members/);
    assert.equal((await vote({ vote: 'approve' }, HELPER))[0], 403);
    assert.equal(votes.length, 0);
});

test('a vote counts for the person and this server, and the answer is shown', async () => {
    assert.deepEqual(await vote({ vote: 'approve' }), [200, { success: true, message: 'Your vote is saved.', listed: false }]);
    assert.deepEqual(votes, [[5, MOD, G, 'approve']]);
    assert.deepEqual(await vote({ vote: 'deny' }), [400, { error: 'You have already voted on this report.' }]);
    for (const [body, id] of [[{ vote: 'maybe' }, 5], [{}, 5], [{ vote: 'approve' }, 'x'], [{ vote: 'approve' }, 0]]) assert.equal((await vote(body, MOD, id))[0], 400);
    assert.equal(votes.length, 2);
});

test('the page: a stranger\'s words stay words, Approve asks first, and a vote is sent once', async () => {
    const { parseHTML } = await import('linkedom');
    const { createViewEngine } = await import('../dashboard/services/view-engine.js');
    const { stubs } = await import('./fixtures/kit-rollout-a-stubs.js');
    const viewsDir = path.join(import.meta.dirname, '../dashboard/views');
    const html = createViewEngine({ viewsDir, cache: false }).renderFile(path.join(viewsDir, 'partials/manage/global-ban.ejs'), stubs()['global-ban']);
    const { window, document } = parseHTML(`<html><head></head><body>${html.replace(/<script>[\s\S]*?<\/script>/g, '')}</body></html>`);
    const row = (id, more = {}) => ({ id, user_id: '100000000000000051', category: 'mass_dm', severity: 'medium', created_at: '2026-12-20', reason: '<img src=x onerror=alert(1)> spam', evidence: ['https://example.com/x'], approve: 1, deny: 0, needed: 3, own: false, my_vote: null, ...more });
    let reports = { success: true, canVote: true, open: 3, reports: [row(5), row(6, { own: true }), row(7, { my_vote: 'deny' })] };
    const posted = []; const dialog = dialogStandIn({ yes: false });
    const answer = (body) => ({ ok: true, json: async () => body });
    vm.runInNewContext([...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1], {   // the page's own; those of the parts have their own tests
        window, document, console: { error() {} }, setTimeout, clearTimeout, Event: window.Event, CFDialog: dialog,
        fetch: async (url, opts = {}) => {
            if (opts.method === 'POST') { posted.push([url, JSON.parse(opts.body)]); return answer({ success: true, message: 'Your vote is saved.' }); }
            if (/\/reports$/.test(url)) return answer(reports);
            throw new Error('not part of this test');
        },
    });
    const settle = () => new Promise((r) => setTimeout(r, 20));
    const box = document.getElementById('cfk-gb-reports');
    const button = (text) => [...box.querySelectorAll('button')].filter((b) => b.textContent === text);
    await settle();
    assert.equal(box.querySelectorAll('.cf-list-item').length, 3);
    assert.equal(box.querySelectorAll('img, a').length, 0, 'no markup and no links from the report');
    assert.match(box.textContent, /<img src=x onerror=alert\(1\)> spam/);
    assert.match(box.textContent, /mass dm.*1 of 3 approvals, 0 of 3 refusals/);
    assert.deepEqual([button('Approve').length, button('Refuse').length], [1, 1], 'only where a vote is still possible');
    assert.match(box.textContent, /You reported them[\s\S]*You refused this/);

    button('Approve')[0].dispatchEvent(new window.Event('click'));
    await settle();
    assert.equal(posted.length, 0, 'not sure: nothing sent');
    assert.match(dialog.asked[0], /^Approve this report\? Once enough moderators approve/);
    dialog.yes = true;
    reports = { success: true, canVote: false, why: 'You need the Timeout Members permission in this server to do that.', open: 1, reports: [] };
    button('Approve')[0].dispatchEvent(new window.Event('click'));
    await settle();
    assert.deepEqual(posted, [[`/api/guilds/${stubs()['global-ban'].guild.id}/global-ban/reports/5/vote`, { vote: 'approve' }]]);
    assert.deepEqual(dialog.said, ['Your vote is saved.']);
    assert.match(box.textContent, /1 open report[\s\S]*Timeout Members/, 'drawn again after the vote');
});

test('the list shows evidence as links only when it is a web address, and says where a message is left out', async () => {
    const { openPage } = await import('./fixtures/page-dom.js');
    const { stubs } = await import('./fixtures/kit-rollout-a-stubs.js');
    const evidence = ['[a message in the server that reported them]', 'https://example.com/shot.png', 'https://example.com/post', 'javascript:alert(1)', 'He said so himself'];
    const p = await openPage('global-ban', { locals: stubs()['global-ban'], answer: async (_m, url) => ({ status: 200, body: /\/entries/.test(url)
        ? { success: true, entries: [{ ...ENTRY, evidence }, { ...ENTRY, id: 8, evidence: [] }], pagination: { page: 1, pages: 1, total: 2 } } : { success: false, error: 'not here' } }) });
    const cells = p.all('#globalban-entries-body td[data-label="Evidence"]');
    assert.deepEqual([...cells[0].querySelectorAll('.gb-evidence > *')].map((x) => [x.localName, x.textContent, x.getAttribute('href')]),
        [['span', 'Message, not shown', null], ['a', 'Image 2', 'https://example.com/shot.png'], ['a', 'Link 3', 'https://example.com/post'], ['span', 'javascript:alert(1)', null], ['span', 'He said so himself', null]]);
    assert.equal(cells[1].textContent, '-');
});

test('nobody votes on their own report or on one about themselves', async () => {
    const { default: GlobalBanManager } = await import('../core/global-ban-manager.js');
    const manager = new GlobalBanManager({ users: { fetch: async () => null } });
    sent.length = 0;
    for (const id of [OPEN.reporter_id, OPEN.target_user_id]) {
        const r = await manager.voteOnReport(OPEN.id, id, G, 'deny');
        assert.equal(r.success, false);
        assert.match(r.message, /^You cannot vote on/);
    }
    assert.ok(!sent.some(([sql]) => /INSERT|UPDATE/.test(sql)), 'nothing saved');
});

test('a vote is saved and counted with the servers it came from', async () => {
    const { default: GlobalBanManager } = await import('../core/global-ban-manager.js');
    const manager = new GlobalBanManager({ users: { fetch: async () => null } });
    const promoted = [];
    manager.promoteReport = async (id) => { promoted.push(id); };
    const from = (n, member_count) => ({ voter_id: `10000000000000007${n}`, voter_guild_id: `10000000000000008${n}`, vote: 'approve', owner_id: `10000000000000009${n}`, member_count });
    const plain = pool.execute;
    const cast = async (rows) => {
        pool.execute = async (sql, p) => (/FROM global_ban_votes v LEFT JOIN guilds/.test(sql) ? [rows, []] : plain(sql, p));
        try { return await manager.voteOnReport(OPEN.id, MOD, G, 'approve'); } finally { pool.execute = plain; }
    };
    const few = await cast([1, 2, 3].map((n) => from(n, 3)));
    assert.equal(few.promoted, undefined);
    assert.match(few.message, /So far: 3 approved, 0 refused\. 3 approvals from at least 2 servers .* servers with fewer than 50 members, count for less\.$/);
    assert.deepEqual(promoted, []);
    assert.doesNotMatch((await cast([from(1, 300)])).message, /count for less/);
    assert.equal((await cast([1, 2, 3].map((n) => from(n, 300)))).promoted, true);
    assert.deepEqual(promoted, [OPEN.id]);
});

test('the CertiFried team still sees the whole record', async () => {
    assert.equal((await get(`lookup/${ENTRY.user_id}`, SUPER)).record.entries[0].reporter_name, 'a-moderator');
});
