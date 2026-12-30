import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Collection, ModalSubmitFields } from 'discord.js';
import { fillIn } from './fixtures/sent-form.js';

/*
 * The question types "Pick One" and "Picture or File": in a ticket's pop-up, in a form that asks one question at a time, and on the
 * way to the ticket, the channel or the DM the answers go to. Files are posted there and nowhere else. No database, Discord or network:
 * the downloads are answered below.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { TYPES, TYPE_KEYS, buildFormModal, choicesProblem, collectFormAnswers, collectFormFiles, uploadsOf } = await import('../core/form-questions.js');
const { postLimit, postUploads, takesFiles, tooLarge } = await import('../core/form-files.js');
const { finalAnswers, finalUploads, renderStep } = await import('../core/form-flow.js');
const { handleTicketFormSubmit } = await import('../interactions/modals/ticket_form_submit.js');
const { handleFormTextAnswer } = await import('../interactions/modals/form_text_answer.js');
const { handleFormPick, handleFormText, submitForm } = await import('../interactions/buttons/form_flow.js');
const { default: support } = await import('../commands/admin/support.js');
const { up } = await import('../migrations/664_form_question_types.js');
const real = { execute: pool.execute, query: pool.query, fetch: globalThis.fetch };
test.afterEach(() => { Object.assign(pool, { execute: real.execute, query: real.query }); globalThis.fetch = real.fetch; });
test.after(() => pool.end().catch(() => {}));

const G = '200000000000000001', CH = '400000000000000001', ANSWERS = '400000000000000002', LOG = '400000000000000003', MEMBER = '300000000000000001', OWNER = '300000000000000002';
const cdn = (name) => `https://cdn.discordapp.com/ephemeral-attachments/1/2/${name}?ex=ffffffff`;
const attachment = (name, size = 2000) => ({ id: name, name, size, url: cdn(name) });
const Q = {
    size: { question_id: 1, question_text: 'Which size?', question_type: 'radio', question_options: '["Small","Large"]', is_required: 1 },
    shot: { question_id: 2, question_text: 'A screenshot', question_type: 'file', is_required: 1 },
    why: { question_id: 3, question_text: 'What happened?', question_type: 'text', is_required: 1 },
};
/** Discord answers a download with the file's name as its bytes; `gone` ones are 404. */
function downloads(gone = []) {
    globalThis.fetch = async (url) => (gone.some((n) => String(url).includes(n)) ? new Response('no', { status: 404 }) : new Response(`bytes of ${new URL(url).pathname.split('/').pop()}`));
}
const fields = (answers) => new ModalSubmitFields(Object.entries(answers).map(([customId, a]) => ({ type: 18, component: { customId, ...a } })));
const picked = (value) => ({ type: 21, value });
const uploaded = (...files) => ({ type: 19, attachments: new Collection(files.map((f) => [f.id, f])) });

