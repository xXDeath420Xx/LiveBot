import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Collection, EmbedBuilder } from 'discord.js';
import { fillIn, openForm, sendForm } from './fixtures/sent-form.js';

/*
 * Pop-up forms filled in as far as they allow. What a form lets somebody send, its reader has to be able to post: Discord takes 1024
 * characters in a field of an embed and 6000 in all embeds of one message together (docs.discord.com/developers/resources/message).
 * No database, no Discord, no network.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: staffContact } = await import('../events/staffContactInteraction.js');
const embedCommand = await import('../commands/admin/admin-embed-handler.js');
const { handleEmbedCreate, handleEmbedEdit } = await import('../interactions/modals/embed_modal.js');
const { handleTicketFormSubmit } = await import('../interactions/modals/ticket_form_submit.js');
const { submitForm } = await import('../interactions/buttons/form_flow.js');
const { buildFormModal } = await import('../core/form-questions.js');
const { buildApplicationModal } = await import('../core/join-gate.js');
const { modalForm } = await import('../core/modal-form.js');
const { default: SuggestionManager } = await import('../core/suggestion-manager.js');
const { handlePanelCreateModal } = await import('../interactions/modals/panel_create_modal.js');
const { handleInteractionFailure } = await import('../events/interactionCreate.js');
const { messagesOf, embedsOf, embedLength, pieces } = await import('../core/long-text.js');
const { default: admin } = await import('../commands/admin/admin.js');
const { default: support } = await import('../commands/admin/support.js');
const panelBasic = await import('../interactions/buttons/panel_create_basic.js');

const G = '200000000000000001', MEMBER = '300000000000000001', ROOM = '400000000000000001', OWNER = '300000000000000002';
const real = { execute: pool.execute, query: pool.query, fetch: globalThis.fetch };
let rows, posts;
const run = async (sql) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    return [rows(text) ?? (/^SELECT/i.test(text) ? [] : { affectedRows: 1, insertId: 7 })];
};
test.beforeEach(() => { posts = []; rows = () => undefined; pool.execute = pool.query = run; globalThis.fetch = async () => { throw new Error('no network here'); }; });
test.after(async () => { Object.assign(pool, { execute: real.execute, query: real.query }); globalThis.fetch = real.fetch; await pool.end().catch(() => {}); });

const jsonOf = (e) => e.toJSON?.() ?? e;
const lengthOf = (e) => [e.title, e.description, e.footer?.text, e.author?.name, ...(e.fields ?? []).flatMap((f) => [f.name, f.value])].reduce((n, t) => n + (t ?? '').length, 0);
/** Posts like Discord: a message with more than 6000 characters in its embeds is refused. */
const post = (to) => async (m) => {
    const embeds = (m.embeds ?? []).map(jsonOf), size = embeds.reduce((n, e) => n + lengthOf(e), 0);
    if (size > 6000) throw Object.assign(new Error('Invalid Form Body\nembeds[0][MAX_EMBED_SIZE_EXCEEDED]: Embed size exceeds maximum size of 6000'), { code: 50035 });
    to.push({ ...m, embeds });
    return { id: `80000000000000000${to.length}`, url: 'https://discord.com/channels/1/2/3' };
};
const written = (list) => list.map((m) => [m.content ?? '', ...m.embeds.flatMap((e) => [e.description ?? '', ...(e.fields ?? []).map((f) => f.value)])].join('')).join('');
const count = (text, letter) => text.split(letter).length - 1;

const room = { id: ROOM, type: 0, name: 'reports', isTextBased: () => true, permissionsFor: () => ({ has: () => true }), send: (m) => post(posts)(m), toString: () => `<#${ROOM}>` };
const guild = {
    id: G, name: 'Test server', ownerId: MEMBER, premiumTier: 0, client: { user: { id: '1' } }, roles: { cache: new Map() }, members: { me: {}, cache: new Map(), fetch: async () => null },
    channels: { cache: new Map([[ROOM, room]]), fetch: async (id) => (id === ROOM ? room : null), create: async () => room },
};
const base = () => ({
    guildId: G, guild, client: { commands: new Map([['admin', admin], ['support', support]]) }, channelId: ROOM, channel: room, member: { id: MEMBER, permissions: { has: () => true }, roles: { cache: new Map() } },
    user: { id: MEMBER, username: 'kestrel', tag: 'kestrel', toString: () => `<@${MEMBER}>`, displayAvatarURL: () => 'https://example.com/a.png' },
});
const open = (handler, more) => openForm(handler, { ...base(), ...more }), send = (handler, form) => sendForm(handler, base(), form);
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };

