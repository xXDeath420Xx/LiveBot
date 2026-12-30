import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTwitchHandle, twitchQuestion, checkTwitchAnswer } from '../core/ticket-answers.js';
import { up, down } from '../migrations/534_form_session_ticket_panel.js';

/*
 * A ticket panel whose form has more than 5 questions (2026-12-11): the button asks them one at a time, like a form
 * panel, and Submit opens that panel's ticket with every answer. Before, the Discord pop-up held 5 and questions 6
 * and on were never asked; and a ticket's answers in one field made Discord refuse the message past 1024 characters.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

test('the ticket button: more than 5 questions start the step-by-step flow tied to the panel; 5 or fewer keep the pop-up', () => {
    const src = read('interactions/buttons/ticket_create.js');
    const branch = src.slice(src.indexOf('const panelFormId = panel.form_id;'), src.indexOf("} else if (customId.startsWith('ticket_create_form_'))"));
    assert.match(branch, /if \(loaded && loaded\.questions\.length > MODAL_FIELD_LIMIT\) \{\n\s+const session = await openSession\(guildId, panelFormId, userId, panel\.panel_id\);\n\s+await interaction\.reply\(\{ \.\.\.renderStep\(\{ \.\.\.loaded, session, guild: interaction\.guild \}\), ephemeral: true \}\);\n\s+return;/);
    assert.ok(branch.indexOf('loaded.questions.length > MODAL_FIELD_LIMIT') < branch.indexOf('showModal('), 'decided before the pop-up');
    // the open-ticket limit is still checked before any form starts
    assert.ok(src.indexOf('const blocked = await openTicketLimitMessage(interaction.guild, userId') < src.indexOf('const panelFormId = panel.form_id;'));
});

test('a ticket shows every answer: one field per question, no single "Form Responses" field', () => {
    const src = read('interactions/buttons/ticket_create.js');
    assert.doesNotMatch(src, /name: 'Form Responses'/);
    assert.match(src, /embeds = answerEmbeds\(embed, responses, \(\) => new EmbedBuilder\(\)/);
    assert.match(src, /content: messageContent,\n\s+embeds: firstEmbeds,\n\s+components: \[row\]/);
    assert.doesNotMatch(read('dashboard/routes/public/stream-team.js'), /function (answerEmbeds|parseTwitchHandle)/, 'one copy, in core/ticket-answers.js');
});

test('Submit of a ticket panel session: checks first, keeps the answers on a refusal, then opens the ticket', () => {
    const src = read('interactions/buttons/form_flow.js');
    const submit = src.slice(src.indexOf('export async function submitForm'), src.indexOf('export async function submitTicketApplication'));
    const i = submit.indexOf('if (session.panel_id) return submitTicketApplication(interaction, session, form, questions);');
    assert.ok(i > submit.indexOf('missingRequired(questions, session)'), 'after the required-questions check');
    assert.ok(i < submit.indexOf('INSERT INTO form_submissions'), 'never stored as a form-panel submission');
    const fn = src.slice(src.indexOf('export async function submitTicketApplication'));
    const at = (s) => { const n = fn.indexOf(s); assert.ok(n >= 0, s); return n; };
    assert.ok(at('await interaction.deferUpdate();') < at('checkTwitchAnswer('), 'deferred before the web lookup');
    assert.match(fn, /'SELECT \* FROM ticket_panels WHERE panel_id = \? AND guild_id = \? AND is_active = 1'/);
    assert.match(fn, /String\(panel\.form_id\) !== String\(form\.form_id\)/, 'a panel since switched to another form does not open');
    assert.match(fn, /if \(Number\(panel\.web_twitch_required\) === 1\)/);
    assert.ok(at('checkTwitchAnswer(') < at('closeSession(session.session_id);\n    await createTicket'), 'Twitch checked while the answers are kept');
    assert.ok(at('openTicketLimitMessage(') < at('closeSession(session.session_id);\n    await createTicket'), 'limit checked while the answers are kept');
    assert.match(fn, /await closeSession\(session\.session_id\);\n\s+await createTicket\(interaction, JSON\.stringify\(answers\), form\.form_id, panel\.panel_id, uploads\);/);
});

test('a session remembers which panel started it, and resuming from the other kind of button switches it', () => {
    const src = read('core/form-flow.js');
    assert.match(src, /export async function openSession\(guildId, formId, userId, panelId = null\)/);
    assert.match(src, /UPDATE form_sessions SET panel_id = \? WHERE session_id = \?/);
    assert.match(src, /INSERT INTO form_sessions \(form_id, guild_id, user_id, step, answers, panel_id\) VALUES \(\?, \?, \?, 0, \?, \?\)/);
    assert.match(read('interactions/buttons/form_flow.js'), /const session = await openSession\(interaction\.guild\.id, formId, interaction\.user\.id\);/, 'a form panel opens with no panel');
});

test('Twitch answers: links, @names and bare names; a channel must resolve', async () => {
    assert.equal(parseTwitchHandle('https://www.twitch.tv/mapletide18?x=1'), 'mapletide18');
    assert.equal(parseTwitchHandle('@some_one'), 'some_one');
    assert.equal(parseTwitchHandle('  plainname  '), 'plainname');
    assert.equal(parseTwitchHandle(''), '');
    assert.equal(twitchQuestion([{ question_text: 'About you' }, { question_text: 'Your Twitch username' }]).question_text, 'Your Twitch username');
    assert.equal(twitchQuestion([{ question_text: 'About you' }]), null);
    const known = async (_p, h) => (h.toLowerCase() === 'realone' ? { platformUserId: '1', canonicalUsername: 'RealOne' } : null);
    assert.deepEqual(await checkTwitchAnswer('twitch.tv/realone', known), { ok: true, login: 'RealOne' });
    assert.deepEqual(await checkTwitchAnswer('nobody', known), { ok: false });
    assert.deepEqual(await checkTwitchAnswer('', known), { ok: false });
    assert.deepEqual(await checkTwitchAnswer('realone', async () => { throw new Error('twitch down'); }), { ok: false });
});

test('the Forms page no longer says a ticket panel shows only the first 5 questions when it does not', () => {
    const view = read('dashboard/views/partials/manage/forms.ejs');
    assert.match(view, /form\.ticket_attached \? \(questions\.length > FIELD_LIMIT/);
    assert.doesNotMatch(view, /That path still uses a Discord pop-up, which shows only the first/);
});

test('migration 534 adds form_sessions.panel_id once, and down() removes it', async () => {
    const cols = new Set();
    const db = {
        async query(sql, params) {
            if (/information_schema\.TABLES/.test(sql)) return [[{ 1: 1 }]];
            if (/information_schema\.COLUMNS/.test(sql)) return [cols.has(params[1]) ? [{ 1: 1 }] : []];
            let m = sql.match(/ADD COLUMN `(\w+)` INT NULL DEFAULT NULL/); if (m) { cols.add(m[1]); return [[]]; }
            m = sql.match(/DROP COLUMN `(\w+)`/); if (m) { cols.delete(m[1]); return [[]]; }
            throw new Error('unexpected ' + sql);
        },
    };
    await up(db);
    await up(db);
    assert.deepEqual([...cols], ['panel_id']);
    await down(db);
    assert.equal(cols.size, 0);
});