test('one vocabulary: the slash command offers exactly the types the forms know, and the limits are Discord\'s', () => {
    const add = support.data.toJSON().options.find((g) => g.name === 'forms').options.find((s) => s.name === 'add-question');
    assert.deepEqual(add.options.find((o) => o.name === 'question-type').choices.map((c) => c.value).sort(), [...TYPE_KEYS].sort());
    assert.ok(TYPES.radio.needsOptions && !TYPES.file.needsOptions);
    const many = (n) => JSON.stringify(Array.from({ length: n }, (_, i) => `Choice ${i}`));
    assert.match(choicesProblem('radio', '["Only one"]'), /2 to 10 choices, which is Discord's limit\.$/);
    assert.match(choicesProblem('radio', many(11)), /For more, use "Dropdown"/);
    assert.deepEqual([choicesProblem('radio', many(10)), choicesProblem('select', many(25)), choicesProblem('text', null), choicesProblem('file', null)], [null, null, null, null]);
    assert.match(choicesProblem('select', ''), /at least one choice/);
});

test('the pop-up: radio buttons and an upload field, as Discord describes them', () => {
    const modal = buildFormModal([Q.size, { ...Q.shot, is_required: 0, placeholder: 'What you see' }], 'x', 'Help').toJSON();
    assert.deepEqual(modal.components[0], { type: 18, label: 'Which size?', component: { type: 21, custom_id: 'question_1', required: true, options: [{ label: 'Small', value: 'o0' }, { label: 'Large', value: 'o1' }] } });
    assert.deepEqual(modal.components[1], { type: 18, label: 'A screenshot', description: 'What you see', component: { type: 19, custom_id: 'question_2', required: false, min_values: 0, max_values: 10 } });
    const broken = buildFormModal([{ ...Q.size, question_options: '["Only one"]' }], 'x', 'Help').toJSON();
    assert.equal(broken.components[0].component.type, 3, 'a list that no longer fits is still asked, as a menu');
});

test('a question of every kind: what somebody answers in the pop-up is what staff read', () => {
    const LONGER = 'A choice that is quite a bit longer than the forty-five characters there are', ID = '300000000000000009';
    const ask = (question_type, answer, more = {}) => {
        const question = { question_id: 4, question_text: 'Which?', question_type, is_required: 1, question_options: JSON.stringify(['Small', 'Large', LONGER]), ...more };
        return collectFormAnswers(fillIn(buildFormModal([question], 'x', 'Help'), { question_4: answer }), [question])['Which?'];
    };
    assert.deepEqual([ask('text', 'Hello'), ask('paragraph', 'Two\nlines'), ask('number', '5'), ask('something else', 'Hello')], ['Hello', 'Two\nlines', '5', 'Hello']);
    assert.deepEqual([ask('select', 'o2'), ask('radio', 'o1'), ask('multiselect', ['o0', 'o1', 'o2'])], [LONGER, 'Large', `Small, Large, ${LONGER}`]);
    assert.deepEqual([ask('user', ID), ask('role', ID), ask('channel', ID)], [`<@${ID}>`, `<@&${ID}>`, `<#${ID}>`]);
    assert.equal(ask('radio', 'o1', { question_options: JSON.stringify(Array.from({ length: 11 }, (_, i) => `Choice ${i}`)) }), 'Choice 1', 'too many to have in view: a dropdown');
    for (const type of ['select', 'radio', 'multiselect']) assert.equal(ask(type, 'What I typed', { question_options: null }), 'What I typed', `${type} without choices is asked as text, and the text is kept`);
});

test('a long question is carried whole below its short name', () => {
    const long = 'Do you agree that staff may look at the messages you sent in the last seven days?';
    const [plain, named, short] = buildFormModal([{ ...Q.why, question_text: long }, { ...Q.size, question_text: long, field_label: 'Do you agree?' }, { ...Q.why, placeholder: 'e.g. it broke' }], 'x', 'Help').toJSON().components;
    assert.deepEqual([plain.label, plain.description], ['Do you agree that staff may look at the', long]);
    assert.deepEqual([named.label, named.description], ['Do you agree?', long]);
    assert.deepEqual([short.label, short.description, short.component.placeholder], ['What happened?', undefined, 'e.g. it broke']);
});

test('the answers of a pop-up: the choice in words, the names of the files, and nothing for what was skipped', () => {
    const interaction = { fields: fields({ question_1: picked('o1'), question_2: uploaded(attachment('cat.png'), attachment('log.txt')) }) };
    assert.deepEqual(collectFormAnswers(interaction, [Q.size, Q.shot]), { 'Which size?': 'Large', 'A screenshot': 'cat.png, log.txt' });
    assert.deepEqual(collectFormFiles(interaction, [Q.size, Q.shot]), [{ question: 'A screenshot', files: [{ name: 'cat.png', size: 2000, url: cdn('cat.png') }, { name: 'log.txt', size: 2000, url: cdn('log.txt') }] }]);
    const skipped = { fields: fields({ question_1: picked(null), question_2: { type: 19 } }) };
    assert.deepEqual(collectFormAnswers(skipped, [Q.size, Q.shot]), { 'Which size?': '', 'A screenshot': '' });
    assert.deepEqual(collectFormFiles(skipped, [Q.size, Q.shot]), []);
});

test('files are posted with their question, in as many messages as Discord needs; one that is gone does not hold up the rest', async () => {
    downloads(['lost']);
    const sent = [];
    const target = { send: async (m) => { sent.push(m); return { url: `https://discord.com/channels/1/2/${sent.length}` }; } };
    const files = ['a.png', 'lost.png', 'b.png'].map((n) => attachment(n)).concat({ name: 'huge.mp4', size: 99e9, url: cdn('huge.mp4') });
    const result = await postUploads(target, [{ question: 'A *screenshot*', files }, { question: 'More', files: Array.from({ length: 12 }, (_, i) => attachment(`${i}.png`)) }], { reply: { id: '9' } });
    assert.deepEqual(result, { url: 'https://discord.com/channels/1/2/1', failed: ['huge.mp4', 'lost.png'] });
    assert.deepEqual(sent.map((m) => m.files.map((f) => f.name).length), [2, 10, 2]);
    assert.equal(sent[0].content, '**A \\*screenshot\\***');
    assert.equal(String(sent[0].files[0].attachment), 'bytes of a.png');
    assert.deepEqual([sent[0].allowedMentions, sent[0].reply.messageReference], [{ parse: [] }, '9']);
    const refuses = await postUploads({ send: async () => { throw new Error('Request entity too large'); } }, [{ question: 'Q', files: [attachment('a.png')] }]);
    assert.deepEqual(refuses, { url: null, failed: ['a.png'] });
});

test('nothing is fetched but Discord\'s own files', async () => {
    let asked = 0;
    globalThis.fetch = async () => { asked++; return new Response('x'); };
    const result = await postUploads({ send: async () => ({}) }, [{ question: 'Q', files: [{ name: 'a', size: 1, url: 'http://127.0.0.1/secret' }, { name: 'b', size: 1, url: 'https://cdn.discordapp.com.example.com/x' }] }]);
    assert.deepEqual([asked, result.failed], [0, ['a', 'b']]);
});

/** A member sends a ticket panel's pop-up. Returns what was said to them and what was posted in the ticket. */
async function sendPopup(values, { gone = [], tier = 0 } = {}) {
    downloads(gone);
    const w = { replies: [], posted: [], tickets: [] };
    pool.execute = pool.query = async (sql, p) => {
        if (/FROM ticket_forms/.test(sql)) return [[{ form_id: 8, guild_id: G }]];
        if (/FROM ticket_form_questions/.test(sql)) return [[Q.size, Q.shot]];
        if (/FROM ticket_panels/.test(sql)) return [[{ panel_id: 3, guild_id: G, is_active: 1, ticket_category_id: '7', support_role_id: null, form_id: 8 }]];
        if (/^INSERT INTO tickets/.test(sql)) { w.tickets.push(p); return [{ insertId: 9 }]; }
        return /^\s*SELECT/.test(sql) ? [[]] : [{ affectedRows: 1, insertId: 5 }];
    };
    const channel = { id: CH, send: async (m) => { w.posted.push(m); return { id: '1', url: 'u' }; }, toString: () => `<#${CH}>` };
    const say = async (m) => { w.replies.push(m.content ?? m); };
    const interaction = {
        customId: 'ticket_form_submit_8_3', guildId: G, fields: fields(values), client: {}, user: { id: MEMBER, username: 'kestrel', tag: 'kestrel', toString: () => `<@${MEMBER}>` },
        guild: { id: G, name: 'Test server', premiumTier: tier, roles: { cache: new Map() }, channels: { cache: new Map(), create: async () => channel }, members: { cache: new Map() } },
        reply: say, editReply: say, deferReply: async () => { interaction.deferred = true; },
    };
    await handleTicketFormSubmit(interaction);
    return w;
}

test('a ticket: the answers in its first message, the files under it, and only their names are saved', async () => {
    const w = await sendPopup({ question_1: picked('o0'), question_2: uploaded(attachment('cat.png')) });
    assert.equal(w.tickets[0].at(-1), JSON.stringify({ 'Which size?': 'Small', 'A screenshot': 'cat.png' }));
    assert.deepEqual(w.posted[0].embeds[0].toJSON().fields.map((f) => f.value), ['Small', 'cat.png']);
    assert.deepEqual([w.posted[1].content, w.posted[1].files.map((f) => f.name)], ['**A screenshot**', ['cat.png']]);
    assert.equal(w.posted.length, 2);

    const lost = await sendPopup({ question_1: picked('o0'), question_2: uploaded(attachment('cat.png')) }, { gone: ['cat'] });
    assert.equal(lost.tickets.length, 1, 'the ticket is there all the same');
    assert.equal(lost.posted[1].content, `Could not be copied into the ticket: cat.png\n<@${MEMBER}>, please send it here again.`);
});

test('a file the bot could not post again is refused before the ticket opens, with Discord\'s limit', async () => {
    const big = { question_1: picked('o0'), question_2: uploaded(attachment('film.mp4', 40 * 1048576)) };
    const w = await sendPopup(big);
    assert.equal(w.tickets.length, 0);
    assert.match(w.replies[0], /\*\*film\.mp4\*\* is too large\. Discord lets a bot post files of up to 19 MB here/);
    assert.equal((await sendPopup(big, { tier: 2 })).tickets.length, 1, 'a server with enough boosts takes it');
    assert.deepEqual(tooLarge([{ name: 'a', size: 10 }], postLimit()), []);
});

// ── one question at a time ──────────────────────────────────────────────────────────────────

const FORM = { form_id: 8, guild_id: G, form_name: 'Bug report', submit_channel_id: ANSWERS, dm_user_ids: `["${OWNER}"]`, dm_on_submit: 1, auto_reply: 0 };

/**
 * One form with its questions and one member filling it in; `session` is the row the bot keeps meanwhile. `place`: what Discord says about
 * the channel for the responses: null (it is there), 'GuildChannelUnowned' (another server's), 10003 (deleted), 50013 (no permission).
 */
function stepper({ form = {}, questions = [Q.size, Q.shot, Q.why], session = {}, gone = [], place = null } = {}) {
    downloads(gone);
    const w = { form: { ...FORM, ...form }, questions, session: { session_id: 5, form_id: 8, guild_id: G, user_id: MEMBER, step: 0, answers: '{}', panel_id: null, ...session }, said: [], modals: [], channel: [], dms: [], log: [], saved: null };
    pool.execute = pool.query = async (sql, p) => {
        const s = sql.replace(/\s+/g, ' ');
        if (/FROM form_sessions WHERE session_id = \? AND user_id = \?/.test(s)) return [String(p[0]) === '5' && p[1] === MEMBER ? [{ ...w.session }] : []];
        if (/UPDATE form_sessions SET answers/.test(s)) { w.session.answers = p[0]; return [{}]; }
        if (/UPDATE form_sessions SET step/.test(s)) { w.session.step = p[0]; return [{}]; }
        if (/FROM ticket_forms/.test(s)) return [[w.form]];
        if (/FROM ticket_form_questions WHERE question_id/.test(s)) return [w.questions.filter((q) => String(q.question_id) === String(p[0]))];
        if (/FROM ticket_form_questions/.test(s)) return [w.questions];
        if (/INSERT INTO form_submissions/.test(s)) { w.saved = JSON.parse(p.at(-1)); return [{ insertId: 77 }]; }
        if (/UPDATE form_submissions SET submission_data/.test(s)) { assert.equal(p[1], 77); w.saved = JSON.parse(p[0]); return [{}]; }
        if (/log_channel_id, enabled_events, enabled, events_saved_at FROM logging_config/.test(s)) return [[{ log_channel_id: LOG, enabled: 1, enabled_events: '["system"]', events_saved_at: new Date() }]];
        return /^\s*SELECT/.test(s) ? [[]] : [{ affectedRows: 1 }];
    };
    const say = (how) => async (m) => { w.said.push([how, m]); };
    const inbox = { send: async (m) => { w.dms.push(m); return { url: 'dm' }; } };
    const no = (code) => Object.assign(new Error('Missing Permissions'), { code });
    const answers = { id: ANSWERS, send: async (m) => { if (place === 50013) throw no(place); w.channel.push(m); return { id: `50${w.channel.length}`, url: `https://discord.com/channels/${G}/${ANSWERS}/50${w.channel.length}` }; } };
    const log = { id: LOG, isTextBased: () => true, send: async (m) => { w.log.push(m.embeds[0].toJSON()); return { id: '1' }; } };
    const here = new Map([[LOG, log], ...(place && place !== 50013 ? [] : [[ANSWERS, answers]])]);
    w.guild = { id: G, name: 'Test server', premiumTier: 0, client: { user: { id: '1' }, channels: { fetch: async () => log } }, members: { cache: new Map() }, channels: { cache: here, fetch: async (id) => { if (!here.has(id)) throw no(place); return here.get(id); } } };
    w.press = (customId, extra = {}) => ({
        customId, guildId: G, guild: w.guild, member: null,
        user: { id: MEMBER, username: 'kestrel', displayAvatarURL: () => 'https://example.com/a.png' },
        client: { user: { id: '1' }, channels: { fetch: async () => answers }, users: { fetch: async () => inbox } },
        reply: say('reply'), update: say('update'), followUp: say('followUp'), showModal: async (m) => { w.modals.push(m.toJSON()); }, ...extra,
    });
    w.view = () => { const v = renderStep({ form: w.form, questions: w.questions, session: w.session, guild: w.guild }); return { embed: v.embeds[0].toJSON(), rows: v.components.map((r) => r.toJSON().components) }; };
    return w;
}
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };

