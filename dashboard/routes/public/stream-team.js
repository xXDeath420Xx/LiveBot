import express from 'express';
import rateLimit from 'express-rate-limit';
import {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    PermissionsBitField
} from 'discord.js';
import pool from '../../../utils/db.js';
import { nextTicketNumber } from '../../../core/ticket-number.js';
import logger from '../../../utils/logger.js';
import { resolveStreamerIdentity } from '../../../utils/platforms/resolve-identity.js';
import { parseOptions } from '../../../core/form-questions.js';
import { logFeatureEvent, userLabel } from '../../../core/feature-log.js';
import { panelStaffRoleIds, splitExistingRoles } from '../../../core/ticket-rules.js';
import { requireTurnstile } from '../../../utils/turnstile.js';
import { isSuperAdmin } from '../../../utils/constants.js';
import { answerEmbeds, parseTwitchHandle } from '../../../core/ticket-answers.js';
import { privateValue } from '../../../core/private-values.js';
import { messagesOf } from '../../../core/long-text.js';

/**
 * PUBLIC Stream Team Signup API.
 *
 * Unlike the logged-in `/api/me/stream-team` router, this one is reachable
 * WITHOUT a Discord login — a Twitch streamer who isn't in our Discord can
 * still apply. Each submission still opens the SAME private "Stream Team
 * Signup" ticket the owner (panel.extra_viewer_id) reviews.
 *
 * Two flavors of submission:
 *   - LINKED: req.user is set AND is a member of the guild → the ticket is
 *     bound to their Discord id (user_id = their id, channel visible to them,
 *     they can chat in it).
 *   - ANONYMOUS: no session / not a guild member → user_id = '0' sentinel, the
 *     channel is owner-only (no per-applicant overwrite, owner reads it). We do
 *     NOT leak the channel id back to anonymous submitters.
 *
 * Anti-abuse (public endpoint that creates Discord channels = spam vector):
 *   1. HONEYPOT — a hidden `website` field; bots fill it, humans don't. Non-empty
 *      → pretend success, create nothing.
 *   2. RATE LIMIT — express-rate-limit, per source IP, 3 applications / 24h.
 *   3. TWITCH-RESOLVE GATE — the Twitch answer must resolve to a REAL channel via
 *      resolveStreamerIdentity('twitch', handle) or the request is rejected. This
 *      forces every application to correspond to an actual Twitch account and is
 *      the strongest barrier to drive-by channel-spam.
 *
 * ANY SERVER'S PAGE (migration 533, 2026-12-10). A ticket panel with a `web_slug` gets the same page at
 * /apply/<web_slug>, served by GET /page/:slug and POST /page/:slug/apply below. Its server edits the
 * questions on the Forms page and the page settings (address, open, Twitch required) in the ticket panel.
 * While `web_open` is 0 the page says it is not open yet and refuses submissions; the server's admins
 * (Manage Server, the panel's extra viewer, or a super admin) still see the questions, as a preview.
 * The Twitch gate (3. above) applies to that page only when `web_twitch_required` is 1; otherwise a
 * blank Twitch answer is fine and a given one must still resolve. /stream-team behaves exactly as before.
 *
 * Mounted BEFORE the global apiCheckAuth in routes/api/index.js so it stays
 * public; uses `if (req.user)` for optional auth (passport populates req.user
 * on any route when a session exists).
 */
const router = express.Router();

const GUILD_ID = privateValue('streamTeamServer', '');   // the server of /stream-team; without one it has no panel
const PANEL_NAME = 'Stream Team Signup';

// Per-IP rate limiter: 3 applications per 24h. Public channel-creating endpoint.
const applyLimiter = rateLimit({
    windowMs: 24 * 60 * 60 * 1000,
    max: 3,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.ip,
    message: { error: 'Too many applications from your network today — try again tomorrow.' }
});

/**
 * Resolve the active Stream Team Signup panel + its form questions.
 * Returns { panel, questions } or null if the panel doesn't exist / inactive.
 */
async function resolvePanel() {
    const [panels] = await pool.execute(
        "SELECT * FROM ticket_panels WHERE guild_id = ? AND panel_name = ? AND is_active = 1",
        [GUILD_ID, PANEL_NAME]
    );
    if (panels.length === 0) return null;
    const panel = panels[0];

    return { panel, questions: await loadQuestions(panel.form_id) };
}

