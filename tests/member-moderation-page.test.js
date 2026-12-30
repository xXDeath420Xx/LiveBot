import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import { G, GONE, HELPER, MANAGER, MOD, OWNER, THEM, close, db, world } from './fixtures/moderation-world.js';
import { changeLogMiddleware } from '../core/dashboard-changes.js';
import { extractFields } from '../core/settings-index.js';
import { openPage, viaApp } from './fixtures/page-dom.js';

/*
 * Moderation on a member's page (Roles, Members; audit of 29 December 2026, MOD-21): the requests over HTTP, Revert in Recent changes,
 * and the page itself run in a DOM against those requests. The actions behind it: tests/member-actions.test.js.
 */
let w = world();
const app = express();
app.use(express.json(), (req, _res, next) => { req.guildObject = w.guild; req.user = { id: req.get('x-as') || MOD, username: 'session-name' }; next(); });
app.use(changeLogMiddleware());
app.use('/api/guilds/:guildId/member-moderation', (await import('../dashboard/routes/api/features/member-moderation.js')).default);
app.use('/api/guilds/:guildId/changes', (await import('../dashboard/routes/api/features/changes.js')).default);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(async () => { server.closeAllConnections?.(); server.close(); await close(); });

const origin = `http://127.0.0.1:${server.address().port}`;
const base = `${origin}/api/guilds/${G}`;
const ask = async (method, url, body, as = MOD) => {
    const r = await fetch(base + url, { method, headers: { 'x-as': as, 'Content-Type': 'application/json', Referer: `https://site.example/manage/${G}?page=role-manager` }, body: body ? JSON.stringify(body) : undefined });
    return [r.status, await r.json()];
};
const at = (id = THEM) => `/member-moderation/${id}`;
const settle = () => new Promise((r) => setTimeout(r, 40));

test('what the page is told: who it is, their cases, and what this person may do', async () => {
    w = world({ config: { default_mute_minutes: 60, dm_on_kick: 0 } });
    await ask('POST', `${at()}/warn`, { reason: 'Spoilers' });
    const [status, d] = await ask('GET', at());
    assert.equal(status, 200);
    assert.deepEqual([d.user, d.banned, d.timedOutUntil, d.total], [{ id: THEM, name: 'them', username: 'them', inServer: true, bot: false }, null, null, 1]);
    assert.deepEqual(d.can, { warn: null, timeout: null, kick: null, ban: null, note: null }, 'nobody can be unbanned who is in the server');
    assert.deepEqual([d.defaults.timeout, d.told.kick, d.told.timeout], ['1 hour', false, true]);
    assert.deepEqual([d.cases[0].ref, d.cases[0].label, d.cases[0].reason, d.cases[0].moderator.displayName, d.cases[0].fixed], ['Case 41', 'Warn', 'Spoilers', 'mod', null]);

    const [, helper] = await ask('GET', at(), null, HELPER);
    assert.ok(Object.values(helper.can).every((why) => /^You need the .+ permission in this server/.test(why)), 'a bot-manager role reads, and does nothing');
    assert.match(helper.cases[0].fixed, /You need the Timeout Members permission/);
    assert.deepEqual(Object.keys((await ask('GET', at(GONE)))[1].can), ['ban', 'note'], 'not in the server');
    await ask('POST', `${at(GONE)}/ban`, { reason: 'Raid', length: 'permanent' });
    const [, banned] = await ask('GET', at(GONE));
    assert.deepEqual([Object.keys(banned.can), banned.banned.reason], [['unban', 'note'], 'mod (dashboard): Raid']);
    assert.equal((await ask('GET', at('100000000000000099')))[0], 404);
    assert.equal((await ask('GET', at('me')))[0], 400);
});

test('the same request once more, after its answer got lost, is not done a second time', async () => {
    w = world();
    for (const [action, body, note] of [['warn', { reason: 'Spoilers' }, 'Warned them a moment ago already'], ['note', { reason: 'Nice person' }, 'Added a note about them a moment ago already'], ['timeout', { reason: 'x', length: '2h' }, 'Timed out them a moment ago already']]) {
        const [, first] = await ask('POST', `${at()}/${action}`, body);
        const [status, again] = await ask('POST', `${at()}/${action}`, body);
        assert.deepEqual([status, again.caseNumber], [200, first.caseNumber], action);
        assert.ok(again.message.startsWith(note), again.message);
    }
    assert.deepEqual([db.cases.length, w.dms.length, w.did.length], [3, 2, 1], 'one case each, the member was told twice in all, and timed out once');
    await settle();
    assert.equal(db.changes.length, 3);
    // Something else is something else.
    await ask('POST', `${at()}/warn`, { reason: 'Again' });
    await ask('POST', `${at()}/timeout`, { reason: 'x', length: '3h' });
    await ask('POST', `${at()}/warn`, { reason: 'Again' }, OWNER);
    assert.equal(db.cases.length, 6);
    db.cases.forEach((c) => { c.created_at = new Date(Date.now() - 180_000); });
    await ask('POST', `${at()}/warn`, { reason: 'Again' });
    assert.equal(db.cases.length, 7, 'three minutes later it is meant');
});

