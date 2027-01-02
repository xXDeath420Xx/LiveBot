import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { MessageFlags, PermissionFlagsBits } from 'discord.js';

/*
 * Confessions that wait for staff: the card in the review channel has Approve, Approve with warning and Reject, for the people who
 * may decide on the dashboard and for the server's reviewer roles. Card and dashboard take the same path, so a confession is posted
 * once whoever is first. With a warning the post shows the warning and hides the text behind spoiler marks. Fakes only.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // the handler registry loads modules that need one
const { default: pool } = await import('../utils/db.js');
const { handleConfessModal } = await import('../commands/fun/fun-confess-handler.js');
const { getButtonHandler, getModalHandler } = await import('../interactions/handlerRegistry.js');
const { default: confessionRoutes } = await import('../dashboard/routes/features/confessions.js');
const { confessionPost, mayReview, readWarning, spoilerSafe, WARNING_MAX } = await import('../core/confession-review.js');
const { liveConfigAccess } = await import('../core/protection-exempt.js');

const G = '200000000000000001', POSTS = '400000000000000001', REVIEW = '400000000000000002';
const OWNER = '300000000000000009', STAFF = '300000000000000001', MEMBER = '300000000000000002', MANAGER = '300000000000000003',
    REVIEWER = '300000000000000004', GHOST = '300000000000000005', BOTTY = '300000000000000006';
const MANAGER_ROLE = '500000000000000001', REVIEW_ROLE = '500000000000000002', GONE_ROLE = '500000000000000003', BOT_ROLE = '500000000000000004',
    BLIND_ROLE = '500000000000000005';
const ZW = '\u200b';

let rows, sent, canPost, config, saved, columns;
const missing = () => Object.assign(new Error("Unknown column in 'field list'"), { code: 'ER_BAD_FIELD_ERROR' });
const real = pool.execute;
pool.execute = async (sql, p = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/FROM protection_allowlist/.test(s)) return [[{ kind: 'manager', target_id: MANAGER_ROLE, via_role_id: null }]];
    if (/FROM automod_rules/.test(s)) return [[{ id: 1, is_enabled: 1, config: JSON.stringify({ words: ['badword'] }) }]];
    if (/^INSERT INTO confession_config/.test(s)) {
        const names = s.match(/\(guild_id, ([^)]*)\)/)[1].split(', ');
        if (names.includes('reviewer_role_ids') && !columns.reviewers) throw missing();
        saved.push(Object.fromEntries(names.map((name, n) => [name, p[n + 1]])));
        Object.assign(config, saved.at(-1));
        return [{ affectedRows: 1 }];
    }
    if (/FROM confession_config/.test(s)) {
        const row = { guild_id: G, ...config };
        if (!columns.reviewers) delete row.reviewer_role_ids;
        return [[row]];
    }
    if (/COUNT\(\*\) as count FROM confessions/.test(s)) return [[{ count: rows.length }]];
    if (/^INSERT INTO confessions/.test(s)) {
        rows.push({ id: rows.length + 1, guild_id: p[0], confession_number: p[1], content: p[2], channel_id: p[3], message_id: null, approved: 0,
            submitted_at: '2026-10-12T10:00:00Z', ...(columns.warning ? { content_warning: null } : {}) });
        return [{ insertId: rows.length }];
    }
    if (/FROM confessions c WHERE/.test(s)) return [rows.filter(r => (/c\.approved = 0/.test(s) ? r.approved === 0 : r.approved !== 0)).map(r => ({ ...r }))];
    if (/FROM confessions WHERE id = \?/.test(s)) return [rows.filter(r => r.id === Number(p[0]) && r.guild_id === p[1]).map(r => ({ ...r }))];
    if (/^UPDATE confessions SET approved = \? WHERE id = \? AND guild_id = \? AND approved = 0/.test(s)) {
        const r = rows.find(x => x.id === Number(p[1]) && x.approved === 0);
        if (r) r.approved = p[0];
        return [{ affectedRows: r ? 1 : 0 }];
    }
    if (/^UPDATE confessions SET message_id/.test(s)) { rows.find(x => x.id === Number(p[1])).message_id = p[0]; return [{}]; }
    if (/^UPDATE confessions SET content_warning/.test(s)) {
        if (!columns.warning) throw missing();
        rows.find(x => x.id === Number(p[1])).content_warning = p[0];
        return [{}];
    }
    if (/^UPDATE confessions SET approved = 0/.test(s)) { rows.find(x => x.id === Number(p[0])).approved = 0; return [{}]; }
    return [[]];
};
const channel = (id, name) => ({
    id, name, isTextBased: () => true, permissionsFor: (role) => ({ has: () => role.id !== BLIND_ROLE }),
    send: async (m) => { if (id === POSTS && !canPost) throw new Error('Missing Permissions'); sent.push([name, m]); return { id: `90000000000000000${sent.length}` }; },
});
const role = (id, name, managed = false) => [id, { id, name, managed }];
const HOLDS = { [MANAGER]: [MANAGER_ROLE], [REVIEWER]: [REVIEW_ROLE], [GHOST]: [GONE_ROLE], [BOTTY]: [BOT_ROLE] };
const guild = {
    id: G, ownerId: OWNER, channels: { cache: new Map([[POSTS, channel(POSTS, 'confessions')], [REVIEW, channel(REVIEW, 'staff')]]) },
    // The deleted role is not among them.
    roles: { cache: new Map([role(G, '@everyone'), role(MANAGER_ROLE, 'Helpers'), role(REVIEW_ROLE, 'Reviewers'), role(BOT_ROLE, 'Some Bot', true), role(BLIND_ROLE, 'Night shift')]) },
    members: { fetch: async (id) => ({
        id, permissions: { has: (bit) => (id === STAFF && bit === PermissionFlagsBits.ManageGuild) || (id === OWNER && bit === PermissionFlagsBits.Administrator) },
        roles: { cache: new Map([G, ...(HOLDS[id] || [])].map((r) => [r, { id: r }])) },
    }) },
};
let server, connected;
test.before(async () => {
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map(connected ? [[G, guild]] : []) } }) };
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { if (req.headers['x-as']) req.user = { id: req.headers['x-as'] }; next(); });
    app.use(confessionRoutes);
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
});
test.beforeEach(() => {
    rows = []; sent = []; saved = []; canPost = true; connected = true; columns = { warning: true, reviewers: true };
    config = { enabled: 1, channel_id: POSTS, require_approval: 1, mod_channel_id: REVIEW, cooldown_minutes: 0, reviewer_role_ids: null };
});
test.after(async () => { server?.close(); delete global.botManager; pool.execute = real; await pool.end().catch(() => {}); });

const reviewers = (...ids) => { config.reviewer_role_ids = JSON.stringify(ids); };
async function confess(text = 'I like pineapple on pizza') {
    await handleConfessModal({ customId: 'confession_modal', guild, guildId: G, user: { id: MEMBER }, fields: { getTextInputValue: () => text }, deferReply: async () => {}, editReply: async () => {} });
    const [where, card] = sent.at(-1);
    assert.equal(where, 'staff');
    return { embeds: card.embeds.map(e => e.toJSON()), components: card.components.map(c => c.toJSON()) };
}
/** An interaction on the card: what it answered, and in `steps` the order of what it did. */
function onCard(card, customId, user, more = {}) {
    const calls = [], steps = [];
    const did = (name, fn = () => {}) => async (m) => { steps.push(name); fn(m); };
    const interaction = {
        customId, guild, guildId: G, user: { id: user }, message: card, deferred: false, ...more,
        reply: did('reply', (m) => calls.push(['reply', m])), deferUpdate: did('deferUpdate'), followUp: did('followUp', (m) => calls.push(['followUp', m])),
        showModal: did('showModal', (m) => calls.push(['form', m.toJSON()])),
        editReply: did('editReply', (m) => calls.push(['card', { title: m.embeds[0].toJSON().title, buttons: m.components.length }])),
    };
    return { interaction, calls, steps };
}
async function press(card, label, user = STAFF) {
    const button = card.components[0].components.find(b => b.label === label);
    const { interaction, calls, steps } = onCard(card, button.custom_id, user);
    await getButtonHandler(button.custom_id)(interaction);
    calls.steps = steps;
    return calls;
}
/** Press "Approve with warning" and send its form with this text. */
async function warn(card, text, user = STAFF, sender = user) {
    const opened = await press(card, 'Approve with warning', user);
    if (opened[0][0] !== 'form') return opened;
    const id = opened[0][1].custom_id;
    const { interaction, calls, steps } = onCard(card, id, sender, { fields: { getTextInputValue: () => text } });
    await getModalHandler(id)(interaction);
    calls.steps = steps;
    return calls;
}
const dashboard = (what, body, as) => new Promise((resolve, reject) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const headers = { ...(text ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) } : {}), ...(as ? { 'x-as': as } : {}) };
    http.request({ host: '127.0.0.1', port: server.address().port, method: what === '' ? 'GET' : 'POST', path: `/manage/${G}/confessions${what && `/${what}`}`, headers },
        (res) => { let t = ''; res.on('data', d => { t += d; }); res.on('end', () => resolve([res.statusCode, JSON.parse(t)])); }).on('error', reject).end(text);
});
const posts = () => sent.filter(([where]) => where === 'confessions').map(([, m]) => m);
const described = (post) => post.embeds.map(e => e.toJSON().description);
/** As Discord reads it: the first pair of marks closes the spoiler. True when that is the whole text, so nothing stands outside. */
const allHidden = (text) => { const m = /^\|\|([\s\S]+?)\|\|/.exec(text); return !!m && m[0].length === text.length; };