// Ordered and shaped exactly like the Discord side reads it, so the web form and the modal
// ask the same questions in the same order with the same choices.
async function loadQuestions(formId) {
    if (!formId) return [];
    const [questions] = await pool.execute(
        `SELECT * FROM ticket_form_questions WHERE form_id = ?
          ORDER BY question_order ASC, question_id ASC`,
        [formId]
    );
    return questions;
}

/** Longest answer kept (characters); the page itself stops paragraphs at 1000. */
const MAX_ANSWER = 4000;

/** A page address: 3-40 lowercase letters, digits and dashes, not starting or ending with a dash. */
export const WEB_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

/** The active panel whose page lives at /apply/<slug>, with its questions, or null. */
async function resolvePagePanel(slug) {
    const s = String(slug || '').toLowerCase();
    if (!WEB_SLUG_RE.test(s)) return null;
    const [panels] = await pool.execute(
        'SELECT * FROM ticket_panels WHERE web_slug = ? AND is_active = 1', [s]);
    if (panels.length === 0) return null;
    return { panel: panels[0], questions: await loadQuestions(panels[0].form_id) };
}

/** Title, description and server name for the page's <head> (link previews), or null. */
export async function pageMeta(slug) {
    const resolved = await resolvePagePanel(slug).catch(() => null);
    if (!resolved) return null;
    const { panel } = resolved;
    const guildName = global.botManager?.getClientForGuild(panel.guild_id)?.guilds.cache.get(panel.guild_id)?.name || '';
    const intro = String(panel.embed_description || '').replace(/\s+/g, ' ').trim();
    return {
        title: panel.embed_title || panel.panel_name,
        description: (intro.length > 200 ? intro.slice(0, 197) + '…' : intro) || null,
        guildName
    };
}

/** May this visitor see a closed page's questions? Its server's admins, the panel's viewer, a super admin. */
export function canPreview(user, panel) {
    if (!user?.id || !panel) return false;
    if (isSuperAdmin(user.id)) return true;
    if (panel.extra_viewer_id && String(panel.extra_viewer_id) === String(user.id)) return true;
    const g = Array.isArray(user.guilds) ? user.guilds.find(x => x.id === panel.guild_id) : null;
    if (!g) return false;
    try { return new PermissionsBitField(BigInt(g.permissions)).has(PermissionsBitField.Flags.ManageGuild); } catch { return false; }
}

function publicQuestions(questions) {
    return questions.map(q => ({
        question_id: q.question_id,
        question_text: q.question_text,
        question_type: q.question_type,
        question_options: parseOptions(q.question_options),
        is_required: Number(q.is_required) ? 1 : 0
    }));
}

// GET /panel (PUBLIC) → panel existence + the 3 questions + loggedIn flag.
router.get('/panel', async (req, res) => {
    try {
        const resolved = await resolvePanel();
        if (!resolved) {
            return res.json({ exists: false, loggedIn: !!req.user });
        }
        const { questions } = resolved;
        res.json({
            exists: true,
            questions: publicQuestions(questions),
            loggedIn: !!req.user
        });
    } catch (error) {
        logger.error('[API /public/stream-team GET /panel] Error', { error: error.message });
        res.status(500).json({ error: 'Failed to load the stream team signup form.' });
    }
});

// POST /apply (PUBLIC, rate-limited, Turnstile when TURNSTILE_SECRET_KEY is set) → create the ticket (linked or anonymous).
router.post('/apply', applyLimiter, requireTurnstile, async (req, res) => {
    try {
        const body = (req.body && typeof req.body === 'object') ? req.body : {};

        // a. HONEYPOT — bots fill the hidden `website` field. Pretend success.
        if (typeof body.website === 'string' && body.website.trim() !== '') {
            logger.warn('[Stream Team] Honeypot tripped — silently dropping application', { ip: req.ip });
            return res.json({ ok: true });
        }

        // c. Resolve panel + questions.
        const resolved = await resolvePanel();
        if (!resolved) {
            return res.status(400).json({ error: 'The Stream Team Signup form is not available right now.' });
        }
        await openApplication(req, res, { ...resolved, guildId: GUILD_ID, twitchRequired: true, legacy: true });
    } catch (error) {
        logger.error('[API /public/stream-team POST /apply] Error', { error: error.message });
        res.status(500).json({ error: 'An error occurred while submitting your application.' });
    }
});

