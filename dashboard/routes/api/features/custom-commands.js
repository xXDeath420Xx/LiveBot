/**
 * Custom commands API — `/api/guilds/:guildId/custom-commands/*`
 *
 * Already gated by `apiCheckGuildAdmin` at the parent router, so every caller has at
 * least Manage Guild on this guild.
 *
 * Custom commands are invoked from chat with any of the guild's prefixes (`!rules`),
 * handled by core/custom-command-handler.js via the universal command bridge. The rules and the
 * writes are core/custom-commands.js save(), which /cc and /manage commands use too.
 *
 * Writes re-check the caller's LIVE permission (liveConfigAccess), and every save returns
 * `warnings` from validateTemplate (unknown variables, bad API URLs) — a warning never blocks a
 * save, because text like "{this}" can be intended. POST /preview renders a response as the
 * admin with its API calls really made, through the same SSRF guard and rate limits as chat.
 */
import express from 'express';
import pool from '../../../../utils/db.js';
import logger from '../../../../utils/logger.js';
import { previewCustomResponse } from '../../../../core/custom-command-handler.js';
import * as cc from '../../../../core/custom-commands.js';
import {
    TEMPLATE_VARIABLES, ALIAS_VARIABLES, MAX_API_CALLS, API_OUTPUT_MAX, RATE_LIMITS,
    MAX_DB_OPS, DB_KEY_MAX, DB_VALUE_MAX, DB_INCR_MAX, DB_USER_KEYS, DB_SERVER_KEYS,
} from '../../../../core/custom-command-vars.js';
import { liveConfigAccess } from '../../../../core/protection-exempt.js';
import { TEMPLATES, getTemplate, templateCategories } from '../../../../core/custom-command-templates.js';

const router = express.Router({ mergeParams: true });

const MAX_RESPONSE = cc.RESPONSE_MAX;

/** Writes need the caller to still be allowed to configure the bot right now, not just at login. */
async function mayWrite(req, res) {
    if (req.isSuperAdmin) return true;
    const access = await liveConfigAccess(req.guildObject, req.user.id).catch(() => ({ ok: false }));
    if (!access.ok) { res.status(403).json({ error: "You no longer have permission to change this server's settings." }); return false; }
    return true;
}

/** What the dashboard shows next to the editor: every variable, the alias forms and the limits. */
const REFERENCE = Object.freeze({
    variables: TEMPLATE_VARIABLES,
    aliases: ALIAS_VARIABLES,
    limits: { maxApiCalls: MAX_API_CALLS, apiOutputMax: API_OUTPUT_MAX, timeoutSeconds: 5, ...RATE_LIMITS },
    storage: {
        maxOps: MAX_DB_OPS, keyMax: DB_KEY_MAX, valueMax: DB_VALUE_MAX, incrMax: DB_INCR_MAX,
        userKeys: DB_USER_KEYS, serverKeys: DB_SERVER_KEYS, retainDays: 400,
    },
});

/** The live server, for checking roles and channels; null while the bot is not connected to it. */
function liveGuild(req) {
    const { guildId } = req.params;
    return global.botManager?.getClientForGuild?.(guildId)?.guilds.cache.get(guildId) || req.guildObject || null;
}

/** What the page sent, checked and saved by the shared rules. The page sends the whole form, so a missing list is an empty one. */
function saveFrom(req, body, current = null) {
    return cc.save(req.params.guildId, {
        ...body, required_roles: body?.required_roles ?? [], allowed_channels: body?.allowed_channels ?? [],
    }, { guild: liveGuild(req), current, by: req.user.id });
}

function sendSaved(res, result) {
    if (result.error) return res.status(result.taken ? 409 : 400).json({ error: result.error });
    return res.json({
        success: true, command_name: result.name, required_roles: result.required_roles,
        allowed_channels: result.allowed_channels, warnings: result.warnings,
    });
}

// ── Templates ────────────────────────────────────────────────────────────────

router.get('/templates', (_req, res) => {
    res.json({
        success: true,
        templates: TEMPLATES,
        categories: templateCategories(),
        variables: TEMPLATE_VARIABLES,
    });
});

// ── Variables, validation and the Test button ───────────────────────────────

router.get('/reference', (_req, res) => res.json({ success: true, ...REFERENCE }));

router.post('/validate', (req, res) => {
    const response = String(req.body?.response ?? '').slice(0, 4000);
    res.json({ success: true, ...cc.checkResponse(response) });
});

