import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { BOT, GONE, HELPER, MANAGER, MOD, OWNER, PEER, THEM, close, db, world } from './fixtures/moderation-world.js';

/*
 * One action on one member (core/member-actions.js), the same for a command and for a button on the member's page of the dashboard
 * (audit of 29 December 2026, MOD-21). The page's requests are in tests/member-moderation-page.test.js.
 */
process.env.BOT_OWNER_ID = '500000000000000099';   // read when utils/constants.js loads
const actions = await import('../core/member-actions.js');
const handlers = await import('../commands/admin/admin-mod-handler.js');
const { up } = await import('../migrations/685_moderation_notes.js');
const { MANAGER_METHODS } = await import('../core/bot-bridge/server.js');
const { MessageContextAdapter } = await import('../core/message-context-adapter.js');
after(close);

const onSite = (w, id) => actions.fromDashboard(w.guild, { id, username: 'session-name' });
const them = (w) => w.members.get(THEM).user;
const HOUR = { ms: 3_600_000, minutes: 60 };
/** Every action that needs a member, as a button would start it. */
const EACH = {
    warn: (by, w) => actions.warn(by, them(w), { reason: 'r' }), note: (by, w) => actions.note(by, them(w), { reason: 'r' }),
    timeout: (by, w) => actions.timeout(by, them(w), { ms: HOUR.ms, reason: 'r' }), kick: (by, w) => actions.kick(by, them(w), { reason: 'r' }),
    ban: (by, w) => actions.ban(by, them(w), { reason: 'r' }),
};

test('from the website: done, recorded with the next number, said in the mod log with who and where, and told to the member', async () => {
    const w = world();
    const by = await onSite(w, MOD);
    assert.deepEqual(await actions.warn(by, them(w), { reason: 'Spoilers' }), { ok: true, text: 'Successfully warned them for: Spoilers', caseNumber: 41, dm: 'sent', line: {} });
    assert.deepEqual([db.cases[0].type, db.cases[0].moderator_id, db.cases[0].reason, db.cases[0].case_number], ['Warn', MOD, 'Spoilers', 41]);
    const [card] = w.posts;
    assert.equal(card.title, 'Case 41 | Warn | them');
    assert.deepEqual(card.fields.map((f) => [f.name, f.value]), [['User', `them (${THEM})`], ['Moderator', `mod (${MOD})`], ['Reason', 'Spoilers'], ['Where', 'Dashboard']]);
    assert.deepEqual(w.dms, [[THEM, 'You have been warned in Test']]);

    const out = await actions.timeout(by, them(w), { ms: HOUR.ms, reason: 'Again' });
    assert.deepEqual([out.caseNumber, out.line], [42, { durationText: '1 hour' }]);
    assert.deepEqual(w.did, [['timeout', THEM, HOUR.ms, 'mod (dashboard): Again']], 'in the audit log of Discord the bot did it, so the reason says who');
    assert.deepEqual([db.cases[1].type, db.cases[1].duration_minutes], ['Mute', 60]);
    assert.equal((await actions.endTimeout(by, them(w), { reason: null })).ok, true);
    assert.equal((await actions.endTimeout(by, them(w), { reason: null })).text, 'This user is not currently muted.');
    await actions.kick(by, them(w), { reason: 'Bye' });
    assert.deepEqual([w.did.at(-1), w.dms.at(-1)], [['kick', THEM, 'mod (dashboard): Bye'], [THEM, 'You have been kicked from Test']]);
    assert.deepEqual(w.reported.map((r) => [r[2], r[4], r[5].source]), [['mute', MOD, 'moderator'], ['kick', MOD, 'moderator']], 'the shared ban list hears that a person did it');
    assert.ok(MANAGER_METHODS.globalBanManager.includes('recordCrossGuildAction'), 'also from a dashboard process, over the bridge');
});