// GET /page/:slug (PUBLIC) → a server's application page: title, whether it is open, and its questions
// (to everyone while open; while closed only to the server's admins, as a preview).
router.get('/page/:slug', async (req, res) => {
    try {
        const resolved = await resolvePagePanel(req.params.slug);
        if (!resolved) return res.status(404).json({ exists: false, loggedIn: !!req.user });
        const { panel, questions } = resolved;
        const open = Number(panel.web_open) === 1;
        const preview = !open && canPreview(req.user, panel);
        const client = global.botManager?.getClientForGuild(panel.guild_id);
        const guildName = client?.guilds.cache.get(panel.guild_id)?.name || '';
        res.json({
            exists: true,
            open,
            preview,
            title: panel.embed_title || panel.panel_name,
            intro: panel.embed_description || '',
            guildName,
            twitchRequired: Number(panel.web_twitch_required) === 1,
            questions: (open || preview) ? publicQuestions(questions) : [],
            loggedIn: !!req.user
        });
    } catch (error) {
        logger.error('[API /public/stream-team GET /page] Error', { error: error.message });
        res.status(500).json({ error: 'Failed to load the application form.' });
    }
});

// POST /page/:slug/apply (PUBLIC, same limits as /apply) → the same private ticket, in that panel's server.
router.post('/page/:slug/apply', applyLimiter, requireTurnstile, async (req, res) => {
    try {
        const body = (req.body && typeof req.body === 'object') ? req.body : {};
        if (typeof body.website === 'string' && body.website.trim() !== '') {
            logger.warn('[Team Apply] Honeypot tripped — silently dropping application', { ip: req.ip });
            return res.json({ ok: true });
        }
        const resolved = await resolvePagePanel(req.params.slug);
        if (!resolved) return res.status(404).json({ error: 'This application form does not exist.' });
        if (Number(resolved.panel.web_open) !== 1) {
            return res.status(403).json({ error: 'Applications are not open yet.' });
        }
        await openApplication(req, res, {
            ...resolved,
            guildId: resolved.panel.guild_id,
            twitchRequired: Number(resolved.panel.web_twitch_required) === 1,
            legacy: false
        });
    } catch (error) {
        logger.error('[API /public/stream-team POST /page/apply] Error', { error: error.message });
        res.status(500).json({ error: 'An error occurred while submitting your application.' });
    }
});

/**
 * Check the answers and open the private ticket. Shared by /stream-team (legacy: Twitch always required,
 * "Stream Team" wording) and every /apply/<slug> page (the panel's own wording, Twitch as the panel says).
 */
