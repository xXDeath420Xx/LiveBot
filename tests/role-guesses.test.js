/*
 * "Who are they on Twitch?" on the Role sync page (LIVE-19, 29 December 2026): moderator and VIP roles were given on links the bot had made
 * because names are alike. Staff now see everybody that concerns and say "Confirm" or "Not the same". What nobody answered stays as it is
 * until the owner names a day (GUESSES_END).
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import axios from 'axios';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import express from 'express';
import { parseHTML } from 'linkedom';
import pool from '../utils/db.js';
import encryption from '../utils/encryption.js';
import { miniDb } from './fixtures/mini-sql.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { twitchMemberLinks } from '../core/streamer-links.js';
import { GUESSES_END, forgetGuess, guessesEnded, notTheSame, waitingGuesses } from '../core/twitch-role-sync.js';
import { agreementNeeds, loadAgreementState } from '../core/settings-agreement.js';
import { syncGuild } from '../jobs/twitch-role-sync-scheduler.js';

const A = '100000000000000001', MOD = '100000000000000031', VIP = '100000000000000032';
const [ANNA, BEN, CARA, DAN, EVE, FINN] = [41, 42, 43, 44, 45, 46].map((n) => `1000000000000000${n}`);

/** links [member, Twitch id, link_source]; sync [member, Twitch id, 'mod'|'vip'|'', minutes ago]; signIns, followed [member, Twitch id] */
function database({ links = [], sync = [], signIns = [], followed = [], config = {} } = {}) {
    const db = miniDb({
        twitch_role_sync_config: [{ guild_id: A, enabled: 1, sync_roles: 1, mod_role_id: MOD, vip_role_id: VIP, broadcaster_twitch_id: '9', broadcaster_twitch_username: 'caster', broadcaster_token: JSON.stringify(encryption.encrypt('x')), ...config }],
        twitch_role_sync_members: sync.map(([discord_user_id, id, is, minutes = 5]) => ({ guild_id: A, discord_user_id, twitch_user_id: id, twitch_username: `t${id}`, is_mod: is === 'mod' ? 1 : 0, is_vip: is === 'vip' ? 1 : 0, last_synced: new Date(Date.now() - minutes * 60_000) })),
        community_twitch_links: links.map(([discord_user_id, id, link_source]) => ({ guild_id: A, discord_user_id, twitch_user_id: id, twitch_username: `t${id}`, link_source })),
        twitch_link_refusals: [],
    }, { keys: { twitch_link_refusals: ['guild_id', 'discord_user_id', 'twitch_user_id'], twitch_role_sync_members: ['guild_id', 'discord_user_id'] } });
    db.on(/AS signed_in FROM/, (sql) => (/twitch_oauth_accounts/.test(sql) ? signIns.map(([user_id, account_id]) => ({ platform: 'twitch', account_id, login: `t${account_id}`, user_id, signed_in: new Date() })) : []))
        .on(/^SHOW COLUMNS/, () => [{ Field: 'linked_user_id' }])
        .on(/^SELECT DISTINCT COALESCE/, () => followed.map(([discord_user_id, twitch_user_id]) => ({ discord_user_id, twitch_user_id, twitch_username: `t${twitch_user_id}` })));
    pool.execute = db.execute; pool.query = db.query;
    return db.tables;
}
const everybody = {
    links: [[ANNA, '1', 'guess'], [BEN, '2', 'presence'], [CARA, '3', 'admin'], [DAN, '4', 'guess'], [EVE, '5', 'guess']],
    sync: [[ANNA, '1', 'vip'], [BEN, '2', 'mod'], [CARA, '3', 'mod'], [DAN, '4', ''], [EVE, '5', 'mod', 3 * 1440], [FINN, '6', 'mod']],
    followed: [[FINN, '6']],
};