test('the review card has the three buttons and does not say who sent it; Approve posts it without a name', async () => {
    const card = await confess();
    assert.deepEqual(card.components[0].components.map(b => b.label), ['Approve', 'Approve with warning', 'Reject']);
    assert.deepEqual(card.components[0].components.map(b => b.custom_id), ['cfr:approve:1', 'cfr:warn:1', 'cfr:reject:1']);
    assert.doesNotMatch(JSON.stringify(card), new RegExp(MEMBER));
    assert.deepEqual([...await press(card, 'Approve')], [['card', { title: 'Confession #1: approved', buttons: 0 }]]);
    const [post] = posts();
    assert.match(post.embeds[0].toJSON().description, /^I like pineapple on pizza$/);
    assert.deepEqual(post.allowedMentions, { parse: [] });
    assert.equal(rows[0].approved, 1);
    assert.ok(rows[0].message_id);
    assert.equal(rows[0].content_warning, null);
});

test('Approve with warning: the form is the first answer to the press, and sending it posts the text hidden under the warning', async () => {
    const card = await confess();
    const opened = await press(card, 'Approve with warning');
    assert.deepEqual(opened.steps, ['showModal'], 'nothing is deferred before the form');
    const form = opened[0][1], field = form.components[0].component;
    assert.equal(form.custom_id, 'cfr:warn:1');
    assert.equal(form.components.length, 1);
    assert.deepEqual([field.type, field.style, field.required, field.max_length], [4, 1, true, WARNING_MAX], 'one short line, required');
    assert.equal(rows[0].approved, 0, 'opening the form decides nothing');

    const done = await warn(card, '  self-harm\n@everyone ');
    assert.deepEqual(done.steps, ['deferUpdate', 'editReply']);
    assert.deepEqual([...done], [['card', { title: 'Confession #1: approved with warning: self-harm @everyone', buttons: 0 }]]);
    const [post] = posts();
    const embed = post.embeds[0].toJSON();
    assert.equal(embed.title, '📝 Confession #1');
    assert.equal(embed.footer.text, 'Anonymous');
    assert.equal(embed.description, `**Content warning: self-harm @everyone**\n\n||I like pineapple on pizza${ZW}||`);
    assert.deepEqual(post.allowedMentions, { parse: [] }, 'neither the warning nor the text can ping');
    assert.deepEqual([rows[0].approved, rows[0].content_warning, !!rows[0].message_id], [1, 'self-harm @everyone', true]);
});