router.post('/preview', async (req, res) => {
    const guild = req.guildObject;
    const response = String(req.body?.response ?? '');
    if (!response.trim()) return res.status(400).json({ error: 'Write a response to test first.' });
    if (response.length > MAX_RESPONSE) return res.status(400).json({ error: `Response must be under ${MAX_RESPONSE} characters.` });
    if (!guild) return res.status(503).json({ error: 'The bot is not connected to this server right now.' });
    try {
        const { warnings } = cc.checkResponse(response);
        const { content, calls } = await previewCustomResponse(guild, req.user, response, String(req.body?.args ?? '').slice(0, 500));
        res.json({
            success: true,
            output: content,
            warnings,
            calls: calls.map(c => ({ url: c.url.slice(0, 300), ok: c.ok, error: c.error || null, cached: !!c.cached, local: !!c.local })),
        });
    } catch (error) {
        logger.error('[API CustomCmd] preview failed:', { error: error.message, guildId: guild.id });
        res.status(500).json({ error: 'Could not render a preview.' });
    }
});

/** Create a command from a template. The admin edits it afterwards. */
router.post('/templates/:templateId', async (req, res) => {
    try {
        const template = getTemplate(req.params.templateId);
        if (!template) return res.status(404).json({ error: 'Unknown template.' });

        // Allow overriding the name so two templates can coexist.
        const command_name = String(req.body?.command_name || template.command_name).toLowerCase().trim();
        const payload = {
            command_name,
            action_type: template.action_type,
            response: template.response,
            action_content: req.body?.action_content ?? template.action_content ?? null,
        };

        // A role template can't be saved until a role is chosen, so the caller must supply one.
        const result = await saveFrom(req, payload);
        if (result.error) return sendSaved(res, result);
        res.json({ success: true, command_name: result.name });
    } catch (error) {
        logger.error('[API CustomCmd] template apply failed:', { error: error.message });
        res.status(500).json({ error: 'Failed to create command from template.' });
    }
});

// ── CRUD ─────────────────────────────────────────────────────────────────────

router.get('/', async (req, res) => {
    try {
        // SELECT * so use_count / last_used_at (migration 425) come through once they exist.
        const [rows] = await pool.execute(
            'SELECT * FROM custom_commands WHERE guild_id = ? ORDER BY command_name',
            [req.params.guildId]);
        res.json({
            success: true,
            commands: rows.map(r => ({
                ...r,
                required_roles: r.required_roles ? JSON.parse(r.required_roles) : [],
                allowed_channels: r.allowed_channels ? JSON.parse(r.allowed_channels) : [],
            })),
            variables: TEMPLATE_VARIABLES,
        });
    } catch (error) {
        logger.error('[API CustomCmd] list failed:', { error: error.message });
        res.status(500).json({ error: 'Failed to list custom commands.' });
    }
});

router.post('/', async (req, res) => {
    try {
        if (!(await mayWrite(req, res))) return;
        sendSaved(res, await saveFrom(req, req.body));
    } catch (error) {
        logger.error('[API CustomCmd] create failed:', { error: error.message });
        res.status(500).json({ error: 'Failed to create custom command.' });
    }
});

router.put('/:id', async (req, res) => {
    try {
        const { guildId, id } = req.params;
        if (!(await mayWrite(req, res))) return;
        const [[current]] = await pool.execute(
            'SELECT * FROM custom_commands WHERE id = ? AND guild_id = ?', [id, guildId]);
        if (!current) return res.status(404).json({ error: 'Command not found.' });
        sendSaved(res, await saveFrom(req, req.body, current));
    } catch (error) {
        logger.error('[API CustomCmd] update failed:', { error: error.message });
        res.status(500).json({ error: 'Failed to update custom command.' });
    }
});

router.delete('/:id', async (req, res) => {
    try {
        const { guildId, id } = req.params;
        if (!(await mayWrite(req, res))) return;
        const [[current]] = await pool.execute(
            'SELECT command_name FROM custom_commands WHERE id = ? AND guild_id = ?', [id, guildId]);
        if (!current) return res.status(404).json({ error: 'Command not found.' });

        await cc.remove(guildId, current.command_name);
        res.json({ success: true });
    } catch (error) {
        logger.error('[API CustomCmd] delete failed:', { error: error.message });
        res.status(500).json({ error: 'Failed to delete custom command.' });
    }
});

export default router;