test('the list has the members whose moderator or VIP status hangs on a link nobody confirmed', async () => {
    database(everybody);
    assert.deepEqual((await waitingGuesses(A)).map((w) => [w.userId, w.twitchId, w.login, w.kind, w.roles]), [
        [BEN, '2', 't2', 'seen', ['moderator']], [FINN, '6', 't6', 'streamer', ['moderator']], [ANNA, '1', 't1', 'guess', ['VIP']],
    ], 'not who staff linked, not who is nothing on Twitch, not who left days ago');
    database({ ...everybody, config: { mod_role_id: null } });
    assert.deepEqual((await waitingGuesses(A)).map((w) => w.userId), [ANNA], 'no moderator role chosen: nothing hangs on it');
    database({ links: [[BEN, '8', 'presence']], sync: [[BEN, '2', 'mod']] });
    assert.deepEqual(await waitingGuesses(A), [], 'seen on another account since: what that one is on Twitch, the next sync finds out');
    for (const config of [{ sync_roles: 0 }, { enabled: 0 }]) { database({ ...everybody, config }); assert.deepEqual(await waitingGuesses(A), [], 'switched off'); }
    assert.deepEqual(await waitingGuesses('100000000000000002'), [], 'a server without it');
});

test('somebody who signed in is off the list, and an account of theirs is no guess for others', async () => {
    database({ ...everybody, signIns: [[BEN, '2'], [CARA, '1']] });
    assert.deepEqual((await waitingGuesses(A)).map((w) => [w.userId, w.taken]), [[FINN, false], [ANNA, true]]);
    database({ links: [[ANNA, '1', 'guess']], followed: [[ANNA, '7']], sync: [[ANNA, '7', 'mod']] });
    assert.deepEqual((await waitingGuesses(A)).map((w) => [w.twitchId, w.kind]), [['7', 'streamer']], 'a guess from the name comes last');
});

test('"Not the same" is remembered, whatever the bot sees later; only the member or staff can say otherwise', async () => {
    const t = database(everybody), who = async (id) => (await twitchMemberLinks(A)).filter((l) => l.discord_user_id === id).map((l) => [l.twitch_user_id, l.kind]);
    await notTheSame(A, { userId: ANNA, twitchId: '1' });
    await notTheSame(A, { userId: FINN, twitchId: '6' });
    await notTheSame(A, { userId: FINN, twitchId: '6' });
    assert.equal(t.twitch_link_refusals.length, 2);
    assert.deepEqual([await who(ANNA), await who(FINN), (await waitingGuesses(A)).map((w) => w.userId)], [[], [], [BEN]]);
    t.community_twitch_links.push({ guild_id: A, discord_user_id: ANNA, twitch_user_id: '1', twitch_username: 't1', link_source: 'presence' });
    assert.deepEqual(await who(ANNA), [], 'Discord shows them streaming there: staff have said no');
    t.community_twitch_links.at(-1).twitch_user_id = '8';
    assert.deepEqual(await who(ANNA), [['8', 'seen']], 'another account is another question');
    Object.assign(t.community_twitch_links.at(-1), { twitch_user_id: '1', link_source: 'admin' });
    assert.deepEqual(await who(ANNA), [['1', 'staff']]);
    await notTheSame(A, { userId: ANNA, twitchId: '1' });
    assert.deepEqual(await who(ANNA), [['1', 'staff']], 'a link for certain is not removed by an answer that came too late');
});

test('before migration 714 the links are what they were', async () => {
    database(everybody);
    const real = pool.execute;
    pool.execute = async (sql, params) => { if (/twitch_link_refusals/.test(sql)) throw Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' }); return real(sql, params); };
    assert.equal((await waitingGuesses(A)).length, 3);
    pool.execute = async (sql, params) => { if (/twitch_link_refusals/.test(sql)) throw new Error('connection lost'); return real(sql, params); };
    await assert.rejects(waitingGuesses(A), /connection lost/, 'an answer that cannot be read is not "nobody said no"');
});

// ── the day the owner may name ──────────────────────────────────────────────────────────────────

/** One sync over a server in which each member has these roles; Twitch says who is a moderator (ids) and VIP. */
async function sync(has, { mods = [], vips = [], ...options } = {}) {
    const did = [];
    const member = (id) => { const cache = new Set(has[id]); return { roles: { cache, add: async (r) => { did.push(['+', id, r]); cache.add(r); }, remove: async (r, why) => { did.push(['-', id, r, why]); cache.delete(r); } } }; };
    const guild = { id: A, name: 'Alpha', members: { cache: new Map(Object.keys(has).map((id) => [id, member(id)])) } };
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[A, guild]]) } }) };
    axios.get = async (url) => ({ data: { data: (url.includes('moderators') ? mods : vips).map((user_id) => ({ user_id })) } });
    try {
        const [[config]] = await pool.execute('SELECT * FROM twitch_role_sync_config WHERE guild_id = ?', [A]);
        for (let i = 0; i < (options.times || 1); i++) await syncGuild(config, options);
    } finally { delete global.botManager; }
    return did;
}