test('a warning that is empty, too long or a link is not taken, and the confession keeps waiting', async () => {
    const card = await confess();
    for (const [text, why] of [['   ', /what the warning is about/], ['x'.repeat(WARNING_MAX + 1), /up to 60 characters/], ['see https://example.com/x', /cannot have a link/]]) {
        const [[kind, answer]] = await warn(card, text);
        assert.equal(kind, 'reply');
        assert.match(answer.content, why);
        assert.match(answer.content, /still waiting/);
        assert.equal(answer.flags, MessageFlags.Ephemeral);
    }
    assert.equal(rows[0].approved, 0);
    assert.deepEqual(posts(), []);
    assert.deepEqual(readWarning('self-harm,\n  abuse'), { warning: 'self-harm, abuse' }, 'one line');
});

test('Reject keeps it private; whoever decides second is told and nothing is posted twice', async () => {
    const card = await confess();
    assert.deepEqual(await dashboard('1/reject'), [200, { success: true }]);
    const late = await press(card, 'Approve');
    assert.deepEqual(late[0], ['card', { title: 'Confession #1: rejected', buttons: 0 }]);
    assert.match(late[1][1].content, /already rejected/);
    assert.deepEqual([...await warn(card, 'abuse')].map(([kind]) => kind), ['card', 'followUp'], 'the form after a rejection posts nothing either');
    assert.equal(posts().length, 0);

    const second = await confess('again');
    const both = await Promise.all([press(second, 'Approve'), dashboard('2/approve')]);
    assert.equal(posts().length, 1, 'posted once');
    assert.ok(both[1][0] === 200 || both[1][0] === 409);
});