test('"Pick One" is a row of buttons: one press answers and goes on, and the choice stays marked', async () => {
    const w = stepper();
    assert.deepEqual(w.view().rows[0].map((b) => [b.label, b.custom_id, b.style]), [['Small', 'formq_pick_5_1_0', 1], ['Large', 'formq_pick_5_1_1', 1]]);
    await handleFormPick(w.press('formq_pick_5_1_1'));
    assert.deepEqual([JSON.parse(w.session.answers), w.session.step], [{ 1: 'Large' }, 1]);
    w.session.step = 0;
    assert.deepEqual(w.view().rows[0].map((b) => b.style), [1, 3]);
    await handleFormPick(w.press('formq_pick_5_1_7'));
    assert.equal(JSON.parse(w.session.answers)[1], 'Large', 'a choice that is gone since saves nothing');
    const ten = stepper({ questions: [{ ...Q.size, question_options: JSON.stringify(Array.from({ length: 10 }, (_, i) => `Choice ${i}`)) }] });
    assert.deepEqual(ten.view().rows.map((r) => r.length), [5, 5, 2]);
    const long = stepper({ questions: [{ ...Q.size, question_options: JSON.stringify(['x'.repeat(90), 'y']) }] });
    assert.equal(long.view().rows[0][0].type, 3, 'too long for a button: a menu');
});

