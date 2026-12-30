/* Staff choose the role of a panel option the takeover could not read (core/takeover-profile.js, manage/takeover.ejs). */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { choosePanelRole, keepChoices, needsReview, panelsField } from '../core/takeover-profile.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001', M = '300000000000000001', ROLE = { id: '400000000000000001', name: 'Reader' };
const opt = (emoji, o = {}) => ({ emoji, emojiId: null, roleId: null, label: null, roleConfidence: 'unknown', evidence: 'not said', ...o });
const panels = (...options) => [{ name: 'Pick', messageId: M, kind: 'reactions', options }];

function store(list) {
    const row = { data: { guildId: G, panels: panelsField(list, 2) }, status: 'approved' };
    const log = [];
    const conn = {
        beginTransaction: async () => log.push('begin'), commit: async () => log.push('commit'), rollback: async () => log.push('rollback'), release: () => log.push('release'),
        execute: async (q, p) => {
            if (q.startsWith('SELECT')) { assert.match(q, /FOR UPDATE$/); return [[{ data: JSON.stringify(row.data) }]]; }
            assert.match(q, /status = 'proposed', approved_by = NULL/); row.data = JSON.parse(p[0]); row.status = 'proposed'; return [{ affectedRows: 1 }];
        },
    };
    return { row, log, db: { getConnection: async () => conn } };
}
const choose = (s, index, emoji, role) => choosePanelRole(G, { messageId: M, index, emoji, role, userId: '7' }, s.db);

test('a chosen role is saved, counted, and the profile has to be approved again', async () => {
    const s = store(panels(opt('A'), opt('B')));
    assert.equal(needsReview(s.row.data).some((r) => r.key === 'panels.unresolved'), true);
    await choose(s, 0, 'A', ROLE);
    await choose(s, 1, 'B', null);
    const [a, b] = s.row.data.panels.value[0].options;
    assert.deepEqual([a.roleId, a.label, a.roleConfidence, b.roleId, b.roleConfidence], [ROLE.id, 'Reader', 'chosen', null, 'left-out']);
    assert.deepEqual([s.row.status, s.row.data.panels.confidence, s.row.data.panels.pollsSkipped], ['proposed', 'certain', 2]);
    assert.match(s.row.data.panels.evidence, /1 chosen by staff, 1 left out by staff/);
    assert.deepEqual(needsReview(s.row.data), [], 'nothing left to look at');
    assert.deepEqual(s.log, ['begin', 'commit', 'release', 'begin', 'commit', 'release']);
});

test('an option that is another one by now is not written over', async () => {
    const s = store(panels(opt('A')));
    for (const [i, e] of [[0, 'B'], [4, 'A']]) await assert.rejects(choose(s, i, e, ROLE), (err) => err.status === 409);
    assert.equal(s.row.data.panels.value[0].options[0].roleId, null);
    assert.deepEqual(s.log.slice(0, 3), ['begin', 'rollback', 'release']);
});

test('reading the history again keeps what staff chose, unless the role is gone', () => {
    const before = panels(opt('A', { roleId: ROLE.id, label: 'Reader', roleConfidence: 'chosen' }), opt('B', { roleConfidence: 'left-out' }), opt('C', { roleId: '9', roleConfidence: 'chosen' }), opt('D', { roleId: '5', roleConfidence: 'guess' }));
    const now = keepChoices(panels(opt('B', { roleId: '6', roleConfidence: 'guess' }), opt('A'), opt('C'), opt('D')), before, (id) => id !== '9');
    assert.deepEqual(now[0].options.map((o) => [o.emoji, o.roleId, o.roleConfidence]), [['B', null, 'left-out'], ['A', ROLE.id, 'chosen'], ['C', null, 'unknown'], ['D', null, 'unknown']]);
    assert.equal(keepChoices(panels(opt('A')), undefined, () => true)[0].options[0].roleId, null, 'the first time there is nothing to keep');
});