export async function openApplication(req, res, { panel, questions, guildId, twitchRequired, legacy }) {
        const body = (req.body && typeof req.body === 'object') ? req.body : {};
        const answers = (body.answers && typeof body.answers === 'object') ? body.answers : {};
        const notFound = legacy
            ? "We couldn't find that Twitch channel — double-check the URL."
            : "We couldn't find that Twitch channel. Check the link, or leave it blank if you don't stream yet.";

        // b. Find + validate the Twitch answer (the question whose TEXT mentions Twitch).
        const twitchQ = questions.find(q => /twitch/i.test(q.question_text || ''));
        const twitchRaw = twitchQ ? answers[twitchQ.question_id] : '';
        const twitchGiven = typeof twitchRaw === 'string' && twitchRaw.trim() !== '';
        let canonicalHandle = '';
        if (twitchRequired || twitchGiven) {
            const twitchHandle = twitchQ ? parseTwitchHandle(twitchRaw) : '';
            if (!twitchHandle) {
                return res.status(400).json({ error: notFound });
            }
            let identity = null;
            try {
                identity = await resolveStreamerIdentity('twitch', twitchHandle);
            } catch (e) {
                identity = null;
            }
            if (!identity || !identity.platformUserId) {
                return res.status(400).json({ error: notFound });
            }
            // Use the canonical login for the channel name.
            canonicalHandle = identity.canonicalUsername || twitchHandle;
        }

        // Get the client for this guild + fetch the guild.
        const client = global.botManager?.getClientForGuild(guildId);
        if (!client) {
            return res.status(503).json({ error: 'The bot is not available right now. Try again shortly.' });
        }
        const guild = await client.guilds.fetch(guildId).catch(() => null);
        if (!guild) {
            return res.status(503).json({ error: 'The bot is not available right now. Try again shortly.' });
        }

        // d. Build form_responses keyed by QUESTION TEXT (mirror ticket_create.js).
        const responses = {};
        for (const q of questions) {
            const raw = answers[q.question_id];
            // A checkbox question answers with a list; everything else with a string.
            const text = Array.isArray(raw)
                ? raw.map(v => String(v).trim()).filter(Boolean).join(', ')
                : (typeof raw === 'string' ? raw.trim().slice(0, MAX_ANSWER) : '');
            if (!text && Number(q.is_required)) {
                return res.status(400).json({ error: `Please answer: ${q.question_text}` });
            }
            responses[q.question_text] = text;
        }
        // Append optional Discord username if the applicant provided one.
        if (typeof body.discord_username === 'string' && body.discord_username.trim()) {
            responses['Discord username'] = body.discord_username.trim().substring(0, 200);
        }
        const formResponses = JSON.stringify(responses);

        // e. Decide opener — LINKED only if logged in AND a member of the guild.
        let openerId = null;
        if (req.user?.id) {
            const member = await guild.members.fetch(req.user.id).catch(() => null);
            if (member) openerId = req.user.id;
        }

        // f. One-open-ticket guard ONLY for linked applicants (rate-limit covers anon).
        if (openerId) {
            const [existingTickets] = await pool.execute(
                "SELECT channel_id FROM tickets WHERE guild_id = ? AND panel_id = ? AND user_id = ? AND status != 'closed'",
                [guildId, panel.panel_id, openerId]
            );
            if (existingTickets.length > 0) {
                return res.status(409).json({
                    error: 'You already have an open application.',
                    channelId: existingTickets[0].channel_id
                });
            }
        }

        // g. Build permission overwrites. Always: deny @everyone, allow owner.
        //    Linked: also allow the applicant.
        const permissionOverwrites = [
            { id: guild.id, deny: [PermissionsBitField.Flags.ViewChannel] }
        ];
        if (panel.extra_viewer_id) {
            permissionOverwrites.push({
                id: panel.extra_viewer_id,
                allow: [
                    PermissionsBitField.Flags.ViewChannel,
                    PermissionsBitField.Flags.SendMessages,
                    PermissionsBitField.Flags.ReadMessageHistory
                ]
            });
        }
        // Every staff role of the panel (support_role_id + support_role_ids, migration 514) that the server
        // still has; support_role_id is '' (empty) for this panel, so usually none.
        const { kept: staffRoleIds, dropped } = splitExistingRoles(panelStaffRoleIds(panel), guild);
        if (dropped.length) logger.warn(`[stream-team] support role(s) no longer in the server, skipped: ${dropped.join(', ')}`, { guildId, category: 'tickets' });
        for (const roleId of staffRoleIds) {
            permissionOverwrites.push({
                id: roleId,
                type: 0, // role
                allow: [
                    PermissionsBitField.Flags.ViewChannel,
                    PermissionsBitField.Flags.SendMessages,
                    PermissionsBitField.Flags.ReadMessageHistory
                ]
            });
        }
        if (openerId) {
            permissionOverwrites.push({
                id: openerId,
                allow: [
                    PermissionsBitField.Flags.ViewChannel,
                    PermissionsBitField.Flags.SendMessages,
                    PermissionsBitField.Flags.ReadMessageHistory
                ]
            });
        }

        const who = canonicalHandle || (legacy ? '' : (responses['Discord username'] || req.user?.username || ''));
        const channelName = `${legacy ? 'streamteam' : 'apply'}-${(who || 'applicant')}`
            .toLowerCase()
            .replace(/[^a-z0-9]/g, '-')
            .substring(0, 100);

        const channel = await guild.channels.create({
            name: channelName,
            type: 0,
            parent: panel.ticket_category_id,
            permissionOverwrites
        });

        // h. INSERT into tickets — user_id = openerId || '0' (varchar NOT NULL sentinel).
        // The server's next ticket number (core/ticket-number.js, H-661), shown in place of the database id.
        const ticketNumber = await nextTicketNumber(guildId);
        const [result] = await pool.execute(
            "INSERT INTO tickets (guild_id, ticket_number, panel_id, user_id, channel_id, status, form_id, form_responses) VALUES (?, ?, ?, ?, ?, 'open', ?, ?)",
            [guildId, ticketNumber, panel.panel_id, openerId || '0', channel.id, panel.form_id, formResponses]
        );
        const ticketId = result.insertId;

        // i. Welcome embed + form responses + close button.
        const embed = new EmbedBuilder()
            .setColor('#9146FF')
            .setTitle(legacy ? 'Stream Team Application' : String(panel.embed_title || `${panel.panel_name} application`).slice(0, 256))
            .setDescription(
                openerId
                    ? `New application from <@${openerId}>. A staff member will review it shortly.`
                    : 'New application submitted via the website. A staff member will review it shortly.'
            )
            .setTimestamp();

        if (!openerId) {
            embed.addFields({ name: 'Source', value: 'Submitted via the website — not linked to a Discord account.' });
        }
        const [embeds, ...more] = messagesOf(answerEmbeds(embed, responses, () => new EmbedBuilder().setColor('#9146FF')));

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`ticket_close_${ticketId}`)
                .setLabel('Close Ticket')
                .setStyle(ButtonStyle.Danger)
                .setEmoji('🔒')
        );

        // Content pings the owner; if linked, also pings the applicant.
        let messageContent = panel.extra_viewer_id ? `<@${panel.extra_viewer_id}>` : '';
        if (openerId) messageContent += ` <@${openerId}>`;
        messageContent = messageContent.trim() || undefined;

        await channel.send({
            content: messageContent,
            embeds,
            components: [row]
        });
        for (const part of more) await channel.send({ embeds: part, allowedMentions: { parse: [] } });

        logger.info(`${legacy ? 'Stream Team' : 'Website'} application ticket #${ticketId} created (${openerId ? 'linked:' + openerId : 'anonymous'}) for twitch:${canonicalHandle || 'none'}`, { guildId, category: 'tickets' });

        void logFeatureEvent(() => (guild), 'tickets.opened', () => ({
            title: '🎫 Ticket Opened',
            fields: [
                ['Opened By', openerId ? userLabel(openerId) : 'Website (anonymous)'], ['Ticket', `<#${channel.id}> (#${ticketNumber})`],
                ['Panel', panel.panel_name || 'Stream Team'], ['Twitch', canonicalHandle || 'not given'], ['Source', 'Website application'],
            ],
            url: `https://discord.com/channels/${guildId}/${channel.id}`,
            avoidChannelIds: [panel.alert_channel_id],
        }));

        // Alert embed → panel.alert_channel_id (mirror ticket_create.js).
        if (panel.alert_channel_id) {
            try {
                const alertChannel = await guild.channels.fetch(panel.alert_channel_id).catch(() => null);
                if (alertChannel) {
                    const alertEmbed = new EmbedBuilder()
                        .setColor('#2ECC71')
                        .setTitle(legacy ? '🎫 New Stream Team Application' : `🎫 New application: ${panel.panel_name}`.slice(0, 256))
                        .setDescription(`**${channelName}** (ticket #${ticketNumber}) has been opened.`)
                        .addFields(
                            { name: '📨 Opened By', value: openerId ? `<@${openerId}>` : 'Website (anonymous)', inline: true },
                            { name: '📋 Panel', value: panel.panel_name || 'Default', inline: true },
                            { name: '📌 Channel', value: `<#${channel.id}>`, inline: true }
                        )
                        .setFooter({ text: `Ticket #${ticketNumber}` })
                        .setTimestamp();

                    const joinRow = new ActionRowBuilder().addComponents(
                        new ButtonBuilder()
                            .setStyle(ButtonStyle.Link)
                            .setLabel('Join Ticket')
                            .setEmoji('➕')
                            .setURL(`https://discord.com/channels/${guildId}/${channel.id}`)
                    );

                    await alertChannel.send({ embeds: [alertEmbed], components: [joinRow] });
                }
            } catch (alertErr) {
                logger.warn('[Stream Team Alert] Failed to send alert', { error: alertErr.message, guildId });
            }
        }

        // j. Respond. Do NOT leak the channel id to anonymous submitters.
        res.json({ ok: true, linked: !!openerId });
}

export default router;