test('files: the button opens an upload field, the review shows their names, and one that is too large is not taken', async () => {
    const w = stepper({ session: { step: 1 } });
    assert.equal(w.view().rows[0][0].label, 'Add a picture or file');
    await handleFormText(w.press('formq_txt_5_2'));
    assert.deepEqual(w.modals[0].components[0].component, { type: 19, custom_id: 'answer', required: true, min_values: 1, max_values: 10 });
    await handleFormTextAnswer(w.press('formq_mod_5_2', { fields: fields({ answer: uploaded(attachment('film.mp4', 40 * 1048576)) }) }));
    assert.match(w.said[0][1].content, /film\.mp4\*\* is too large/);
    assert.equal(w.session.answers, '{}');
    await handleFormTextAnswer(w.press('formq_mod_5_2', { fields: fields({ answer: uploaded(attachment('cat.png'), attachment('log.txt')) }) }));
    assert.equal(w.session.step, 2);
    w.session.step = 3;
    assert.equal(w.view().embed.fields[1].value, 'cat.png, log.txt');
    assert.equal(finalAnswers(w.questions, w.session)['A screenshot'], 'cat.png, log.txt');
    assert.deepEqual(finalUploads(w.questions, w.session)[0].files, uploadsOf(new Map([['1', attachment('cat.png')], ['2', attachment('log.txt')]])));
    await handleFormTextAnswer(w.press('formq_mod_5_3', { fields: fields({ answer: { type: 4, value: ' It broke ' } }) }));
    assert.equal(JSON.parse(w.session.answers)[3], 'It broke', 'typed answers as always');
});