test('nobody has named a day: a role on a guess is left alone', async () => {
    assert.equal(GUESSES_END, null);
    assert.deepEqual([guessesEnded(null), guessesEnded('2027-02-01', Date.parse('2027-01-31T23:59:59Z')), guessesEnded('2027-02-01', Date.parse('2027-02-01'))], [false, false, true]);
    database(everybody);
    const roles = { [ANNA]: [VIP], [BEN]: [MOD], [CARA]: [MOD], [DAN]: [], [FINN]: [MOD] };
    assert.deepEqual(await sync(roles, { mods: ['2', '3', '6'], vips: ['1'] }), []);
    assert.deepEqual(await sync(roles, { mods: ['2', '3', '6'], vips: ['1'], guessesEnd: '2999-01-01' }), []);
});

test('from that day on: the role that rests on a name goes, once; what Discord or staff said, and what staff gave, stays', async () => {
    const t = database(everybody), roles = { [ANNA]: [VIP], [BEN]: [MOD], [CARA]: [MOD], [DAN]: [MOD], [FINN]: [MOD] };
    const did = await sync(roles, { mods: ['2', '3', '6'], vips: ['1'], guessesEnd: '2026-01-01', times: 2 });
    assert.deepEqual(did, [['-', ANNA, VIP, 'Nobody confirmed that they are t1 on Twitch']], 'Dan is nothing on Twitch: his role came from staff');
    assert.deepEqual(t.community_twitch_links.map((l) => l.discord_user_id), [BEN, CARA, EVE], 'the guesses are forgotten; Eve is not here');
    // Dan becomes a moderator on Twitch later, and staff have given him the role by hand: the sync does not know him any more.
    assert.deepEqual(await sync(roles, { mods: ['2', '3', '4', '6'], vips: ['1'], guessesEnd: '2026-01-01', times: 2 }), []);
    assert.deepEqual((await waitingGuesses(A)).map((w) => w.userId), [BEN, FINN]);
    await forgetGuess(A, CARA);
    assert.ok(t.community_twitch_links.some((l) => l.discord_user_id === CARA), 'staff confirmed it while the sync was running');
});

test('the overview counts them, for the dashboard only', async () => {
    const need = (roleGuesses) => agreementNeeds({ roleGuesses }).filter((n) => n.page === 'role-sync');
    assert.deepEqual([need(0), need(undefined)], [[], []]);
    assert.match(need(1)[0].text, /that 1 member is a moderator or VIP/);
    assert.match(need(7)[0].text, /that 7 members are a moderator or VIP/);
    assert.match(need(7)[0].key, /^setup:/, 'setup lines are never posted in the server');
    database(everybody);
    const rows = async (sql, params) => { try { return (await pool.execute(sql, params))[0]; } catch { return []; } };
    assert.equal((await loadAgreementState(A, rows)).roleGuesses, 3);
});

// ── the address and the page ────────────────────────────────────────────────────────────────────

