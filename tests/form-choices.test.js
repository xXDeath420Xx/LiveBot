import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import { fillIn, oldForm, openForm, sendForm } from './fixtures/sent-form.js';

/*
 * Forms where people choose from a list, tick a box or pick a channel, and used to type a word. Each is opened with its own button,
 * answered, and handed to its own reader: everything a form offers has to be understood there. A form from before, open while the bot
 * restarted, has to come to the same. No database, no Discord, no network.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: PollsManager } = await import('../core/polls-manager.js');
const { default: staffContact } = await import('../events/staffContactInteraction.js');
const build = await import('../interactions/buttons/build_panel.js');
const { handleBugReportFormButton, handleSuggestionFormButton } = await import('../interactions/buttons/forum_submit.js');
const { handleForumBugReportSubmit, handleForumSuggestionSubmit } = await import('../interactions/modals/forum_submit_handlers.js');
const { handleStreamSignupAdd } = await import('../interactions/buttons/stream_signup_add.js');
const { handleStreamSignupSubmit } = await import('../interactions/modals/stream_signup_submit.js');
const { handleBirthdayOpen } = await import('../interactions/buttons/birthday_open.js');
const { handleBirthdayMonthSelect } = await import('../interactions/select-menus/birthday_month.js');
const { handleBirthdaySetModal } = await import('../interactions/modals/birthday_set.js');

const G = '200000000000000001', MEMBER = '300000000000000001', ROOM = '400000000000000001';
const real = { execute: pool.execute, query: pool.query, fetch: globalThis.fetch };
let rows, ran, posts;   // rows: (sql) => the answer of a SELECT, or undefined for none
const run = async (sql, params = []) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    ran.push([text, params]);
    return [rows(text) ?? (/^SELECT/i.test(text) ? [] : { affectedRows: 1, insertId: 7 })];
};
test.beforeEach(() => { ran = []; posts = []; rows = () => undefined; pool.execute = pool.query = run; globalThis.fetch = async () => { throw new Error('no network here'); }; });
test.after(async () => { Object.assign(pool, { execute: real.execute, query: real.query }); globalThis.fetch = real.fetch; await pool.end().catch(() => {}); });

const CHANNELS = [
    { id: '500000000000000001', name: 'Community', type: 4, position: 1 }, { id: '500000000000000002', name: 'yummy-eats', type: 0, position: 2 },
    { id: '500000000000000003', name: '___hidden___', type: 0, position: 3, flags: { bitfield: 1 << 17 } },
];
const room = { id: ROOM, type: 0, send: async (m) => { posts.push(m); return { id: `80000000000000000${posts.length}`, url: 'u' }; } };
const guild = { id: G, name: 'Test server', premiumTier: 0, channels: { cache: new Collection([[ROOM, room], ...CHANNELS.map((c) => [c.id, c])]), fetch: async (id) => (id === ROOM ? room : null) }, roles: { cache: new Collection() } };
const base = () => ({
    guildId: G, guild, client: {}, user: { id: MEMBER, tag: 'kestrel', toString: () => `<@${MEMBER}>`, displayAvatarURL: () => 'https://example.com/a.png' },
    member: { permissions: { has: () => true } },
});

const open = (handler, more) => openForm(handler, { ...base(), ...more }), send = (handler, form, more) => sendForm(handler, { ...base(), ...more }, form);
const field = (form, id) => form.components.find((c) => c.component.custom_id === id);
const offers = (form, id) => field(form, id).component.options.map((o) => o.value);
const fieldsOf = (message) => Object.fromEntries(message.embeds[0].toJSON().fields.map((f) => [f.name, f.value]));

test('a bet: the options of the poll are a list, and typed only when there are more than a list holds', async () => {
    let options = ['Red', 'An answer that is quite a bit longer than the forty-five characters there are'];
    rows = (sql) => (/^SELECT \* FROM polls/.test(sql) ? [{ id: 5, guild_id: G, betting_enabled: 1, min_bet: 10, max_bet: 5000, options: JSON.stringify(options), write_in_answers: '[{"answer":"Somebody else"}]' }] : undefined);
    const manager = new PollsManager({}), bets = [];
    manager.placeBet = async (...bet) => { bets.push(bet.slice(0, 4)); return { success: false, error: 'enough for this test' }; };
    const press = () => open((i) => manager.showBetModal(i), { message: { id: '1' } }), hand = (sent) => send((i) => manager.handleBetModal(i), sent);

    const form = await press();
    assert.deepEqual(field(form, 'option').component.options.map((o) => [o.label, o.value, o.description]),
        [['Red', '1', undefined], ['An answer that is quite a bit longer than', '2', options[1]], ['Somebody else', '3', undefined]]);
    assert.equal(field(form, 'amount').description, `From 10 to ${(5000).toLocaleString()}.`);
    await hand(fillIn(form, { option: '3', amount: '1,500' }));
    await hand(oldForm(form.custom_id, { option: ' 3 ', amount: '1500' }));
    assert.deepEqual(bets, [[5, MEMBER, 2, 1500], [5, MEMBER, 2, 1500]]);
    assert.match((await hand(fillIn(form, { option: '1', amount: 'all of it' })))[0].content, /Type the bet as a whole number/);

    options = Array.from({ length: 25 }, (_, i) => `Number ${i + 1}`);
    const typed = await press();
    assert.deepEqual([field(typed, 'option').component.type, field(typed, 'option').label], [4, 'Option number (1-26)']);
    await hand(fillIn(typed, { option: '26', amount: '10' }));
    assert.deepEqual(bets.at(-1), [5, MEMBER, 25, 10]);
});

const report = (button) => open((i) => staffContact.execute(i), { customId: button });
const handIn = (sent) => send((i) => staffContact.execute(i), sent);

test('a report to staff: a tick leaves the name out', async () => {
    rows = (sql) => (/FROM staff_contact_config/.test(sql) ? [{ reports_channel_id: ROOM }] : undefined);
    for (const [button, answers] of [['staff_report_user', { reported_user: 'somebody', report_reason: 'They did it', report_evidence: '' }], ['staff_report_scam', { scammer: 'somebody', scam_details: 'They did it', scam_evidence: 'https://example.com' }]]) {
        const form = await report(button), by = async (sent) => { posts.length = 0; const [done] = await handIn(sent); return [fieldsOf(posts[0])['Reported By'], /remain anonymous/.test(done.content)]; };
        assert.deepEqual(await by(fillIn(form, answers)), [`<@${MEMBER}> (kestrel)`, false]);
        assert.deepEqual(await by(fillIn(form, { ...answers, anonymous: true })), ['*Anonymous*', true]);
        for (const [typed, left] of [['yes', true], ['Y', true], ['no', false], ['', false]]) {
            assert.deepEqual(await by(oldForm(form.custom_id, { ...answers, anonymous: typed })), [left ? '*Anonymous*' : `<@${MEMBER}> (kestrel)`, left], `a form from before with "${typed}"`);
        }
    }
});

test('a message to staff: a tick asks for an answer', async () => {
    rows = (sql) => (/FROM staff_contact_config/.test(sql) ? [{ reports_channel_id: ROOM }] : undefined);
    const form = await report('staff_contact'), answers = { subject: 'Hello', message: 'A question' };
    for (const sent of [fillIn(form, answers), fillIn(form, { ...answers, contact_back: true }), oldForm(form.custom_id, { ...answers, contact_back: 'Yes' }), oldForm(form.custom_id, { ...answers, contact_back: 'no' })]) await handIn(sent);
    assert.deepEqual(posts.map((p) => fieldsOf(p)['Wants Response']), ['No', 'Yes', 'Yes', 'No']);
});

test('the build panel: everything its forms offer is understood, and what used to be typed as well', async () => {
    const [category, eats, hidden] = CHANNELS, embed = ([m]) => fieldsOf(m);

    const channel = await open(build.handleAddChannelCategory, { values: [category.id] });
    const kind = async (sent) => embed(await send(build.handleAddChannelModal, sent)).Type;
    for (const k of offers(channel, 'kind')) assert.equal(await kind(fillIn(channel, { name: 'Movie Night', kind: k })), k);
    assert.equal(await kind(fillIn(channel, { name: 'Movie Night' })), 'text', 'text is chosen at first');
    assert.deepEqual([await kind(oldForm(channel.custom_id, { name: 'x', topic: '', kind: 'Voice' })), await kind(oldForm(channel.custom_id, { name: 'x', topic: '', kind: '' }))], ['voice', 'text']);

    const role = await open(build.handleAddRole);
    const sits = async (sent) => embed(await send(build.handleAddRoleModal, sent)).Sits;
    const places = await Promise.all(offers(role, 'band').map((band) => sits(fillIn(role, { name: 'Movie Club', band }))));
    assert.deepEqual([places.length, new Set(places).size], [3, 3], 'three places, and each is a different one');
    for (const [n, band] of ['Tag', ' display', 'STAFF'].entries()) assert.equal(await sits(oldForm(role.custom_id, { name: 'x', colour: '', band })), places[n]);

    const rename = await open(build.handleRename);
    const from = async (sent) => (await send(build.handleRenameModal, sent))[0];
    assert.equal(field(rename, 'from').component.type, 8);
    for (const sent of [fillIn(rename, { from: eats.id, to: 'Food Corner' }), oldForm(rename.custom_id, { from: 'Yummy Eats', to: 'Food Corner' })]) assert.equal(fieldsOf(await from(sent)).From, '`yummy-eats`');
    assert.match((await from(fillIn(rename, { from: hidden.id, to: 'x' }))).content, /cannot see that channel/);
    assert.match((await from(oldForm(rename.custom_id, { from: 'nothing', to: 'x' }))).content, /No channel called \*\*nothing\*\*/);

    const restyle = await open(build.handleRestyle);
    const look = async (sent) => { const [m] = await send(build.handleRestyleModal, sent); return m.content ?? m.embeds[0].toJSON().description; };
    const letterings = field(restyle, 'alphabet').component.options, looks = new Set();
    for (const { value, label, description } of letterings) {
        const text = await look(fillIn(restyle, { alphabet: value }));
        assert.ok(text.includes(`get converted to **${label}**`), `${value}: ${text}`);
        assert.notEqual(description, 'Movie-Night', 'the list shows a sample of it');
        looks.add(text.split('\n').at(-1));
    }
    assert.deepEqual([letterings.length > 10, looks.size, letterings.some((o) => o.label === 'Bold italic')], [true, letterings.length, true]);
    assert.match(await look(oldForm(restyle.custom_id, { alphabet: 'bold-italic' })), /converted to \*\*Bold italic\*\*/, 'what the form itself used to suggest, and did not know');
    assert.match(await look(oldForm(restyle.custom_id, { alphabet: 'Comic Sans' })), /don't know a lettering/);
});