test('who may: the Discord permission and the rank, whichever way they got into the dashboard', async () => {
    for (const [name, act] of Object.entries(EACH)) {
        const refusal = async (id) => { const w = world(); const out = await act(await onSite(w, id), w); assert.deepEqual([w.did, w.dms, w.posts, db.cases], out.ok ? [w.did, w.dms, w.posts, db.cases] : [[], [], [], []], `${name}: nothing happened`); return out.ok ? null : out.text; };
        assert.equal(await refusal(MOD), null, name);
        assert.equal(await refusal(OWNER), null, name);
        const needs = { warn: 'Timeout Members', note: 'Timeout Members', timeout: 'Timeout Members', kick: 'Kick Members', ban: 'Ban Members' }[name];
        assert.equal(await refusal(HELPER), `You need the ${needs} permission in this server to do that.`, `${name}: a bot-manager role is not a permission`);
        assert.equal(await refusal(MANAGER), ['warn', 'note'].includes(name) ? null : `You need the ${needs} permission in this server to do that.`, `${name}: Manage Server`);
        assert.match(await refusal(GONE), /not in this server/, `${name}: somebody who left with an open session`);
        const w = world();
        const peer = { ...w, members: { get: () => w.members.get(PEER) } };
        assert.match((await act(await onSite(w, MOD), peer)).text, /^peer has the same rank as you or a higher one, so you cannot (warn|mute|kick|ban|write about) them\.$/, `${name}: the same rank`);
        assert.deepEqual(w.did, []);
    }
});

test('a moderator who is timed out can do nothing from the website either, as in Discord', async () => {
    const w = world();
    w.members.get(MOD).communicationDisabledUntilTimestamp = Date.now() + 60_000;
    for (const [name, act] of Object.entries(EACH)) assert.equal((await act(await onSite(w, MOD), w)).ok, false, name);
    assert.equal((await actions.unban(await onSite(w, MOD), GONE, { reason: null })).ok, false, 'unban');
    assert.deepEqual([w.did, w.dms, w.posts, db.cases], [[], [], [], []]);
    w.members.get(MOD).communicationDisabledUntilTimestamp = Date.now() - 1;
    assert.equal((await EACH.warn(await onSite(w, MOD), w)).ok, true, 'the timeout is over');
});

test('the same ban a second time keeps the length: the default of the server does not become a ban for good', async () => {
    const w = world({ config: { default_ban_minutes: 10_080 } });
    const user = them(w);
    assert.equal((await actions.ban(await onSite(w, MOD), user, { reason: 'r' })).ok, true);
    const again = await actions.ban(await onSite(w, MOD), user, { reason: 'r' });
    assert.match(again.text, /already temporarily banned — the ban now ends/);
    assert.deepEqual(db.timers.filter((timer) => !timer.executed).map((timer) => timer.seconds), [604_800], 'it still ends after a week');
    assert.match((await actions.ban(await onSite(w, MOD), user, { reason: 'r', duration: 'permanent' })).text, /now permanent/, 'said, it is one for good');
});

test('/ban, for everybody who may kick, leaves the bot owner alone like the other commands', async () => {
    const BOSS = process.env.BOT_OWNER_ID;
    const { execute } = await import('../commands/admin/ban.js');
    const w = world();
    const kicker = w.members.get(MOD);
    kicker.permissions = new PermissionsBitField([P.KickMembers]);
    const boss = { ...w.members.get(THEM), id: BOSS, user: { ...them(w), id: BOSS }, send: async () => {}, kick: async () => { w.did.push(['kick', BOSS]); } };
    w.members.set(BOSS, boss);
    w.guild.members.fetchMe = async () => w.guild.members.me;
    let said = '';
    await execute({
        guild: w.guild, guildId: w.guild.id, member: kicker, user: kicker.user, client: w.guild.client, channel: null, deferReply: async () => {},
        options: { getUser: () => boss.user, getString: () => 'r', getInteger: () => 0 }, reply: async (m) => { said = m.content; }, editReply: async (m) => { said = m.content ?? m; },
    });
    assert.deepEqual(w.did, [], 'not kicked either');
    assert.match(said, /bot owner/);
});

test('the website warns members only: with the ID of somebody else the bot would write to a stranger', async () => {
    const w = world();
    const out = await actions.warn(await onSite(w, MOD), w.gone, { reason: 'Hello from a server you were never in', member: null });
    assert.deepEqual([out.ok, w.dms, db.cases, w.posts], [false, [], [], []]);
});