for (const [button, long, answers] of [
    ['staff_contact', 'message', { subject: 'Hello', message: 'Q'.repeat(1500) }],
    ['staff_suggestion', 'suggestion_details', { suggestion_title: 'An idea', suggestion_details: 'Q'.repeat(1500) }],
    ['staff_report_user', 'reported_user', { reported_user: 'Q'.repeat(1100), report_reason: 'They did it' }],
    ['staff_report_scam', 'scammer', { scammer: 'Q'.repeat(1100), scam_details: 'They did it', scam_evidence: 'A link' }],
]) {
    test(`${button}: what the form takes in "${long}" reaches the staff`, async () => {
        rows = (sql) => (/FROM staff_contact_config/.test(sql) ? [{ reports_channel_id: ROOM }] : undefined);
        const form = await open((i) => staffContact.execute(i), { customId: button });
        const most = form.components.find((c) => c.component.custom_id === long).component.max_length ?? 4000;
        const text = answers[long].slice(0, most);   // a form that takes less is as good
        const said = await send((i) => staffContact.execute(i), fillIn(form, { ...answers, [long]: text }));
        assert.match(said.at(-1).content, /Submitted successfully/);
        assert.equal(count(written(posts), 'Q'), text.length, 'all of it');
    });
}

const embedForm = () => open(embedCommand.handleCreate, { options: { getChannel: () => null } });

test('/admin embed create: title, description and footer as long as the form takes them are posted', async () => {
    const form = await embedForm();
    const full = Object.fromEntries(form.components.filter((c) => /title|description|footer/.test(c.component.custom_id)).map((c) => [c.component.custom_id, 'Q'.repeat(c.component.max_length)]));
    const said = await send(handleEmbedCreate, fillIn(form, full));
    // Either all of it fits, or the answer says in plain words how much is too much
    assert.ok(posts.length === 1 || /6,?000/.test(said[0].content) && !/Invalid Form Body|MAX_EMBED/.test(said[0].content), said[0].content);
});

test('/admin embed create: a picture that is no link is answered in words, not with an error', async () => {
    const said = await send(handleEmbedCreate, fillIn(await embedForm(), { embed_title: 'News', embed_image: 'example picture' })).catch((error) => assert.fail(`the reader threw: ${error.message.slice(0, 120)}`));
    assert.match(said[0].content, /picture|image|link/i);
});

test('a ticket with five long answers: the ticket gets its first message with every answer', async () => {
    const questions = [1, 2, 3, 4, 5].map((n) => ({ question_id: n, question_text: `Question ${n}`, question_type: 'paragraph', is_required: 1 }));
    rows = (sql) => (/FROM ticket_form_questions/.test(sql) ? questions : /FROM ticket_forms/.test(sql) ? [{ form_id: 8, guild_id: G, form_name: 'Application' }]
        : /FROM ticket_panels/.test(sql) ? [{ panel_id: 3, guild_id: G, is_active: 1, ticket_category_id: '7', support_role_id: null, form_id: 8 }] : undefined);
    const form = buildFormModal(questions, 'ticket_form_submit_8_3', 'Application');
    const said = await send(handleTicketFormSubmit, fillIn(form, Object.fromEntries(questions.map((q) => [`question_${q.question_id}`, 'Q'.repeat(1500)]))));
    assert.match(said.at(-1).content, /Your ticket has been created/);
    assert.equal(count(written(posts.filter((m) => m.embeds.length)).replaceAll('Question', ''), 'Q'), 7500, 'every answer in full');
    assert.ok(posts.some((m) => m.components?.length), 'with its close button');
});