test('a long history: the newest hundred first, then all of it', async () => {
    w = world({ config: { mod_log_channel_id: null } });
    db.cases = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, guild_id: G, user_id: THEM, moderator_id: MOD, type: 'Warn', reason: `r${i + 1}`, duration_minutes: null, created_at: new Date(), case_number: i + 1 }));
    const first = (await ask('GET', at()))[1];
    assert.deepEqual([first.cases.length, first.total, first.cases[0].ref], [100, 120, 'Case 120']);
    assert.equal((await ask('GET', `${at()}?all=1`))[1].cases.length, 120);
    const p = await page(MOD);
    assert.match(p.box().textContent, /The newest 100 of 120\./);
    assert.match(p.box().textContent, /no mod log channel yet/, 'it does not promise a log that is not there');
    await p.press('Show all');
    assert.equal(p.all('.mm-case-head').length, 120);
    await p.press('Remove');
    await p.submit();
    assert.equal(p.all('.mm-case-head').length, 119, 'and it stays open');
});

test('each request is checked: the reason, the length, the rights; and what was done is in Recent changes', async () => {
    w = world();
    db.aliases.gh = 'guideline hopper';
    for (const [url, body, error] of [
        ['/warn', {}, 'Write a reason first.'], ['/note', { reason: '  ' }, 'Write a note first.'], ['/warn', { reason: 'x'.repeat(901) }, 'That is 901 characters. At most 900 fit.'],
        ['/timeout', { reason: 'x' }, 'Choose how long.'], ['/timeout', { reason: 'x', length: '40d' }, 'The longest allowed duration is 28 days.'], ['/ban', { reason: 'x', length: 'a while' }, 'Use a duration like 30m, 12h, 7d or 1w 2d.'],
        ['/end-timeout', {}, 'This user is not currently muted.'],
    ]) assert.deepEqual(await ask('POST', at() + url, body), [400, { error }], url);
    assert.equal((await ask('POST', `${at()}/constructor`, { reason: 'x' }))[0], 404);
    assert.deepEqual(await ask('POST', `${at()}/kick`, { reason: 'x' }, MANAGER), [400, { error: 'You need the Kick Members permission in this server to do that.' }]);
    assert.deepEqual([w.did, db.cases, db.changes], [[], [], []], 'nothing was done or written down for any of these');

    const [, warned] = await ask('POST', `${at()}/warn`, { reason: 'gh' });
    assert.deepEqual(warned, { success: true, message: 'Warned them. This is case 41. They got a direct message about it.', caseNumber: 41 });
    assert.equal(db.cases[0].reason, 'guideline hopper', 'a short form from /modreason is written out');
    assert.equal((await ask('POST', `${at()}/note`, { reason: 'Nice person' }))[1].message, 'Added a note about them. This is case 42.');
    await ask('POST', `${at()}/timeout`, { reason: 'x', length: '2h' });
    assert.equal(w.did.at(-1)[2], 7_200_000);
    const [, banned] = await ask('POST', `${at()}/ban`, { reason: 'x', length: '7d', delete_seconds: 9_999_999 });
    assert.equal(banned.message, 'Banned them. This is case 44. They got a direct message about it.');
    assert.equal(w.did.at(-1)[3], 604_800, 'no more than Discord allows');
    await settle();
    assert.deepEqual(db.changes.map((c) => [c.summary, c.user_id, c.page]).slice(0, 2), [[`Warned them (${THEM}), case 41`, MOD, 'role-manager'], [`Added a note about them (${THEM}), case 42`, MOD, 'role-manager']]);

    w.guild.members.fetch = async () => { throw new Error('Connect Timeout'); };
    assert.equal((await ask('POST', `${at()}/warn`, { reason: 'x' }))[0], 503, 'Discord does not answer');
});