test('three decisions in the same moment, from the card twice and from the dashboard: one wins, and the others read which', async () => {
    reviewers(REVIEW_ROLE);
    for (let round = 0; round < 3; round++) {
        const card = await confess(`round ${round}`);
        const id = rows.length, before = posts().length;
        const tries = [() => warn(card, 'abuse'), () => dashboard(`${id}/approve`, { warning: 'grief' }), () => press(card, 'Reject', REVIEWER)];
        // Started in another order each round; the results are read back in the order above.
        const order = [0, 1, 2].map((n) => (n + round) % 3);
        const out = await Promise.all(order.map((n) => tries[n]()));
        const [byForm, byDashboard, byReject] = [0, 1, 2].map((n) => out[order.indexOf(n)]);
        const won = [byForm.length === 1, byDashboard[0] === 200, byReject.length === 1];
        assert.equal(won.filter(Boolean).length, 1, `exactly one decision went through: ${won}`);
        const row = rows[id - 1];
        assert.equal(posts().length - before, row.approved === 1 ? 1 : 0, 'posted once, or not at all when Reject won');
        assert.equal(row.approved, won[2] ? -1 : 1);
        assert.equal(row.content_warning, won[0] ? 'abuse' : won[1] ? 'grief' : null);
        if (!won[1]) assert.equal(byDashboard[0], 409);
        if (!won[0]) assert.match(byForm[1][1].content, /already (approved with a warning|rejected)/);
    }
    // Decided with a warning on the dashboard: the card of whoever comes later says so.
    const card = await confess('later');
    assert.equal((await dashboard(`${rows.length}/approve`, { warning: 'grief' }))[0], 200);
    const late = await press(card, 'Reject');
    assert.deepEqual(late[0], ['card', { title: `Confession #${rows.length}: approved with warning: grief`, buttons: 0 }]);
    assert.match(late[1][1].content, /already approved with a warning/);
});

