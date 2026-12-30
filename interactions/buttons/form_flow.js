/**
 * The stepper behind a form panel: open, navigate, answer free text, submit.
 *
 * Every handler here re-reads the form and the session from the database rather than trusting the
 * message it was clicked on. A panel can sit in a channel for weeks while its questions are
 * edited, and the member's half-finished session outlives restarts — so the message is a view,
 * never the source of truth.
 */
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { EmbedBuilder, escapeMarkdown } from 'discord.js';
import {
    loadForm, openSession, getSession, setStep, closeSession,
    renderStep, buildTextModal, finalAnswers, finalUploads, missingRequired, saveAnswer, sessionAnswers
} from '../../core/form-flow.js';
import { linkUploads, postLimit, postUploads, takesFiles } from '../../core/form-files.js';
import { parseOptions } from '../../core/form-questions.js';
import { parseRecipients, buildResponseEmbeds, deliverToRecipients } from '../../core/form-dm.js';
import { messagesOf } from '../../core/long-text.js';
import {
    listTemplates, rankTemplates, buildReplyComponents, renderBody, buildReplyEmbed
} from '../../core/form-reply.js';
import { themeColor } from '../../core/guild-theme.js';
import { logFeatureEvent } from '../../core/feature-log.js';
import { guildChannel } from '../../utils/guild-channel.js';
import { createTicket, openTicketLimitMessage } from './ticket_create.js';
import { twitchQuestion, checkTwitchAnswer } from '../../core/ticket-answers.js';
import { onlyOnce } from '../../core/only-once.js';

const EPHEMERAL = { ephemeral: true };

/** Panel button — `form_open_<formId>`. */
export async function handleFormOpen(interaction) {
    try {
        const formId = interaction.customId.slice('form_open_'.length);
        const loaded = await loadForm(interaction.guild.id, formId);
        if (!loaded) {
            return interaction.reply({ content: 'This form no longer exists.', ...EPHEMERAL });
        }
        if (loaded.questions.length === 0) {
            return interaction.reply({
                content: 'This form has no questions yet. Ask a server admin to add some.', ...EPHEMERAL });
        }

        const session = await openSession(interaction.guild.id, formId, interaction.user.id);
        const view = renderStep({ ...loaded, session, guild: interaction.guild });
        await interaction.reply({ ...view, ...EPHEMERAL });
    } catch (error) {
        logger.error('[Form Open Error]', error);
        await interaction.reply({ content: 'Could not open that form. Please try again later.', ...EPHEMERAL })
            .catch(() => {});
    }
}

/** Re-draw the current step in place. */
async function refresh(interaction, session) {
    const loaded = await loadForm(interaction.guild.id, session.form_id);
    if (!loaded) return interaction.update({ content: 'This form no longer exists.', embeds: [], components: [] });
    // A question deleted while somebody was answering would leave the step past the end.
    if (session.step > loaded.questions.length) await setStep(session, loaded.questions.length);
    await interaction.update(renderStep({ ...loaded, session, guild: interaction.guild }));
}

/** Back / Next / Submit — `formq_back_<id>`, `formq_next_<id>`, `formq_submit_<id>`. */
export async function handleFormNav(interaction) {
    try {
        const [, action, sessionId] = interaction.customId.split('_');
        const session = await getSession(sessionId, interaction.user.id);
        if (!session) {
            return interaction.update({
                content: 'That form session has expired — click the panel button to start again.',
                embeds: [], components: []
            });
        }

        if (action === 'back') {
            await setStep(session, Math.max(0, session.step - 1));
            return refresh(interaction, session);
        }
        if (action === 'next') {
            const loaded = await loadForm(interaction.guild.id, session.form_id);
            await setStep(session, Math.min(loaded.questions.length, session.step + 1));
            return refresh(interaction, session);
        }
        return onlyOnce(`form:${sessionId}`, () => submitForm(interaction, session), () => interaction.deferUpdate());
    } catch (error) {
        logger.error('[Form Nav Error]', error);
        await interaction.reply({ content: 'Something went wrong. Please try again.', ...EPHEMERAL }).catch(() => {});
    }
}