test('a form whose answers are only on the dashboard has nowhere for files: it asks for a link', async () => {
    const nowhere = { submit_channel_id: null, dm_user_ids: null };
    const w = stepper({ form: nowhere, session: { step: 1 } });
    assert.equal(w.view().rows[0][0].label, 'Type your answer');
    assert.deepEqual(w.view().embed.fields, [{ name: 'Hint', value: 'Paste a link to your picture or file.' }]);
    await handleFormText(w.press('formq_txt_5_2'));
    assert.equal(w.modals[0].components[0].component.type, 4);
    assert.deepEqual([takesFiles({ ...FORM, ...nowhere }), takesFiles({ ...FORM, ...nowhere }, 3), takesFiles({ ...FORM, submit_channel_id: null }), takesFiles({ ...FORM, submit_channel_id: null, dm_on_submit: 0 })],
        [false, true, true, false], 'a ticket always has room; DMs count only when they are sent');
});

const DONE = { step: 3, answers: JSON.stringify({ 1: 'Large', 2: [{ name: 'cat.png', size: 5, url: cdn('cat.png') }], 3: 'It broke' }) };

test('sending: the files go under the response in its channel, and the DM and the dashboard link to them', async () => {
    const w = stepper({ session: DONE });
    await submitForm(w.press('formq_submit_5'), w.session);
    await settle();
    assert.equal(w.channel.length, 2);
    assert.deepEqual([w.channel[1].files[0].name, w.channel[1].reply.messageReference], ['cat.png', '501']);
    const link = `cat.png\nhttps://discord.com/channels/${G}/${ANSWERS}/502`;
    assert.equal(w.saved['A screenshot'], link);
    assert.equal(w.dms.length, 1, 'no second copy of the file');
    assert.equal(w.dms[0].embeds[0].toJSON().fields[1].value, link);
});