test('it is Discord that is asked, at that moment, not what a cache remembers', async () => {
    const w = world();
    await onSite(w, MOD);
    assert.deepEqual(w.looked, [[MOD, true]]);
    w.guild.members.fetch = async () => { throw new Error('timeout'); };
    await assert.rejects(onSite(w, MOD), /timeout/, 'no answer is not a yes');
});

test('nobody acts on the bot owner, on themselves, on a protected role or above the bot', async () => {
    const w = world({ config: { protected_role_ids: '["300000000000000001"]' } });
    const by = await onSite(w, OWNER);
    assert.equal((await actions.kick(by, w.members.get(OWNER).user, { reason: 'r' })).text, 'You cannot kick yourself.');
    w.members.get(PEER).roles.cache.set('300000000000000001', { id: '300000000000000001', name: 'Founders' });
    assert.match((await actions.ban(by, w.members.get(PEER).user, { reason: 'r' })).text, /^peer has the protected role "Founders", so they cannot be banned/);
    w.members.get(THEM).kickable = false;
    assert.equal((await actions.kick(by, them(w), { reason: 'r' })).text, 'I cannot kick this user. They may have a higher role than me or I lack permissions.');
    assert.deepEqual(w.did, []);
});

test('a ban: for good, for a time, with their messages, for somebody who left; then lifted', async () => {
    const w = world({ config: { default_ban_minutes: 1440 } });
    const by = await onSite(w, MOD);
    await actions.ban(by, them(w), { reason: 'x', duration: 'permanent', deleteSeconds: 3600 });
    assert.deepEqual([w.did[0], db.timers.length], [['ban', THEM, 'mod (dashboard): x', 3600], 0]);
    assert.equal((await actions.ban(by, w.gone, { reason: 'x' })).caseNumber, 42, 'not in the server');
    assert.deepEqual([w.did[1], db.timers[0].seconds, db.cases[1].duration_minutes], [['ban', GONE, 'mod (dashboard): x [tempban #1]', 0], 86_400, 1440], 'no length given: the default of the Moderation page');
    const longer = await actions.ban(by, w.gone, { reason: 'x', duration: { ms: 2 * 86_400_000, minutes: 2880 } });
    assert.deepEqual([longer.ok, 'caseNumber' in longer, db.timers[0].seconds, w.posts.at(-1).title], [true, false, 172_800, 'Temporary ban changed'], 'banned already: when it ends is changed');
    const out = await actions.unban(by, GONE, { reason: null });
    assert.deepEqual([out.ok, out.caseNumber, out.dm, db.timers[0].executed], [true, 43, 'off', 1]);
    assert.equal((await actions.unban(by, GONE, { reason: null })).text, 'Could not find a ban for that user ID.');
});

test('a note is for staff: a case, a line in the mod log, and nobody is told or punished for it', async () => {
    const w = world({ rules: [{ id: 1, infraction_count: 1, time_period_hours: 24, action: 'kick' }] });
    const by = await onSite(w, MOD);
    const out = await actions.note(by, them(w), { reason: 'Asked for a role twice' });
    assert.deepEqual([out.ok, out.caseNumber, w.dms, w.did, w.reported], [true, 41, [], [], []]);
    assert.equal(w.posts[0].title, 'Case 41 | Note | them');
    db.noNotes = true;
    assert.match((await actions.note(by, them(w), { reason: 'x' })).text, /could not be saved/, 'before the migration');
    await actions.warn(by, them(w), { reason: 'x' });
    assert.equal(w.did[0][0], 'kick', 'a warning does count');
});