test('who may press: Manage Server, a bot manager role, a reviewer role; nobody else, and a reviewer role gives nothing more', async () => {
    reviewers(REVIEW_ROLE, GONE_ROLE);
    for (const [who, label] of [[STAFF, 'Approve'], [MANAGER, 'Reject'], [REVIEWER, 'Approve'], [REVIEWER, 'Reject']]) {
        const card = await confess();
        const calls = await press(card, label, who);
        assert.deepEqual(calls.map(([kind]) => kind), ['card'], `${who} ${label}`);
    }
    const byForm = await confess();
    assert.deepEqual([...await warn(byForm, 'abuse', REVIEWER)], [['card', { title: `Confession #${rows.length}: approved with warning: abuse`, buttons: 0 }]]);

    const card = await confess();
    for (const who of [MEMBER, GHOST]) {
        for (const label of ['Approve', 'Approve with warning', 'Reject']) {
            const [[kind, answer]] = await press(card, label, who);
            assert.equal(kind, 'reply', `${who} ${label}`);
            assert.match(answer.content, /Manage Server\*\*, a bot manager role, or one of the reviewer roles set on the Confessions page/);
            assert.equal(answer.flags, MessageFlags.Ephemeral);
        }
    }
    assert.equal(rows.at(-1).approved, 0);

    // The role went between opening the form and sending it.
    const [[kind, answer]] = await warn(card, 'abuse', REVIEWER, MEMBER);
    assert.equal(kind, 'reply');
    assert.match(answer.content, /reviewer roles/);
    assert.equal(rows.at(-1).approved, 0);

    // The dashboard's own rule is untouched: the role opens nothing there.
    assert.equal((await liveConfigAccess(guild, REVIEWER)).ok, false);
    assert.equal(await mayReview(guild, REVIEWER), true);
});

test('@everyone and the role of a bot never count, also when the list has them by some other way', async () => {
    reviewers(G, BOT_ROLE);
    assert.equal(await mayReview(guild, MEMBER), false, '@everyone');
    assert.equal(await mayReview(guild, BOTTY), false, 'a managed role');
    config.reviewer_role_ids = '{not a list';
    assert.equal(await mayReview(guild, REVIEWER), false, 'a value that cannot be read is no role');
    assert.equal(await mayReview(guild, STAFF), true);
});

test('saving reviewer roles: @everyone and a bot\'s role are refused by the route, a deleted role is left out without a word', async () => {
    const save = (reviewer_role_ids, more = {}) => dashboard('config', { require_approval: true, reviewer_role_ids, ...more });
    assert.match((await save([REVIEW_ROLE, G]))[1].error, /@everyone cannot be a reviewer role/);
    assert.match((await save([BOT_ROLE]))[1].error, /@Some Bot belongs to a bot or an integration/);
    assert.equal((await save([G]))[0], 400);
    assert.equal((await save('everybody'))[0], 400);
    assert.equal((await save(['12']))[0], 400);
    assert.deepEqual(saved, [], 'nothing of a refused save is written');

    assert.deepEqual(await save([REVIEW_ROLE, GONE_ROLE, REVIEW_ROLE]), [200, { success: true }]);
    assert.deepEqual(saved.at(-1), { require_approval: 1, reviewer_role_ids: JSON.stringify([REVIEW_ROLE]) });
    assert.equal(await mayReview(guild, REVIEWER), true);
    assert.deepEqual(await save([]), [200, { success: true }]);
    assert.equal(saved.at(-1).reviewer_role_ids, null, 'none chosen: the rule of before');
    assert.equal(await mayReview(guild, REVIEWER), false);

    connected = false;
    assert.equal((await save([REVIEW_ROLE]))[0], 503, 'the roles cannot be checked without the bot');
    assert.equal((await save([]))[0], 200);
    assert.equal((await dashboard('config', { cooldown_minutes: 3 }))[0], 200, 'the other settings do not need the bot');
});

test('the page is told which saved roles are gone and which cannot see the review channel', async () => {
    reviewers(REVIEW_ROLE, GONE_ROLE, BLIND_ROLE);
    const [status, page] = await dashboard('');
    assert.equal(status, 200);
    assert.deepEqual(page.reviewerRoles, { ids: [REVIEW_ROLE, BLIND_ROLE], removed: 1, cannotSee: ['Night shift'] });
    assert.equal(page.warningMax, WARNING_MAX);
    config.require_approval = 0;
    assert.deepEqual((await dashboard(''))[1].reviewerRoles.cannotSee, [], 'no review channel in use, nothing to see');
});