test('two buttons without an emoji are told apart by their text', () => {
    const btn = (text, o) => opt(null, { text, ...o });
    const now = keepChoices(panels(btn('One'), btn('Two')), panels(btn('Two', { roleId: ROLE.id, roleConfidence: 'chosen' })), () => true);
    assert.deepEqual(now[0].options.map((o) => o.roleId), [null, ROLE.id]);
});

test('the route asks for the same rights as the Reaction roles page', () => {
    const src = fs.readFileSync(path.join(root, 'dashboard/routes/api/features/takeover.js'), 'utf8');
    const route = src.slice(src.indexOf("'/profile/panel-role'"), src.indexOf("'/profile/approve'"));
    assert.match(route, /await refuseReward\(guild, req\.user\.id, role_id\)/);
    assert.ok(route.indexOf('refuseReward') < route.indexOf('choosePanelRole('));
});

test('on the page: choose, save, and it says so without closing or moving anything', async () => {
    const { parseHTML } = await import('linkedom');
    const view = fs.readFileSync(path.join(root, 'dashboard/views/partials/manage/takeover.ejs'), 'utf8');
    const { window, document } = parseHTML(`<html><body>${view.slice(view.indexOf('</style>') + 8, view.lastIndexOf('<script>')).replace(/<%[\s\S]*?%>/g, 'x')}</body></html>`);
    const profile = { status: 'approved', panels: panelsField(panels(opt('A'), opt('B')), 0) };
    const sent = [];
    const answer = (url, o) => {
        const p = url.split('/takeover')[1];
        if (p === '/') return { scanning: false, scan: null, bots: [] };
        if (p === '/profile') return { profile, review: needsReview(profile), roles: [{ id: ROLE.id, name: 'Reader <b>' }, { id: '2', name: 'High', blocked: true }] };
        if (p === '/profile/panel-role') { const b = JSON.parse(o.body); sent.push(b); return { option: { ...opt('A'), roleId: b.role_id, label: 'Reader', roleConfidence: 'chosen' }, review: [], warning: '' }; }
        return null;
    };
    const fetch = async (u, o) => { const b = answer(u, o); return { ok: !!b, status: b ? 200 : 500, json: async () => b ?? { error: 'no' } }; };
    vm.runInNewContext(view.slice(view.lastIndexOf('<script>') + 8, view.lastIndexOf('</script>')), { window, document, fetch, console, navigator: {}, setInterval() {}, clearInterval() {}, setTimeout });
    const wait = () => new Promise((r) => setTimeout(r, 20));
    const click = async (n) => { n.dispatchEvent(new window.Event('click', { bubbles: true })); await wait(); };
    await wait();
    const rows = () => [...document.querySelectorAll('.to-opt')];
    assert.equal(document.getElementById('toApprove').hidden, true);
    await click(rows()[0].querySelector('[data-pickrole]'));
    const select = rows()[0].querySelector('select');
    assert.deepEqual([...select.querySelectorAll('option')].map((x) => x.textContent), ['Choose a role', 'Leave this option out', 'Reader <b>', 'High (the bot cannot give this one)']);
    select.querySelectorAll('option').forEach((x) => { if (x.value === ROLE.id) x.setAttribute('selected', ''); else x.removeAttribute('selected'); });
    if (select.value !== ROLE.id) Object.defineProperty(select, 'value', { value: ROLE.id });
    await click([...rows()[0].querySelectorAll('button')].find((b) => b.textContent === 'Save'));
    assert.deepEqual(sent, [{ message_id: M, index: 0, emoji: 'A', role_id: ROLE.id }]);
    assert.match(rows()[0].textContent, /Reader[\s\S]*chosen by staff[\s\S]*Change role[\s\S]*Saved\./);
    assert.match(rows()[1].textContent, /will be dropped/);
    assert.equal(document.getElementById('toReview').innerHTML, '');
    assert.equal(document.getElementById('toApprove').hidden, false, 'a new choice has to be approved');
});