test('a form with six long answers: its response is posted in the channel and sent to the recipients', async () => {
    const questions = [1, 2, 3, 4, 5, 6].map((n) => ({ question_id: n, question_text: `Question ${n}`, question_type: 'paragraph', is_required: 1 }));
    const form = { form_id: 8, guild_id: G, form_name: 'Application', submit_channel_id: ROOM, dm_user_ids: `["${OWNER}"]`, dm_on_submit: 1, auto_reply: 0 };
    const session = { session_id: 5, form_id: 8, guild_id: G, user_id: MEMBER, step: 6, panel_id: null, answers: JSON.stringify(Object.fromEntries(questions.map((q) => [q.question_id, 'x'.repeat(1024)]))) };
    rows = (sql) => (/FROM form_sessions/.test(sql) ? [session] : /FROM ticket_forms/.test(sql) ? [form] : /FROM ticket_form_questions/.test(sql) ? questions : undefined);
    const dms = [];
    await submitForm({
        ...base(), customId: 'formq_submit_5', update: async () => {}, reply: async () => {}, followUp: async () => {},
        client: { user: { id: '1' }, channels: { fetch: async () => room }, users: { fetch: async () => ({ send: post(dms) }) } },
    }, session);
    await settle();
    assert.deepEqual([posts.length > 0, dms.length > 0], [true, true], 'channel, DM');
});

test('a decision about a suggestion from the form reaches the member, however long the suggestion is', async () => {
    const dms = [], manager = new SuggestionManager({});
    await manager.notifyUser({ users: { fetch: async () => ({ send: post(dms) }) } }, 'Test server', { id: 1, suggestion_number: 1, user_id: MEMBER, suggestion_text: 'Q'.repeat(1500) }, 'rejected', 'We have that already');
    assert.equal(dms.length, 1);
    assert.match(JSON.stringify(dms[0].embeds), /We have that already/);
});

test('a name in styled letters is not cut in the middle of a letter', () => {
    const styled = '\u{1D400}'.repeat(40);
    const titles = { 'join gate': buildApplicationModal(G, `x${styled}`), 'join gate, one further': buildApplicationModal(G, styled), 'any title': modalForm('a', styled, [{ id: 'b', label: 'c' }]), 'any title, one further': modalForm('a', `x${styled}`, [{ id: 'b', label: 'c' }]) };
    const broken = Object.entries(titles).filter(([, form]) => !form.toJSON().title.isWellFormed()).map(([name]) => name);
    const label = (text) => modalForm('a', 't', [{ id: 'b', label: 'c', type: 'select', options: [{ label: text, value: '1' }] }]).toJSON().components[0].component.options[0].label;
    for (const text of [styled, `x${styled}`]) if (!label(text).isWellFormed()) broken.push('the name of an option');
    assert.deepEqual(broken, []);
});

test('the button of a ticket panel takes an emoji of the server', async () => {
    const form = await open(Object.values(panelBasic).find((f) => typeof f === 'function'), { customId: 'panel_create_basic' });
    const emoji = form.components.find((c) => c.component.custom_id === 'button_emoji').component;
    assert.ok(emoji.max_length >= '<:certified_ticket:100000000000000001>'.length, `${emoji.max_length} characters fit`);
});

// ── what could not be posted goes back to whoever wrote it ──

const fileOf = (message) => String(message.files?.[0]?.attachment ?? '');
const refusing = async (work) => { const send = room.send; room.send = async () => { throw new Error('Missing Permissions'); }; try { return await work(); } finally { room.send = send; } };