test('what a note says stays with the staff: not in a mod log that every member reads, not in the answer to a typed command', async () => {
    const said = async (openLog) => {
        const w = world({ openLog });
        const by = await onSite(w, MOD);
        await actions.warn(by, them(w), { reason: 'Spam' });
        await actions.note(by, them(w), { reason: 'Going through a hard time' });
        const row = { ...db.cases[1] };
        await actions.editCase(by, row, { reason: 'Hard time, be kind', member: w.members.get(THEM) });
        await actions.removeCase(by, { ...db.cases[1] }, { member: w.members.get(THEM) });
        return w.posts.map((p) => p.fields.filter((f) => /^Reason/.test(f.name)).map((f) => f.value));
    };
    assert.deepEqual(await said(false), [['Spam'], ['Going through a hard time'], ['Going through a hard time', 'Hard time, be kind'], ['Hard time, be kind']]);
    const open = await said(true);
    assert.deepEqual(open[0], ['Spam'], 'a warning is said as before');
    assert.ok(!/hard time/i.test(open.flat().join(' ')));
    assert.match(open[1][0], /^For staff only: read it on the member's page/);

    const w = world();
    const by = await onSite(w, MOD);
    await actions.warn(by, them(w), { reason: 'Spam' });
    await actions.note(by, them(w), { reason: 'Going through a hard time' });
    const answers = [];
    const text = (m) => (typeof m === 'string' ? m : m.content ?? m.embeds[0].data.description);
    const common = { guild: w.guild, guildId: w.guild.id, member: w.members.get(MOD), client: w.guild.client, channelId: '3' };
    await handlers.handleHistory({ ...common, user: w.members.get(MOD).user, deferReply: async () => {}, editReply: async (m) => { answers.push(text(m)); }, options: { getUser: () => them(w) } });
    const reply = async (m) => { answers.push(text(m)); return { edit: async () => {} }; };
    await handlers.handleHistory(new MessageContextAdapter({ ...common, author: w.members.get(MOD).user, id: '4', mentions: { users: new Map([[THEM, them(w)]]) }, channel: { id: '3', sendTyping: async () => {}, send: reply }, reply }, 'history', { user: `<@${THEM}>` }));
    assert.equal(answers.length, 2);
    assert.match(answers[0], /Note[\s\S]+Going through a hard time[\s\S]+Spam/, 'only the person who asked sees the answer to /history');
    assert.ok(/Spam/.test(answers[1]) && !/Note|hard time/.test(answers[1]), 'everybody in the channel sees the answer to !history');
});

test('the member hears nothing when the Moderation page says so, and the person who pressed the button knows', async () => {
    const w = world({ config: { dm_on_warn: 0 } });
    const by = await onSite(w, MOD);
    assert.equal((await actions.warn(by, them(w), { reason: 'x' })).dm, 'off');
    assert.deepEqual(w.dms, []);
    const closed = world();
    them(closed).send = async () => { throw new Error('Cannot send messages to this user'); };
    assert.equal((await actions.warn(await onSite(closed, MOD), them(closed), { reason: 'x' })).dm, 'failed');
});

// ── one case, afterwards ─────────────────────────────────────────────────────

test('a case: another reason, removed, and back, each with a line in the mod log', async () => {
    const w = world();
    const by = await onSite(w, MOD);
    await actions.warn(by, them(w), { reason: 'Spolers' });
    const row = { ...db.cases[0] };
    const member = w.members.get(THEM);
    assert.equal((await actions.editCase(by, row, { reason: 'Spoilers', member })).text, 'Case 41: the reason was changed.');
    assert.equal(db.cases[0].reason, 'Spoilers');
    assert.deepEqual(w.posts.at(-1).fields.map((f) => f.value), [`<@${THEM}> (${THEM})`, `mod (${MOD})`, 'Spolers', 'Spoilers', 'Dashboard']);
    const kept = JSON.parse(JSON.stringify({ row, reason: 'Spoilers' }));   // as the change history has it
    assert.equal((await actions.undoCaseChange(by, kept)).ok, true);
    assert.equal(db.cases[0].reason, 'Spolers');
    assert.match((await actions.undoCaseChange(by, kept)).text, /changed again since/);

    assert.equal((await actions.removeCase(by, row, { member })).text, 'Case 41 was removed from the history.');
    assert.deepEqual([db.cases.length, w.posts.at(-1).title], [0, 'Case 41 | Warn | removed']);
    assert.match((await actions.removeCase(by, row, { member })).text, /gone already/);
    assert.match((await actions.undoCaseChange(by, kept)).text, /was removed since/);
    assert.equal((await actions.undoCaseChange(by, { row: kept.row })).ok, true);
    assert.deepEqual([db.cases[0].id, db.cases[0].case_number, db.cases[0].created_at instanceof Date], [row.id, 41, true], 'the same case, not a new one');
    assert.equal((await actions.undoCaseChange(by, { row: kept.row })).text, 'Case 41 is there already.');
});

test('who may change a case: like a note; never about yourself, and not the entry that a history was cleared', async () => {
    const w = world();
    const row = (more = {}) => ({ id: 7, case_number: 7, type: 'Warn', user_id: THEM, moderator_id: BOT, reason: 'x', ...more });
    const why = async (id, r, about = THEM) => actions.whyNotCase(await onSite(w, id), r, w.members.get(about) ?? null);
    assert.equal(await why(MOD, row()), null);
    assert.equal(await why(MANAGER, row()), null, 'Manage Server');
    assert.match(await why(HELPER, row()), /You need the Timeout Members permission/);
    assert.match(await why(MOD, row({ user_id: PEER }), PEER), /same rank as you/);
    assert.equal(await why(MOD, row({ user_id: MOD }), MOD), 'You cannot change a case about yourself.');
    assert.equal(await why(OWNER, row({ user_id: OWNER }), OWNER), null);
    assert.match(await why(OWNER, row({ type: 'ClearInfractions' })), /history was cleared/);
});

// ── as a command ─────────────────────────────────────────────────────────────

test('a command answers its user in private first; the public line comes after, when the Moderation page has it on', async () => {
    const run = async (handler, options, w = world({ config: { public_action_reply: 1 } })) => {
        const said = [];
        const interaction = {
            guild: w.guild, guildId: w.guild.id, user: w.members.get(MOD).user, member: w.members.get(MOD), memberPermissions: new PermissionsBitField([P.ModerateMembers, P.KickMembers, P.BanMembers]), client: w.guild.client, channelId: '3',
            channel: { send: async (m) => { said.push(['channel', m.content]); } }, deferReply: async () => {}, editReply: async (m) => { said.push(['private', typeof m === 'string' ? m : m.embeds[0].data.description]); },
            options: { getUser: () => them(w) ?? null, getString: (n) => options[n] ?? null },
        };
        await handlers[handler](interaction);
        return { said, w };
    };
    const reason = 'Spam';
    assert.deepEqual((await run('handleWarn', { reason })).said, [['private', 'Successfully warned them for: Spam'], ['channel', '**them** was warned. Spam']]);
    assert.deepEqual((await run('handleMute', { reason, duration: '2h' })).said, [['private', 'Successfully muted them for 2 hours. Reason: Spam'], ['channel', '**them** was timed out for 2 hours. Spam']]);
    assert.deepEqual((await run('handleKick', { reason })).said, [['private', 'Successfully kicked them.'], ['channel', '**them** was kicked. Spam']]);
    const banned = await run('handleBan', { reason });
    assert.deepEqual(banned.said, [['private', 'Successfully banned them.'], ['channel', '**them** was banned. Spam']]);
    assert.deepEqual(banned.w.did, [['ban', THEM, 'Spam', 0]], 'the audit log gets the reason as it was typed');
    assert.ok(!banned.w.posts[0].fields.some((f) => f.name === 'Where'), 'a command needs no "where"');
    assert.deepEqual((await run('handleUnban', { reason, 'user-id': THEM }, banned.w)).said, [['private', 'Successfully unbanned them.'], ['channel', '**them** was unbanned. Spam']]);
    assert.deepEqual((await run('handleMute', { reason, duration: 'soon' })).said, [['private', 'Invalid duration format. Use formats like `10m`, `2h`, `1d`.']], 'a refusal is private');
    assert.deepEqual((await run('handleKick', { reason }, world())).said.length, 1, 'off unless the server turned it on');
});

test('the migration adds the kind of case once and keeps the others', async () => {
    let type = "enum('Ban','Warn')";
    const ran = [];
    const pool = { query: async (q) => { if (/information_schema/.test(q)) return [[{ t: type }]]; ran.push(q); type = /ENUM\(.+?\)/.exec(q)[0].toLowerCase().replace("'ban'", "'Ban'").replace("'warn'", "'Warn'").replace("'note'", "'Note'"); return [{}]; } };
    await up(pool);
    await up(pool);
    assert.deepEqual(ran, ["ALTER TABLE infractions MODIFY COLUMN type ENUM('Ban','Warn','Note') NOT NULL"]);
    await up({ query: async () => [[]] });   // a database without the table
});