test('the dashboard approves with a warning too, and the warning passes the server\'s filtered words', async () => {
    await confess('a hard thing to say');
    assert.deepEqual(await dashboard('1/approve', { warning: 'that is a badword' }), [400, { error: 'That warning has a word this server does not allow. Choose another one.' }]);
    assert.equal((await dashboard('1/approve', { warning: '' }))[0], 400);
    assert.equal((await dashboard('1/approve', { warning: 'x'.repeat(WARNING_MAX + 1) }))[0], 400);
    assert.equal((await dashboard('1/approve', { warning: 'www.example.com' }))[0], 400);
    assert.equal(rows[0].approved, 0, 'still waiting');
    assert.deepEqual(posts(), []);

    assert.deepEqual(await dashboard('1/approve', { warning: ' self-harm ' }), [200, { success: true }]);
    assert.deepEqual(described(posts()[0]), [`**Content warning: self-harm**\n\n||a hard thing to say${ZW}||`]);
    assert.equal(rows[0].content_warning, 'self-harm');
    const [, page] = await dashboard('');
    assert.equal(page.recentConfessions[0].content_warning, 'self-harm', 'for the list of recent decisions');

    // A server admin is left out of the word filter, as in the chat.
    await confess('another one');
    assert.equal((await dashboard('2/approve', { warning: 'badword' }, OWNER))[0], 200);
    // Reject has no warning.
    await confess('a third');
    assert.deepEqual(await dashboard('3/reject', { warning: 'badword' }), [200, { success: true }]);
    assert.equal(rows[2].content_warning, null);
});