test('a report to staff that cannot be posted goes back to the person: no channel, no setup, or refused by Discord', async () => {
    const text = 'What happened to me, in many words. '.repeat(40);
    const hand = async (config) => {
        rows = (sql) => (/FROM staff_contact_config/.test(sql) ? config : undefined);
        const form = await open((i) => staffContact.execute(i), { customId: 'staff_contact' });
        return (await send((i) => staffContact.execute(i), fillIn(form, { subject: 'Hello', message: text }))).at(-1);
    };
    const said = [await hand([]), await hand([{ reports_channel_id: '400000000000000009' }]), await refusing(() => hand([{ reports_channel_id: ROOM }]))];
    for (const m of said) assert.equal(fileOf(m), `Subject\nHello\n\nMessage\n${text}\n`);
    assert.equal(posts.length, 0);
});

test('an embed that cannot be posted or changed goes back, whatever the reason', async () => {
    const form = await embedForm(), full = 'Q'.repeat(4000);
    for (const [answers, why] of [[{ embed_title: 'News', embed_description: full, embed_footer: 'x'.repeat(2048) }, /6052 characters together.*Shorten them by 52\./], [{ embed_description: full, embed_image: 'a picture' }, /link that begins with https/]]) {
        for (const [handler, customId] of [[handleEmbedCreate, form.custom_id], [handleEmbedEdit, `embed_edit_${ROOM}_800000000000000001`]]) {
            const [m] = await sendForm(handler, base(), { ...fillIn(form, answers), customId });
            assert.match(m.content, why);
            assert.ok(fileOf(m).includes(full) && m.ephemeral);
        }
    }
    const [m] = await refusing(() => send(handleEmbedCreate, fillIn(form, { embed_description: full })));
    assert.match(m.content, /Missing Permissions/);
    assert.ok(fileOf(m).includes(full));
    assert.equal(posts.length, 0);
    await send(handleEmbedCreate, fillIn(form, { embed_title: 'News', embed_image: 'https://example.com/a.png' }));
    assert.deepEqual([posts[0].embeds[0].title, posts[0].embeds[0].image.url], ['News', 'https://example.com/a.png']);
});

test('a ticket that cannot be filled gives the answers back, and names the ticket that is open', async () => {
    const question = { question_id: 1, question_text: 'What happened?', question_type: 'paragraph', is_required: 1 };
    let panels = [{ panel_id: 3, guild_id: G, is_active: 1, ticket_category_id: '7', support_role_id: null, form_id: 8 }];
    rows = (sql) => (/FROM ticket_form_questions/.test(sql) ? [question] : /FROM ticket_forms/.test(sql) ? [{ form_id: 8, guild_id: G, form_name: 'Application' }] : /FROM ticket_panels/.test(sql) ? panels : undefined);
    const sent = () => fillIn(buildFormModal([question], 'ticket_form_submit_8_3', 'Application'), { question_1: 'My whole story' });
    const refused = (await refusing(() => send(handleTicketFormSubmit, sent()))).at(-1);
    assert.match(refused.content, new RegExp(`<#${ROOM}> is open, but the bot could not post`));
    assert.equal(fileOf(refused), 'What happened?\nMy whole story\n');
    panels = [];
    const nowhere = (await send(handleTicketFormSubmit, sent())).at(-1);
    assert.match(nowhere.content, /has not been configured/);
    assert.equal(fileOf(nowhere), 'What happened?\nMy whole story\n');
});

test('any other form whose reader breaks: the text goes back, and never where others can read it', async () => {
    const form = modalForm('some_form', 'A form', [{ id: 'the_text', label: 'Text' }]);
    for (const state of [{}, { deferred: true, ephemeral: true }, { deferred: true, ephemeral: false }, { deferred: true, ephemeral: null }, { replied: true }]) {
        const said = [], say = (how) => async (m) => { said.push([how, m]); };
        await handleInteractionFailure({ ...base(), ...fillIn(form, { the_text: 'All my work' }), isModalSubmit: () => true, isRepliable: () => true, ...state, reply: say('reply'), editReply: say('edit'), followUp: say('follow') }, new Error('broken'));
        const [[how, m]] = said.filter(([, x]) => x.files);
        assert.equal(fileOf(m), 'The text\nAll my work\n');
        assert.ok(how === 'edit' ? state.ephemeral === true : m.flags === 64, `${how} ${JSON.stringify(state)}`);
    }
});

