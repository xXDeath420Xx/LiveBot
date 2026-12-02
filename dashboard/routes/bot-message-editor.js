/**
 * Messages page routes: find a message the bot posted (by channel or by pasted link), load it for the editor, save an edit.
 *
 *   GET  /manage/:guildId/bot-messages/channel/:channelId[?before=<id>]   the bot's own recent messages in a channel
 *   GET  /manage/:guildId/bot-messages/find?link=<message link>           one message from a pasted link
 *   GET  /manage/:guildId/bot-messages/message/:channelId/:messageId      one message for the editor
 *   POST /manage/:guildId/bot-messages/message/:channelId/:messageId/edit { content, embeds }
 *
 * Every route runs behind checkAuth + checkGuildAdmin (the server's Manage Server / bot-manager check, so
 * req.guildObject is THIS server) and the global CSRF check for POST. Everything else is core/bot-message-editor.js:
 * the message must be in this server and posted by this server's own bot (which may be a custom bot).
 */
import logger from '../../utils/logger.js';
import {
    resolveMessageLink, listChannelMessages, loadEditorView, editBotMessage, createEditLimiter,
} from '../../core/bot-message-editor.js';

const noStore = (res) => res.set('Cache-Control', 'private, no-store');
const send = (res, r) => {
    noStore(res);
    if (r.ok) return res.json(r);
    const { status = 500, ...body } = r;
    return res.status(status).json(body);
};

/** The line the server's log gets: who edited which message, and whether the text, the embeds or both changed. */
async function defaultLogEdit({ guild, user, channelId, messageId, changed }) {
    const { logFeatureEvent, userLabel } = await import('../../core/feature-log.js');
    const what = [changed.text && 'text', changed.embeds && 'embeds'].filter(Boolean).join(' and ') || 'nothing (saved unchanged)';
    // Lazy form (core/feature-log.js): building the entry can never throw into the edit.
    await logFeatureEvent(() => guild, 'http.settingsChanged', () => ({
        title: 'Bot message edited from the dashboard',
        description: `Edited from the dashboard by ${userLabel(user)}`,
        fields: [
            ['Message', `https://discord.com/channels/${guild.id}/${channelId}/${messageId}`, false],
            ['Channel', `<#${channelId}>`],
            ['Changed', what],
            ['Where', 'Web dashboard'],
        ],
    }));
}

async function defaultMarkEdited(guildId, messageId, userId) {
    const { markEditedByMessage } = await import('../../core/bot-messages.js');
    await markEditedByMessage(guildId, messageId, userId);
}

/**
 * @param {import('express').Express} app
 * @param {{ checkAuth: Function, checkGuildAdmin: Function, limiter?: object, logEdit?: Function, markEdited?: Function, classify?: Function }} deps
 */
export function registerBotMessageEditorRoutes(app, { checkAuth, checkGuildAdmin, limiter = createEditLimiter(), logEdit = defaultLogEdit, markEdited = defaultMarkEdited, classify } = {}) {
    const base = '/manage/:guildId/bot-messages';
    const extra = classify ? { classify } : {};

    app.get(`${base}/channel/:channelId`, checkAuth, checkGuildAdmin, async (req, res) => {
        try {
            send(res, await listChannelMessages({ guild: req.guildObject, channelId: req.params.channelId, before: req.query.before || null, ...extra }));
        } catch (err) {
            logger.warn(`[bot-messages list] ${err.message}`);
            send(res, { ok: false, status: 500, error: 'Could not read that channel. Try again in a moment.' });
        }
    });

    app.get(`${base}/find`, checkAuth, checkGuildAdmin, async (req, res) => {
        try {
            const link = resolveMessageLink(req.query.link, req.params.guildId);
            if (!link.ok) return send(res, { ok: false, status: 400, error: link.error });
            send(res, await loadEditorView({ guild: req.guildObject, channelId: link.channelId, messageId: link.messageId, ...extra }));
        } catch (err) {
            logger.warn(`[bot-messages find] ${err.message}`);
            send(res, { ok: false, status: 500, error: 'Could not look that message up. Try again in a moment.' });
        }
    });

    app.get(`${base}/message/:channelId/:messageId`, checkAuth, checkGuildAdmin, async (req, res) => {
        try {
            send(res, await loadEditorView({ guild: req.guildObject, channelId: req.params.channelId, messageId: req.params.messageId, ...extra }));
        } catch (err) {
            logger.warn(`[bot-messages load] ${err.message}`);
            send(res, { ok: false, status: 500, error: 'Could not load that message. Try again in a moment.' });
        }
    });

    app.post(`${base}/message/:channelId/:messageId/edit`, checkAuth, checkGuildAdmin, async (req, res) => {
        try {
            const { channelId, messageId } = req.params;
            const guild = req.guildObject;
            const r = await editBotMessage({ guild, channelId, messageId, input: req.body, userId: req.user.id, limiter, ...extra });
            if (!r.ok && r.status === 429 && r.retryAfterMs) res.set('Retry-After', String(Math.max(1, Math.ceil(r.retryAfterMs / 1000))));
            if (r.ok) {
                // The edit is done; neither the log line nor the registry mark may turn it into an error.
                await Promise.allSettled([
                    Promise.resolve().then(() => logEdit({ guild, user: req.user, channelId, messageId, changed: r.changed })),
                    Promise.resolve().then(() => markEdited(guild.id, messageId, req.user.id)),
                ]).then(results => results.forEach(x => { if (x.status === 'rejected') logger.debug(`[bot-messages edit] follow-up failed: ${x.reason?.message}`); }));
            }
            send(res, r);
        } catch (err) {
            logger.warn(`[bot-messages edit] ${err.message}`);
            send(res, { ok: false, status: 500, error: 'Could not save the edit. Try again in a moment.' });
        }
    });
}

export default registerBotMessageEditorRoutes;