test('sending without a channel: the files follow the DM', async () => {
    const w = stepper({ form: { submit_channel_id: null }, session: DONE });
    await submitForm(w.press('formq_submit_5'), w.session);
    await settle();
    assert.equal(w.channel.length, 0);
    assert.deepEqual([w.dms.length, w.dms[1].files[0].name, w.saved['A screenshot']], [2, 'cat.png', 'cat.png']);
});

test('a channel of another server, or one that is gone: nothing is posted there, the answers are saved, and staff read why', async () => {
    for (const [place, form_id] of [['GuildChannelUnowned', 81], [10003, 82]]) {
        const w = stepper({ form: { form_id }, session: DONE, place });
        await submitForm(w.press('formq_submit_5'), w.session);
        await settle();
        assert.equal(w.channel.length, 0, 'the bot could post there, and does not');
        assert.deepEqual(w.saved, { 'Which size?': 'Large', 'A screenshot': 'cat.png', 'What happened?': 'It broke' });
        assert.match(w.said[0][1].embeds[0].toJSON().description, /has been recorded/);
        const note = w.dms[0].embeds[0].toJSON().fields.at(-1);
        assert.deepEqual([note.name, note.value], ['Responses are not posted', 'Their channel is not on this server, or the bot cannot see it. Choose another one on the dashboard, under Forms. Every response is saved there.']);
        assert.equal(w.dms[1].files[0].name, 'cat.png', 'the files come with the DM instead');
        assert.deepEqual(w.log.map((e) => e.description), [`Responses to **Bug report** are not posted. ${note.value}`]);
        await submitForm(w.press('formq_submit_5'), w.session);
        await settle();
        assert.equal(w.log.length, 1, 'the server log says it once an hour');
    }
    const refused = stepper({ form: { form_id: 83 }, session: DONE, place: 50013 });
    await submitForm(refused.press('formq_submit_5'), refused.session);
    await settle();
    assert.match(refused.log[0].description, /The bot may not post in their channel\. Allow it View Channel, Send Messages and Embed Links there/);
});