/** A choice of a "Pick One" question — `formq_pick_<sessionId>_<questionId>_<choice>`. */
export async function handleFormPick(interaction) {
    try {
        const [, , sessionId, questionId, choice] = interaction.customId.split('_');
        const session = await getSession(sessionId, interaction.user.id);
        if (!session) {
            return interaction.update({
                content: 'That form session has expired — click the panel button to start again.',
                embeds: [], components: []
            });
        }
        const loaded = await loadForm(interaction.guild.id, session.form_id);
        const question = loaded?.questions.find(q => String(q.question_id) === questionId);
        const picked = question && parseOptions(question.question_options)[Number(choice)];
        if (picked === undefined) return refresh(interaction, session);   // edited since: show what is asked now
        await saveAnswer(session, question.question_id, picked);
        await setStep(session, Math.min(loaded.questions.length, session.step + 1));
        await interaction.update(renderStep({ ...loaded, session, guild: interaction.guild }));
    } catch (error) {
        logger.error('[Form Pick Error]', error);
        await interaction.reply({ content: 'Could not save that answer.', ...EPHEMERAL }).catch(() => {});
    }
}

/** "Type your answer" and "Add a picture or file" — `formq_txt_<sessionId>_<questionId>`. */
export async function handleFormText(interaction) {
    try {
        const [, , sessionId, questionId] = interaction.customId.split('_');
        const session = await getSession(sessionId, interaction.user.id);
        if (!session) {
            return interaction.reply({ content: 'That form session has expired — start again from the panel.', ...EPHEMERAL });
        }
        const [[question]] = await pool.execute(
            'SELECT * FROM ticket_form_questions WHERE question_id = ?', [questionId]);
        if (!question) {
            return interaction.reply({ content: 'That question has been removed.', ...EPHEMERAL });
        }
        const [[form]] = question.question_type === 'file'
            ? await pool.execute('SELECT * FROM ticket_forms WHERE form_id = ? AND guild_id = ?', [session.form_id, interaction.guild.id])
            : [[null]];
        await interaction.showModal(buildTextModal(session, question, { files: !!form && takesFiles(form, session.panel_id, interaction.guild) }));
    } catch (error) {
        logger.error('[Form Text Error]', error);
        await interaction.reply({ content: 'Could not open the answer box.', ...EPHEMERAL }).catch(() => {});
    }
}

/** Why a response is not in its channel, and what to do about it. */
function whyNotPosted(channel, error) {
    if (!channel?.send) return 'Their channel is not on this server, or the bot cannot see it. Choose another one on the dashboard, under Forms.';
    if (error?.code === 50001 || error?.code === 50013) return 'The bot may not post in their channel. Allow it View Channel, Send Messages and Embed Links there, or choose another one on the dashboard, under Forms.';
    return 'Discord did not accept the post. Read it on the dashboard, under Forms.';
}

/**
 * Store the answers, then notify. Storage FIRST and unconditionally: a DM or a channel post that
 * fails must never cost somebody their application.
 */