test('a bug report: the form opens, and each severity arrives as it was chosen', async () => {
    const form = await open(handleBugReportFormButton), answers = { bug_title: 'It broke', bug_trying: 'to play', bug_happened: 'nothing' };
    const priority = async (sent) => { ran = []; await send(handleForumBugReportSubmit, sent); return ran.find(([sql]) => sql.startsWith('INSERT INTO bug_reports'))[1].at(-1); };
    assert.deepEqual(offers(form, 'bug_severity'), ['low', 'medium', 'high', 'critical']);
    for (const s of offers(form, 'bug_severity')) assert.equal(await priority(fillIn(form, { ...answers, bug_severity: s })), s);
    for (const [typed, s] of [['Low', 'low'], ['crit', 'critical'], ['very', 'medium']]) assert.equal(await priority(oldForm(form.custom_id, { ...answers, bug_steps: '', bug_severity: typed })), s);
});

test('a suggestion and a sign-up: what was chosen is what the readers know', async () => {
    rows = (sql) => (/FROM suggestion_config/.test(sql) ? [{ enabled: 1, suggestions_channel_id: ROOM, require_approval: 0 }] : undefined);
    const suggestion = await open(handleSuggestionFormButton), idea = { suggestion_title: 'A quiz', suggestion_description: 'Every week', suggestion_benefit: 'It is fun' };
    for (const sent of [...offers(suggestion, 'suggestion_category').map((c) => fillIn(suggestion, { ...idea, suggestion_category: c })), oldForm(suggestion.custom_id, { ...idea, suggestion_category: 'QoL' })]) await send(handleForumSuggestionSubmit, sent);
    assert.deepEqual(posts.map((p) => fieldsOf(p).Category), [...offers(suggestion, 'suggestion_category'), 'QoL']);

    rows = (sql) => (/FROM stream_signup_config/.test(sql) ? [{ level_gate: 1 }] : /FROM user_levels/.test(sql) ? [{ level: 9 }] : undefined);
    const signup = await open(handleStreamSignupAdd);
    rows = () => undefined;   // the setting is gone by the time the form is sent, so its reader stops right behind the platform
    for (const sent of [...offers(signup, 'platform').map((p) => fillIn(signup, { platform: p, username: 'some_name' })), oldForm(signup.custom_id, { platform: ' Twitch ', username: 'some_name' })]) {
        assert.deepEqual((await send(handleStreamSignupSubmit, sent)).map((m) => m.content), ['Stream signup is not configured.'], 'the platform is known, and the next question is the setting');
    }
});

test('a birthday: the month from the list in the form, or from the menu of an older panel', async () => {
    const set = [], client = { birthdayManager: { setBirthday: async (...what) => { set.push(what); } } };
    const form = await open(handleBirthdayOpen), older = await open(handleBirthdayMonthSelect, { customId: 'bday:month', values: ['12'] });
    assert.equal(offers(form, 'month').length, 12);
    const [said] = (await send(handleBirthdaySetModal, fillIn(form, { month: '12', day: '31' }), { client })).slice(-1);
    assert.match(said.content, /December 31/);
    await send(handleBirthdaySetModal, fillIn(form, { month: '2', day: '29', year: '2000' }), { client });
    await send(handleBirthdaySetModal, fillIn(older, { day: '31' }), { client });
    assert.deepEqual(set, [[MEMBER, G, 12, 31, null], [MEMBER, G, 2, 29, 2000], [MEMBER, G, 12, 31, null]]);
});