test('a case can be corrected or removed; the change history keeps it and can put it back', async () => {
    w = world();
    await ask('POST', `${at()}/warn`, { reason: 'Spolers' });
    await settle();
    const { id } = db.cases[0];
    assert.deepEqual(await ask('PUT', `${at()}/cases/${id}`, { reason: 'Spoilers' }), [200, { success: true, message: 'Case 41: the reason was changed.' }]);
    assert.equal((await ask('PUT', `${at()}/cases/${id}`, { reason: 'Spoilers' }))[1].message, 'The reason is the same as before.');
    assert.equal((await ask('DELETE', `${at()}/cases/${id}`, null, HELPER))[0], 400);
    assert.equal((await ask('DELETE', `${at(GONE)}/cases/${id}`))[0], 404, 'a case of somebody else');
    assert.equal((await ask('DELETE', `${at()}/cases/${id}`))[0], 200);
    assert.equal(db.cases.length, 0);
    const [, edited, removed] = db.changes;
    assert.deepEqual([db.changes.length, edited.summary, edited.user_id, edited.revertable], [3, 'Case 41 (Warn) of them has another reason: "Spolers" → "Spoilers"', MOD, 1]);
    assert.deepEqual([removed.summary, removed.page, removed.revertable], ['Case 41 (Warn) of them was removed. It said: "Spoilers"', 'role-manager', 1]);

    assert.deepEqual(await ask('POST', `/changes/${removed.id}/revert`, {}, HELPER), [409, { success: false, error: 'You need the Timeout Members permission in this server to do that.' }]);
    assert.deepEqual(await ask('POST', `/changes/${removed.id}/revert`, {}), [200, { success: true, message: 'Case 41 is in the history again' }]);
    assert.deepEqual([db.cases[0].id, db.cases[0].case_number, db.cases[0].reason], [id, 41, 'Spoilers']);
    assert.equal((await ask('POST', `/changes/${removed.id}/revert`, {}))[0], 409, 'once');
    assert.equal((await ask('POST', `/changes/${edited.id}/revert`, {}))[1].message, 'Case 41 has its old reason again');
    assert.equal(db.cases[0].reason, 'Spolers');
});

// ── the page ─────────────────────────────────────────────────────────────────

/** The Roles page for this person, opened at one member; its requests for moderation go to the API above, the others get a short answer. */
async function page(as, search = `?page=role-manager&member=${THEM}`) {
    const real = viaApp(origin, as);
    const p = await openPage('role-manager', { locals: { guild: { id: G } }, search, answer: async (method, url, body) => {
        const rest = url.replace(`/api/guilds/${G}`, '');
        if (rest.startsWith('/member-moderation/')) return real(method, url, body);
        const answers = {
            '/role-manager/': { roles: [], permissionCatalog: [], actor: { canManageRoles: false }, bot: { canManageRoles: true }, memberCountsComplete: true, roleLimit: 250 },
            [`/role-manager/members/${THEM}`]: { userId: THEM, member: w.members.has(THEM) ? { id: THEM, displayName: 'them', username: 'them', avatar: '' } : null, roles: [], history: [], lastLeave: null, historyStartsAt: null },
        };
        return answers[rest] && { status: 200, body: answers[rest] };
    } });
    return {
        ...p, box: () => p.$('rmMemberDetail'), press: (label) => p.press(label, '#rmMemberDetail'), isOpen: () => p.$('cfk-mm-dialog').hasAttribute('open'),
        asked: p.asked.filter(([, url]) => url.includes('/member-moderation/')).map(([method, url]) => [method, url.replace(`/api/guilds/${G}`, '')]),
        submit: async (reason) => { if (reason !== undefined) p.$('cfk-mm-reason').value = reason; await p.submit(p.$('cfk-mm-form')); },
    };
}