export async function submitForm(interaction, session) {
    const loaded = await loadForm(interaction.guild.id, session.form_id);
    if (!loaded) {
        return interaction.update({ content: 'This form no longer exists.', embeds: [], components: [] });
    }
    const { form, questions } = loaded;

    const missing = missingRequired(questions, session);
    if (missing.length > 0) {
        const first = questions.indexOf(missing[0]);
        await setStep(session, first);
        const view = renderStep({ form, questions, session, guild: interaction.guild });
        view.embeds[0].setFooter({ text: `Required — ${missing.length} question(s) still need an answer` });
        return interaction.update(view);
    }

    if (session.panel_id) return submitTicketApplication(interaction, session, form, questions);

    let answers = finalAnswers(questions, session);
    let uploads = finalUploads(questions, session);

    const member = interaction.member;
    const username = interaction.user.username || null;
    const displayName = member?.nickname || interaction.user.globalName || interaction.user.displayName || username;
    const avatarUrl = member?.displayAvatarURL?.({ size: 128 }) || interaction.user.displayAvatarURL({ size: 128 }) || null;

    const [inserted] = await pool.execute(
        `INSERT INTO form_submissions
            (form_id, guild_id, user_id, username, display_name, avatar_url, submission_data)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [form.form_id, interaction.guild.id, interaction.user.id,
         username?.slice(0, 64) || null, displayName?.slice(0, 64) || null,
         avatarUrl?.slice(0, 255) || null, JSON.stringify(answers)]
    );

    await closeSession(session.session_id);

    const submitter = { id: interaction.user.id, username, displayName, avatarUrl };

    // ── answer them on the spot, if this form is set up to ───────────────────
    // A form whose whole purpose is "tell me which one you are so I can hand you the right
    // instructions" should not make anybody wait for a human. Same matching the notification DM
    // uses, so there is one definition of which reply fits which answer.
    let autoReply = null;
    if (Number(form.auto_reply)) {
        const templates = await listTemplates(interaction.guild.id, form.form_id).catch(() => []);
        const ranked = rankTemplates(templates, answers, questions);
        // The template whose rule fits; failing that, one with no rule at all, which is how a
        // form says "everyone else gets this".
        const chosen = ranked.find(t => t.matched)
            || ranked.find(t => !t.match_question_id || !t.match_contains)
            || null;

        if (chosen) {
            const body = renderBody(chosen.body, { submitter, form, guild: interaction.guild });

            // The confirmation is EPHEMERAL — it vanishes when Discord feels like it, and this
            // text can carry an access code. So a copy goes to their DMs, and if that fails they
            // are told plainly to keep what is on screen.
            let dmOk = false;
            try {
                await interaction.user.send({
                    embeds: [buildReplyEmbed({
                        body, form, guild: interaction.guild,
                        guildId: interaction.guild.id, senderTag: null
                    })]
                });
                dmOk = true;
            } catch { dmOk = false; }

            await pool.execute(
                `INSERT INTO form_replies
                    (submission_id, form_id, guild_id, sender_id, recipient_id, template_id, direction, body, status, error)
                 VALUES (?, ?, ?, ?, ?, ?, 'out', ?, ?, ?)`,
                [inserted?.insertId ?? null, form.form_id, interaction.guild.id,
                 interaction.client.user.id, interaction.user.id, chosen.template_id,
                 body, dmOk ? 'sent' : 'failed', dmOk ? null : 'Their DMs are closed']
            ).catch(() => {});

            autoReply = { body, dmOk };
        }
    }

    await interaction.update({
        content: null,
        embeds: [autoReply
            ? new EmbedBuilder()
                .setColor(themeColor(interaction.guild.id, 'success'))
                .setTitle('Thanks — here’s how to get in')
                .setDescription(autoReply.body.slice(0, 4000))
                .setFooter({ text: autoReply.dmOk
                    ? 'A copy is in your DMs, so you will not lose this.'
                    : 'Your DMs are closed, so copy anything you need from here before you dismiss it.' })
            : new EmbedBuilder()
                .setColor(themeColor(interaction.guild.id, 'success'))
                .setTitle('Submitted')
                .setDescription(`Thanks — your response to **${form.form_name}** has been recorded.`)],
        components: []
    });

    // The channel first: files are posted under the response there, and the DM and the dashboard link to them.
    const embedsNow = (note = null) => buildResponseEmbeds({
        guild: interaction.guild, guildId: interaction.guild.id, formName: form.form_name, answers, submitter, note
    });
    let notPosted = null;   // why, in words staff can act on; the answers are saved whatever happens here
    if (form.submit_channel_id) {
        const channel = await guildChannel(interaction.guild, form.submit_channel_id);
        let post = null, refused = null;
        try {
            for (const embeds of messagesOf(embedsNow())) { const sent = await channel?.send?.({ embeds }); post ??= sent; }
        } catch (error) { refused = error; post = null; }
        if (!post) {
            notPosted = `${whyNotPosted(channel, refused)} Every response is saved there.`;
            logger.warn('[Form Submit] Could not post to submit channel', { guildId: interaction.guild.id, formId: form.form_id, channelId: form.submit_channel_id, error: refused?.message ?? 'not on this server' });
            void logFeatureEvent(() => interaction.guild, 'system.permissionProblem', () => ({
                title: 'Form responses not posted',
                description: `Responses to **${escapeMarkdown(form.form_name)}** are not posted. ${notPosted}`,
                throttle: { key: `form-channel:${form.form_id}`, ms: 60 * 60 * 1000 },
            }));
        } else if (uploads.length) {
            const { url, failed } = await postUploads(channel, uploads, { limit: postLimit(interaction.guild), reply: post });
            if (failed.length) await channel.send({ content: `Could not be copied here: ${failed.join(', ')}`.slice(0, 2000), allowedMentions: { parse: [] } }).catch(() => {});
            if (url) {
                answers = linkUploads(answers, uploads, url);
                uploads = [];
                await pool.execute('UPDATE form_submissions SET submission_data = ? WHERE submission_id = ?', [JSON.stringify(answers), inserted.insertId])
                    .catch((error) => logger.warn('[Form Submit] The link to the files was not saved', { formId: form.form_id, error: error.message }));
            }
        }
    }

    // The per-submission notification is opt-outable on its own. The recipient list is NOT the
    // switch for it — that list is also where an applicant's own replies get forwarded, so
    // emptying it to stop the pings would quietly strand anyone who writes back.
    const recipients = parseRecipients(form.dm_user_ids);
    if (recipients.length > 0 && Number(form.dm_on_submit ?? 1)) {
        // Templates ride along with the notification, ranked so the ones the answers actually
        // point at come first. Resolved here, once, rather than per recipient.
        const templates = await listTemplates(interaction.guild.id, form.form_id).catch(() => []);
        const ranked = rankTemplates(templates, answers, questions);

        deliverToRecipients(interaction.client, {
            recipients,
            embeds: embedsNow(notPosted ? { name: 'Responses are not posted', value: notPosted } : null),
            components: inserted?.insertId
                ? buildReplyComponents(inserted.insertId, ranked)
                : [],
            // Files that have no post in a channel go with the DM.
            after: uploads.length ? (user) => postUploads(user, uploads) : null,
            formId: form.form_id,
            guildId: interaction.guild.id,
            submissionId: inserted?.insertId ?? null
        }).catch(e => logger.warn('[Form Submit] DM pass failed', { error: e.message }));
    } else if (uploads.length) {
        // The channel went away while they were writing, so nobody has these files. The answers are saved.
        const names = uploads.flatMap(({ files }) => files.map((f) => escapeMarkdown(f.name))).join(', ');
        await interaction.followUp({ ...EPHEMERAL, allowedMentions: { parse: [] },
            content: `Your answers are saved, but nobody received your files: ${names}. Please send them to a server admin.`.slice(0, 2000) }).catch(() => {});
    }
}

/**
 * Submit of a form started from a TICKET panel (migration 534): check, then open that panel's ticket with every
 * answer. The session is kept until the ticket is on its way, so a refusal (a Twitch channel that does not exist, an
 * open-ticket limit) never costs the applicant what they typed. Deferred first: the Twitch lookup is a web call.
 */
export async function submitTicketApplication(interaction, session, form, questions) {
    const guildId = interaction.guild.id;
    await interaction.deferUpdate();
    const [[panel]] = await pool.execute(
        'SELECT * FROM ticket_panels WHERE panel_id = ? AND guild_id = ? AND is_active = 1', [session.panel_id, guildId]);
    if (!panel || String(panel.form_id) !== String(form.form_id)) {
        await closeSession(session.session_id);
        return interaction.editReply({ content: 'Applications through this panel are closed. Ask a server admin if that seems wrong.', embeds: [], components: [] });
    }
    const stay = async (step, footer) => {
        if (step >= 0) await setStep(session, step);
        const view = renderStep({ form, questions, session, guild: interaction.guild });
        view.embeds[0].setFooter({ text: footer });
        return interaction.editReply(view);
    };
    if (Number(panel.web_twitch_required) === 1) {
        const q = twitchQuestion(questions);
        if (!q) return stay(-1, 'This application needs a question about your Twitch channel. Ask a server admin.');
        const check = await checkTwitchAnswer(sessionAnswers(session)[String(q.question_id)]);
        if (!check.ok) return stay(questions.indexOf(q), "We couldn't find that Twitch channel. Check the spelling, then Review and Submit again.");
    }
    const blocked = await openTicketLimitMessage(interaction.guild, interaction.user.id, panel);
    if (blocked) return stay(-1, blocked.slice(0, 2048));

    const answers = finalAnswers(questions, session);
    const uploads = finalUploads(questions, session);
    await interaction.editReply({ content: 'Opening your ticket…', embeds: [], components: [] });
    await closeSession(session.session_id);
    await createTicket(interaction, JSON.stringify(answers), form.form_id, panel.panel_id, uploads);
}

export { sessionAnswers, saveAnswer };