test('a ticket panel: one emoji, as it is or by the name it has on the server; anything else is said at once', async () => {
    const emoji = { name: 'certified', toString: () => '<:certified:100000000000000001>' };
    const here = { ...guild, emojis: { cache: { find: (f) => [emoji].find(f) } }, channels: { ...guild.channels, cache: new Collection() } };
    const form = await open(panelBasic.handlePanelCreateBasic, { customId: 'panel_create_basic' });
    const hand = async (button_emoji) => (await sendForm(handlePanelCreateModal, { ...base(), guild: here }, fillIn(form, { panel_name: 'Help', button_emoji }))).at(-1).content;
    for (const good of ['🎫', ':certified:', '<:certified:100000000000000001>', '']) assert.match(await hand(good), /^No categories/, good);
    for (const bad of ['ticket', '🎫 🎟️', ':nobody:']) assert.match(await hand(bad), /^The button takes one emoji/, bad);
});

test('long text in parts: nothing is lost, no part is empty or ends in half a letter, and every message fits', () => {
    const text = `${'word '.repeat(900)}\n${'\u{1D400}'.repeat(3000)}${' '.repeat(2100)}end`;
    const parts = pieces(text);
    assert.equal(parts.join('').replace(/\s/g, ''), text.replace(/\s/g, ''));
    for (const p of parts) assert.ok(p.length <= 1024 && p.trim() && p.isWellFormed());
    const long = Object.entries({ a: text, b: '', c: text, d: 'y'.repeat(60000) }).map(([name, value]) => ({ name, value }));
    const messages = messagesOf(embedsOf(new EmbedBuilder().setTitle('T'), long, () => new EmbedBuilder()));
    for (const m of messages) assert.ok(m.length <= 10 && m.reduce((n, e) => n + embedLength(e), 0) <= 6000);
    assert.equal(count(messages.flat().flatMap((e) => (e.data.fields ?? []).map((f) => f.value)).join(''), 'y'), 60000);
});

test('the look of the Twitch schedule: saving the page keeps a layout that cannot be chosen there', async () => {
    const { createViewEngine } = await import('../dashboard/services/view-engine.js');
    const { parseHTML } = await import('linkedom');
    const views = path.join(import.meta.dirname, '../dashboard/views'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'look-'));
    try {
        fs.writeFileSync(path.join(dir, 'p.ejs'), `<%- include(${JSON.stringify(path.join(views, 'partials/manage/streaming'))}) %>`);
        const sync = { channel_id: ROOM, is_enabled: 1, sync_interval_minutes: 360, twitch_username: 'kestrel', schedule_hash: 'aaaabbbbccccdddd', last_synced: new Date() };
        const html = await createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(dir, 'p.ejs'), {
            guild: { id: G, name: 'Test server' }, roles: [], channels: [{ id: ROOM, name: 'schedule' }], voiceChannels: [], teamSubscriptions: [], scheduleTemplates: [], autoTrackConfigs: [],
            streamEndedSubs: [], settings: {}, twitchRoleSyncConfig: null, twitchRoleSyncMembers: [], twitchAnalyticsData: null, consolidatedStreamers: [],
            twitchScheduleSyncs: [{ ...sync, id: 1, layout: 'exact', background_mode: 'style' }, { ...sync, id: 2, layout: 'exact', background_mode: 'exact' }, { ...sync, id: 3, layout: 'month', background_mode: 'default' }],
        });
        const { document } = parseHTML(html);
        const options = (id) => [...document.getElementById(id).querySelectorAll('option')];
        const saved = (id) => (options(id).filter((o) => o.hasAttribute('selected')).at(-1) ?? options(id)[0]).getAttribute('value');
        assert.deepEqual([1, 2, 3].map((n) => [saved(`sched-layout-${n}`), saved(`sched-bgmode-${n}`)]), [['exact', 'style'], ['exact', 'exact'], ['month', 'default']]);
        assert.ok(!options('sched-layout-3').some((o) => o.getAttribute('value') === 'exact'), 'only offered to who has it');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