test('the address: who is here, which role they have, what stays after "Not the same", and who may say it', async () => {
    const t = database(everybody), OWNER = '100000000000000061', HELPER = '100000000000000062';
    const members = new Map([[BEN, [MOD]], [ANNA, []]].map(([id, r]) => [id, { roles: { cache: new Set(r) } }]));
    members.set(HELPER, { id: HELPER, permissions: new PermissionsBitField([P.ManageGuild]), roles: { cache: new Set(), highest: { position: 9 } } });
    const roles = new Map(), role = (id, ...bits) => roles.set(id, { id, name: 'Moderator', position: 3, permissions: new PermissionsBitField(bits) });
    role(MOD); role(VIP);
    let answers = true, by = HELPER;
    const guild = { id: A, ownerId: OWNER, roles: { cache: roles }, members: { fetch: async (q) => { if (!answers) throw new Error('timeout'); if (typeof q === 'string') { if (members.has(q)) return members.get(q); throw new Error('Unknown Member'); } return new Map([...members].filter(([id]) => q.user.includes(id))); } } };
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[A, guild]]) } }) };
    const app = express();
    const { default: router } = await import('../dashboard/routes/api/features/role-guesses.js');
    app.use(express.json(), (req, res, next) => { req.user = { id: by }; next(); });
    app.use('/api/guilds/:guildId/role-guesses', router);
    const web = http.createServer(app);
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    const go = async (body) => {
        const res = await fetch(`http://127.0.0.1:${web.address().port}/api/guilds/${A}/role-guesses${body ? '/not-same' : ''}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
        return [res.status, await res.json()];
    };
    try {
        const [, first] = await go();
        assert.deepEqual([first.end, first.waiting.map((w) => [w.userId, w.roles, w.has])], [null, [[BEN, ['moderator'], ['moderator']], [ANNA, ['VIP'], []]]], 'Finn has left');
        answers = false;
        assert.deepEqual((await go())[1].waiting.map((w) => [w.userId, w.has]), [[BEN, null], [FINN, null], [ANNA, null]], 'Discord does not answer: the list is there all the same');
        answers = true;
        for (const bad of [{}, { userId: BEN }, { userId: 'ben', twitchId: '2' }, { userId: BEN, twitchId: 'x' }]) assert.equal((await go(bad))[0], 400);
        assert.deepEqual(await go({ userId: BEN, twitchId: '2' }), [200, { success: true, stillHas: ['moderator'] }], 'roles without staff permissions: whoever opens the page');
        role(MOD, P.BanMembers);
        const no = await go({ userId: FINN, twitchId: '6' });
        assert.equal(no[0], 403);
        assert.match(no[1].error, /You need the Manage Roles permission/, 'a role with staff permissions: as when giving it by hand');
        assert.equal(t.twitch_link_refusals.length, 1);
        by = OWNER;
        assert.deepEqual(await go({ userId: FINN, twitchId: '6' }), [200, { success: true, stillHas: [] }]);
        assert.equal(t.twitch_link_refusals.length, 2);
        assert.deepEqual((await go())[1].waiting.map((w) => w.userId), [ANNA]);
        const real = pool.execute;
        pool.execute = async (sql, params) => { if (/INTO twitch_link_refusals/.test(sql)) throw Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' }); return real(sql, params); };
        assert.equal((await go({ userId: ANNA, twitchId: '1' }))[0], 503);
        assert.ok(t.community_twitch_links.some((l) => l.discord_user_id === ANNA), 'nothing is half done');
    } finally { web.close(); delete global.botManager; }
});

async function page(waiting, { end = null, answers = {} } = {}) {
    const views = path.join(import.meta.dirname, '../dashboard/views');
    const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/role-guesses.ejs'), { guild: { id: A } });
    const { window, document } = parseHTML(`<html><body>${html}</body></html>`), calls = [], later = [];
    const context = vm.createContext({ window, document, setTimeout: (f) => later.push(f), clearTimeout: (n) => { if (n) later[n - 1] = null; }, fetch: async (url, o) => {
        if (o) calls.push([url.replace(A, 'A'), JSON.parse(o.body)]);
        const [status, body] = !o ? [200, { waiting, end }] : Object.entries(answers).find(([k]) => url.includes(k))?.[1] || [200, { success: true, stillHas: [] }];
        return { ok: status < 400, status, json: async () => structuredClone(body) };
    } });
    for (const s of document.querySelectorAll('script')) vm.runInContext(s.textContent, context);
    const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
    await window.loadRoleGuesses();
    const $ = (id) => document.getElementById(`cfk-role-guesses${id ? `-${id}` : ''}`), rows = [...$('list').querySelectorAll('.cf-list-item')];
    return { $, rows, calls, later, load: () => window.loadRoleGuesses(), text: (i) => rows[i].textContent.replace(/\s+/g, ' '), said: (i) => rows[i].querySelector('.cf-status-line').textContent,
        press: async (i, name) => { [...rows[i].querySelectorAll('button')].find((b) => b.textContent === name).dispatchEvent(new window.Event('click', { bubbles: true })); await settle(); } };
}
const ben = { userId: BEN, twitchId: '2', login: 'benplays', kind: 'seen', roles: ['moderator'], has: ['moderator'], taken: false };
const anna = { userId: ANNA, twitchId: '1', login: 'anna_tv', kind: 'guess', roles: ['VIP'], has: [], taken: true };

test('the page: why the bot thinks so, what they have, and one press for each answer', async () => {
    const p = await page([ben, anna], { answers: { 'not-same': [200, { success: true, stillHas: ['moderator'] }] } });
    assert.deepEqual([p.$('').hidden, p.$('count').textContent], [false, '2 to confirm']);
    assert.match(p.text(0), /We think this is benplays on Twitch, because Discord showed them streaming there\.Moderator on Twitch\. They have the role here\./);
    assert.match(p.text(1), /We think this is anna_tv on Twitch, because the names are alike\. But another member is linked to that account for certain\.VIP on Twitch\. They get the VIP role here once you confirm\./);
    assert.deepEqual(p.rows.flatMap((r) => [...r.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))),
        ['Confirm that this is benplays on Twitch', 'This is not benplays on Twitch', 'Confirm that this is anna_tv on Twitch', 'This is not anna_tv on Twitch']);

    await p.press(1, 'Confirm');
    assert.deepEqual([p.said(1), p.$('count').textContent, p.rows[1].querySelectorAll('button').length], ['Confirmed. They get the VIP role within 15 minutes.', '1 to confirm', 0]);
    await p.press(0, 'Not the same');
    assert.match(p.said(0), /^Noted: not the same person\. .* They still have the moderator role here\. Take it from them in Discord/);
    assert.equal(p.$('count').textContent, 'All done');
    assert.deepEqual(p.calls, [
        ['/manage/A/twitch-role-sync/link', { twitch_user_id: '1', twitch_username: 'anna_tv', discord_user_id: ANNA }],
        ['/api/guilds/A/role-guesses/not-same', { userId: BEN, twitchId: '2' }],
    ]);
    assert.equal(p.later.filter(Boolean).length, 1, 'the list below is read again once, not after every press');
    assert.doesNotMatch(p.$('').textContent, /undefined|null|NaN/);
});

test('the page: an error is said in words and can be tried again; without anybody there is no section; a day is named', async () => {
    const p = await page([ben], { answers: { link: [400, { error: 'discord_user_not_in_guild' }], 'not-same': [500, { error: 'some_code' }] } });
    await p.press(0, 'Confirm');
    assert.equal(p.said(0), 'They are not in this server any more.');
    await p.press(0, 'Not the same');
    assert.deepEqual([p.said(0), p.$('count').textContent], ['That did not work. Try again in a minute.', '1 to confirm']);
    assert.ok([...p.rows[0].querySelectorAll('button')].every((b) => !b.disabled));

    assert.equal((await page([])).$('').hidden, true);
    assert.match(p.$('desc').textContent, / A role they already have stays\.$/);
    const day = await page([anna], { end: '2027-02-01' });
    await day.load();
    assert.match(day.$('desc').textContent, / A role they already have stays until 1 February 2027\. Then the bot takes it from everybody it knows only by their name\.$/, 'also when it is read again');
    assert.equal(day.rows[0].querySelector('[data-user-id]').getAttribute('data-user-id'), ANNA, 'js/cf-user.js makes the name of it');
});