test('without its channel a form has nowhere for files: it asks for a link, and says so when the channel went away meanwhile', async () => {
    const lost = { place: 'GuildChannelUnowned', form: { dm_user_ids: null, form_id: 84 } };
    const w = stepper({ ...lost, session: { step: 1 } });
    assert.equal(w.view().rows[0][0].label, 'Type your answer');
    await handleFormText(w.press('formq_txt_5_2'));
    assert.equal(w.modals[0].components[0].component.type, 4);
    const late = stepper({ ...lost, session: DONE });
    await submitForm(late.press('formq_submit_5'), late.session);
    await settle();
    assert.deepEqual(late.said.map(([how]) => how), ['update', 'followUp']);
    assert.equal(late.said[1][1].content, 'Your answers are saved, but nobody received your files: cat.png. Please send them to a server admin.');
    assert.ok(late.said[1][1].ephemeral && late.saved);
});

test('sending from a ticket panel: the files end up in the ticket', () => {
    const flow = fs.readFileSync(path.join(import.meta.dirname, '../interactions/buttons/form_flow.js'), 'utf8');
    assert.match(flow, /const uploads = finalUploads\(questions, session\);[\s\S]{0,260}createTicket\(interaction, JSON\.stringify\(answers\), form\.form_id, panel\.panel_id, uploads\)/);
});

test('the application page on the website: radio buttons for "Pick One", a link for a file, never an upload', async () => {
    const { parseHTML } = await import('linkedom');
    const source = fs.readFileSync(path.join(import.meta.dirname, '../dashboard/views/team-apply-tailwind.ejs'), 'utf8');
    assert.doesNotMatch(source, /type\s*=\s*['"]file['"]/);
    const from = source.indexOf('function renderFields'); const script = source.slice(from, source.indexOf('async function load()', from));
    const { document } = parseHTML('<body><div id="fields"></div></body>');
    const { renderFields, readAnswer } = new Function('document', 'Option', `const $ = (id) => document.getElementById(id);\n${script}\nreturn { renderFields, readAnswer };`)(document, function Option() {});
    renderFields([{ ...Q.size, question_options: ['Small', 'Large'] }, { ...Q.shot, question_options: [] }], false);
    const radios = [...document.querySelectorAll('input[type="radio"][name="q-1"]')];
    assert.deepEqual(radios.map((r) => r.value), ['Small', 'Large']);
    assert.equal(document.querySelector('[role="radiogroup"]').getAttribute('aria-labelledby'), 'q-1-label');
    assert.equal(readAnswer({ question_id: 1 }), '');
    radios[1].checked = true;
    assert.equal(readAnswer({ question_id: 1 }), 'Large');
    assert.equal(document.getElementById('q-2').placeholder, 'Paste a link to your picture or file');
});

test('migration 664 adds the two types and keeps the others, once', async () => {
    let type = "enum('text','paragraph','number','select','multiselect','user','role','channel')"; let changes = 0;
    const db = { query: async (sql) => {
        if (/^SHOW FULL COLUMNS/.test(sql)) return [[{ Field: 'question_type', Type: type, Collation: 'utf8mb4_unicode_ci' }]];
        changes++;
        assert.match(sql, /COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'text'$/);
        type = /ENUM\([^)]*\)/.exec(sql)[0].toLowerCase().replaceAll(', ', ',');
        return [{}];
    } };
    await up(db); await up(db);
    assert.equal(changes, 1);
    assert.deepEqual([...type.matchAll(/'(\w+)'/g)].map((m) => m[1]).sort(), [...TYPE_KEYS].sort());
});