test('the page: warn from the member, see the case, correct it, remove it', async () => {
    w = world();
    const p = await page(MOD);
    assert.equal(p.all('.rm-pane').find((x) => x.dataset.pane === 'members').hidden, false, '?member= opens the Members tab');
    assert.deepEqual(p.all('.mm-actions button').map((b) => [b.textContent, b.getAttribute('aria-disabled')]), [['Warn', 'false'], ['Time out', 'false'], ['Kick', 'false'], ['Ban', 'false'], ['Add note', 'false']]);
    assert.match(p.box().textContent, /No cases/);

    await p.press('Warn');
    assert.deepEqual([p.isOpen(), p.$('cfk-mm-title').textContent, p.$('cfk-mm-reason-hint').textContent, p.$('cfk-mm-length-box').hidden, p.$('cfk-mm-go').textContent], [true, 'Warn them', 'They get this in a direct message.', true, 'Warn']);
    await p.submit('');
    assert.deepEqual([p.$('cfk-mm-status').textContent, db.cases.length], ['Write a reason first.', 0]);
    await p.submit('<b>Spolers</b>');
    assert.equal(p.isOpen(), false);
    assert.match(p.box().textContent, /Warned them\. This is case 41\./);
    assert.match(p.box().textContent, /Case 41Warn<b>Spolers<\/b>/, 'shown as text');

    await p.press('Edit reason');
    assert.equal(p.$('cfk-mm-reason').value, '<b>Spolers</b>');
    await p.submit('Spoilers');
    assert.equal(db.cases[0].reason, 'Spoilers');
    await p.press('Remove');
    assert.match(p.$('cfk-mm-desc').textContent, /does not end\. It is kept under Recent changes/);
    assert.equal(p.$('cfk-mm-reason-box').hidden, true);
    assert.equal(db.cases.length, 1, 'asked first');
    await p.submit();
    assert.equal(db.cases.length, 0);
    assert.match(p.box().textContent, /Case 41 was removed from the history\./);
});

test('the page: a timeout has a length, a kick asks first and loads the member again', async () => {
    w = world({ config: { default_mute_minutes: 90 } });
    const p = await page(MOD);
    await p.press('Time out');
    assert.deepEqual([...p.$('cfk-mm-length').querySelectorAll('option')].slice(0, 2).map((o) => [o.value ?? '', o.textContent]), [['', 'As set on the Moderation page (1 hour 30 minutes)'], ['5m', '5 minutes']]);
    await p.submit('Calm down');
    assert.equal(w.did[0][2], 90 * 60_000);
    assert.ok(p.all('.mm-actions button').some((b) => b.textContent === 'End timeout'));
    await p.press('Kick');
    assert.deepEqual([p.$('cfk-mm-title').textContent, p.$('cfk-mm-go').className], ['Kick them?', 'btn btn-danger']);
    await p.submit('Enough');
    assert.equal(w.did.at(-1)[0], 'kick');
    assert.match(p.box().textContent, /Not in the server/);
    assert.match(p.box().textContent, /Kicked them\. This is case 42\./);
    assert.deepEqual(p.all('.mm-actions button').map((b) => b.textContent), ['Ban', 'Add note']);
    w.guild.members.fetch = async () => { throw new Error('Connect Timeout'); };
    await p.press('Add note');
    await p.submit('Came back angry');
    assert.match(p.$('cfk-mm-status').textContent, /did not answer just now/, 'said in the dialog, which stays open with the text');
    assert.deepEqual([p.isOpen(), p.$('cfk-mm-reason').value, p.$('cfk-mm-go').disabled], [true, 'Came back angry', false]);
});

test('the dialog: every control has a label, and the settings search does not lead into it while it is closed', async () => {
    w = world();
    const p = await page(MOD);
    await p.press('Ban');
    const controls = p.all('#cfk-mm-dialog input, #cfk-mm-dialog select, #cfk-mm-dialog textarea');
    assert.deepEqual(controls.map((c) => (p.$(c.getAttribute('aria-labelledby')) ?? p.all(`label[for="${c.id}"]`)[0]).textContent), ['How long', 'How long', 'Also delete their messages', 'Reason']);
    assert.ok(!/undefined|null|NaN/.test(p.$('cfk-mm-dialog').textContent + p.box().textContent));
    assert.deepEqual(extractFields(fs.readFileSync(new URL('../dashboard/views/partials/manage/_member-moderation.ejs', import.meta.url), 'utf8')), []);
});

test('the page: what this person may not do says why, and asks nothing', async () => {
    w = world();
    const p = await page(MANAGER);
    assert.deepEqual(p.all('.mm-actions button').filter((b) => b.getAttribute('aria-disabled') === 'true').map((b) => b.textContent), ['Time out', 'Kick', 'Ban']);
    await p.press('Kick');
    assert.equal(p.isOpen(), false);
    assert.equal(p.all('.mm-why')[0].textContent, 'Kick: You need the Kick Members permission in this server to do that.');
    assert.deepEqual(p.asked, [['GET', `/member-moderation/${THEM}`]]);
    assert.deepEqual((await page(OWNER, '?page=role-manager')).asked, [], 'no member asked for, none loaded');
});