test('when the bot cannot post, the confession keeps waiting and staff read why', async () => {
    canPost = false;
    const card = await confess();
    const calls = await press(card, 'Approve');
    assert.equal(calls.length, 1, 'the card keeps its buttons');
    assert.match(calls[0][1].content, /could not post in #confessions/);
    assert.equal(rows[0].approved, 0);
    const warned = await warn(card, 'abuse');
    assert.deepEqual(warned.map(([kind]) => kind), ['followUp'], 'the same with a warning');
    assert.match(warned[0][1].content, /still waiting/);
    assert.deepEqual([rows[0].approved, rows[0].content_warning], [0, null]);
    assert.equal((await dashboard('1/approve'))[0], 502);
    assert.equal((await dashboard('1/approve', { warning: 'abuse' }))[0], 502);
    assert.equal((await dashboard('99/approve'))[0], 404);
});

test('before the migration has run: no warnings are kept and there are no reviewer roles, and everything else works', async () => {
    columns = { warning: false, reviewers: false };
    reviewers(REVIEW_ROLE);   // what the table cannot hold yet
    const card = await confess();
    assert.equal(await mayReview(guild, REVIEWER), false);
    assert.equal(await mayReview(guild, STAFF), true);
    assert.deepEqual([...await warn(card, 'abuse')], [['card', { title: 'Confession #1: approved with warning: abuse', buttons: 0 }]]);
    assert.match(described(posts()[0])[0], /^\*\*Content warning: abuse\*\*\n\n\|\|/, 'the post still hides the text');
    assert.deepEqual([rows[0].approved, 'content_warning' in rows[0]], [1, false]);

    assert.deepEqual(await dashboard('config', { cooldown_minutes: 7, reviewer_role_ids: [REVIEW_ROLE] }), [200, { success: true, reviewerRolesSaved: false }]);
    assert.deepEqual(saved, [{ cooldown_minutes: 7 }], 'the rest of the page is saved');
    assert.deepEqual(await dashboard('config', { reviewer_role_ids: [REVIEW_ROLE] }), [200, { success: true, reviewerRolesSaved: false }]);
    const [status, page] = await dashboard('');
    assert.equal(status, 200);
    assert.deepEqual(page.reviewerRoles, { ids: [], removed: 0, cannotSee: [] });
    assert.equal(page.recentConfessions.length, 1);
});

test('the writer cannot get out of the spoiler: pipes, code and a backslash at the end stay inside', () => {
    const hostile = ['a||b', '||', '|||||', 'x`||`y', '```\ncode||\n```', 'ends with a pipe|', 'ends with a backslash\\', '|starts with a pipe', '||open', 'close||',
        '`||` ``||`` ```||```', '\\||\\||', `|${ZW}|`, '> quote\n# heading\n- list||tail'];
    const head = '**Content warning: test**\n\n';
    for (const text of hostile) {
        const [body] = described(confessionPost(G, 7, text, 'test'));
        assert.ok(body.startsWith(head), text);
        const inside = body.slice(head.length);
        assert.ok(allHidden(inside), `the first closing marks are the last: ${JSON.stringify(inside)}`);
        assert.ok(!inside.includes('`'), `no code in it: ${JSON.stringify(inside)}`);
        assert.ok(inside.endsWith(`${ZW}||`), 'nothing of the text touches the closing marks');
        assert.equal(inside.slice(2, -2).replaceAll(ZW, ''), text.replaceAll('`', "'").replaceAll(ZW, ''), 'nothing of the text is lost');
    }
    assert.equal(spoilerSafe('a||b'), `a|${ZW}|b`);
    // The warning is staff's text, but it cannot start formatting of its own or close the bold early.
    const [body] = described(confessionPost(G, 7, 'text', '**bold** ||x|| `code`'));
    assert.ok(body.startsWith('**Content warning: \\*\\*bold\\*\\* \\|\\|x\\|\\| \\`code\\`**\n\n||text'), body);
});

test('at the length limits every part keeps its own marks, and nothing is posted past what Discord takes', () => {
    const sizes = (post) => post.embeds.map(e => e.toJSON()).reduce((sum, e) => sum + (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.footer?.text.length ?? 0), 0);
    const warning = 'w'.repeat(WARNING_MAX), head = `**Content warning: ${warning}**\n\n`;
    const parts = (post, start = head) => described(post).map((d, n) => (n ? d : d.slice(start.length)));

    // The longest confession (4,000 characters) with the longest warning still fits one description.
    const long = `${'a'.repeat(3991)} the end.`;
    let post = confessionPost(G, 12, long, warning);
    assert.equal(post.embeds.length, 1);
    assert.ok(described(post)[0].length <= 4096);
    assert.equal(parts(post)[0].slice(2, -2).replaceAll(ZW, ''), long);

    // A warning of characters that have to be escaped takes twice the room. The text then runs on in a second embed, and nothing is cut.
    const stars = `**Content warning: ${'\\*'.repeat(WARNING_MAX)}**\n\n`;
    post = confessionPost(G, 12, long, '*'.repeat(WARNING_MAX));
    assert.equal(post.embeds.length, 2);
    for (const d of described(post)) assert.ok(d.length <= 4096);
    for (const p of parts(post, stars)) assert.ok(allHidden(p), 'each part is hidden by itself');
    assert.equal(parts(post, stars).map(p => p.slice(2, -2).replaceAll(ZW, '')).join(''), long, 'the whole text is there');
    assert.equal(post.embeds[0].toJSON().footer, undefined);
    assert.equal(post.embeds[1].toJSON().footer.text, 'Anonymous');
    assert.equal(post.embeds[1].toJSON().title, undefined);

    // One that fits stays one embed.
    assert.equal(confessionPost(G, 12, 'a'.repeat(3900), 'abuse').embeds.length, 1);

    // Nothing but pipes doubles in length: what is past the limit of one message is left out, and it says so.
    post = confessionPost(G, 12, '|'.repeat(4000), warning);
    assert.ok(sizes(post) <= 6000, `${sizes(post)} characters`);
    for (const d of described(post)) assert.ok(d.length <= 4096);
    for (const p of parts(post)) assert.ok(allHidden(p));
    assert.ok(parts(post).at(-1).endsWith(`…${ZW}||`));

    // Emoji take two places each: no part ends or starts in the middle of one.
    post = confessionPost(G, 12, '😀'.repeat(2500), warning);
    assert.ok(sizes(post) <= 6000);
    for (const p of parts(post)) { assert.ok(allHidden(p)); assert.ok(p.isWellFormed(), 'no half emoji'); }

    // Without a warning the post is what it always was.
    post = confessionPost(G, 12, 'plain ||text||');
    assert.deepEqual(described(post), ['plain ||text||']);
});
