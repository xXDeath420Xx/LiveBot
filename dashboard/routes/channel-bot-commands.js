/*
 * Channel bot commands of the Kick Defender pages (/kick/channel/:channelId/commands, dashboard/routes/kick-channel.js), and the
 * keyword replies those pages share with Studio Web > Commands (dashboard/routes/studio-web-basics.js): the same code against the same
 * tables (tokes_channel_commands, tokes_custom_commands, tokes_auto_responders), keyed by the tokes_channels row the caller resolved
 * as the user's own.
 *
 *   commandsPageData(pool, channelRowId)   the page's data: channel, built-in commands (as the bot treats them here), custom commands
 *   mountChannelCommandRoutes(router, { base, guard, resolve, createdBy, label })
 *       base      e.g. '/kick/api/channel' → routes under `${base}/:channelId/…`
 *       guard     the session check (requireKickAuth, or the stream bot's needApi)
 *       resolve   async (req) → { id } (the tokes_channels row) or null when the channel is not the user's
 *       createdBy (req) → name stored with new commands and responders
 *   Routes: POST commands/:commandKey/toggle, PUT commands/:commandKey, POST custom, PUT custom/:cmdId, DELETE custom/:cmdId,
 *           and those of mountResponderRoutes.
 *   mountResponderRoutes(router, { base, guard, resolve, createdBy, label, db, changed })   GET|POST responders, PUT|DELETE responders/:id, PUT phrase-lists
 *       changed   async (req, { id … }, { action, target, before, after }), told after every change (Studio Web's activity log)
 */
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { invalidateChannelCache, getAvailableCommands } from '../../services/certifried-bot/command-registry.js';
import { saveBuiltin } from '../../services/certifried-bot/command-edit.js';
import { builtinList } from '../../services/certifried-bot/command-state.js';
import { defaultByKey } from '../../core/stream-bot/channel-basics/defaults.js';
import { clearAutoResponderCache, cleanRule, cleanPhraseLists } from '../../services/certifried-bot/auto-responder.js';
import {
    validateCommandName, validateCommandResponse, validateCooldown,
    validateAliases, validateBoolean
} from '../../utils/input-validation.js';

const AR_MATCH_TYPES = ['contains', 'exact', 'starts', 'word', 'groups'];

/** Wave B phrase groups: the rule a responder save carries (null when it has none). 'groups' needs an all-of or any-of phrase. */
export function responderRule(body, matchType) {
    const v = cleanRule(body?.rule);
    if (v.errors.length) return { error: v.errors[0] };
    const empty = !v.value.all.length && !v.value.any.length && !v.value.none.length;
    if (matchType === 'groups' && !v.value.all.length && !v.value.any.length) return { error: 'A phrase group needs at least one phrase under "All of these" or "Any of these".' };
    return { value: empty ? null : JSON.stringify(v.value) };
}

/** Built-in commands offered on the page. */
export const BUILTIN_COMMANDS_SQL =
    // The !cfx commands belonged to CertiFried Tycoon, which has closed: they only answer with where the
    // game went (services/certifried-bot/commands/cfx.js), so they are not offered as commands here.
    "SELECT command_key, default_aliases, description, category, cooldown_default, mod_only, broadcaster_only FROM tokes_global_command_config WHERE is_enabled = 1 AND command_key NOT IN ('cfx', 'cfxdaily', 'cfxmarket', 'cfxleaderboard', 'cfxsell') ORDER BY category, command_key";

export async function commandsPageData(db, channelRowId) {
    const [[channel]] = await db.execute('SELECT id, channel_id, channel_name, platform, features_enabled FROM tokes_channels WHERE id = ?', [channelRowId]);
    const [commands] = await db.execute(BUILTIN_COMMANDS_SQL);
    const [rows] = await db.execute('SELECT * FROM tokes_channel_commands WHERE channel_id = ?', [channelRowId]);
    const [customCommands] = await db.execute(
        'SELECT id, command_name, response, cooldown, mod_only, broadcaster_only, is_enabled, use_count, created_by FROM tokes_custom_commands WHERE channel_id = ? ORDER BY command_name', [channelRowId]);
    return { channel, commands: builtinList(commands, rows, channel?.features_enabled), customCommands };
}

/** Who may use a command, when the page sent it: { columns } to write (empty when it did not), or { error }. */
function limitColumns(body) {
    const columns = {};
    for (const k of ['mod_only', 'broadcaster_only']) {
        if (body?.[k] === undefined) continue;
        const v = validateBoolean(body[k], false);
        if (!v.valid) return { error: v.error };
        columns[k] = v.value ? 1 : 0;
    }
    return { columns };
}

/** What saving a built-in command changes: only what was sent. An emptied reply or cooldown goes back to the command's own. */
export function builtinColumns(key, body = {}) {
    const limits = limitColumns(body);
    if (limits.error) return limits;
    const columns = { ...limits.columns };
    if (body.custom_aliases !== undefined) {
        const v = validateAliases(body.custom_aliases);
        if (!v.valid) return { error: v.error };
        // A ready-made command answers only to its own list once it has one, so an empty list is a choice there too.
        columns.custom_aliases = v.value.length || defaultByKey(key) ? JSON.stringify(v.value) : null;
    }
    if (body.custom_response !== undefined) {
        const text = String(body.custom_response ?? '').trim();
        const v = text ? validateCommandResponse(text) : { valid: true, value: null };
        if (!v.valid) return { error: v.error };
        columns.custom_response = v.value;
    }
    if (body.cooldown_override !== undefined) {
        const v = body.cooldown_override === null || body.cooldown_override === '' ? { valid: true, value: null } : validateCooldown(body.cooldown_override);
        if (!v.valid) return { error: v.error };
        columns.cooldown_override = v.value;
    }
    return { columns };
}

export function mountChannelCommandRoutes(router, { base, guard, resolve, createdBy = () => 'owner', label = '[Channel commands]', also = async () => [] }) {
    /** Said with a save: what else answers the command's words in chat (also: (req, names) => sentences). Nothing while it is off. */
    const sameWord = async (req, o, { key = null, name = null }) => {
        const c = key ? (await getAvailableCommands(o.id)).find((x) => x.commandKey === key) : { key: name, aliases: [] };
        return c ? also(req, [c.key, ...(c.aliases || [])]) : [];
    };
    const { owned, fail } = helpers(resolve, label);

    // ── built-in commands: on/off, and aliases / cooldown / reply / who can use it (only what the page sends is changed) ──
    router.post(`${base}/:channelId/commands/:commandKey/toggle`, guard, async (req, res) => {
        try {
            const o = await owned(req, res); if (!o) return;
            const enabled = req.body.enabled ? 1 : 0;
            await saveBuiltin(pool, o.id, req.params.commandKey, { is_enabled: enabled });
            res.json({ success: true, enabled: !!enabled, also: enabled ? await sameWord(req, o, { key: req.params.commandKey }) : [] });
        } catch (error) { fail(res, 'toggle command', error); }
    });

    router.put(`${base}/:channelId/commands/:commandKey`, guard, async (req, res) => {
        try {
            const o = await owned(req, res); if (!o) return;
            const { columns, error } = builtinColumns(req.params.commandKey, req.body);
            if (error) return res.status(400).json({ error });
            await saveBuiltin(pool, o.id, req.params.commandKey, columns);
            res.json({ success: true, also: await sameWord(req, o, { key: req.params.commandKey }) });
        } catch (error) { fail(res, 'update command', error); }
    });

    // ── your own commands ──
    router.post(`${base}/:channelId/custom`, guard, async (req, res) => {
        try {
            const o = await owned(req, res); if (!o) return;
            const nameV = validateCommandName(req.body.command_name);
            if (!nameV.valid) return res.status(400).json({ error: nameV.error });
            const respV = validateCommandResponse(req.body.response);
            if (!respV.valid) return res.status(400).json({ error: respV.error });
            const cdV = validateCooldown(req.body.cooldown);
            const who = limitColumns(req.body);
            if (!cdV.valid) return res.status(400).json({ error: cdV.error });
            if (who.error) return res.status(400).json({ error: who.error });
            const [[builtin]] = await pool.execute('SELECT command_key FROM tokes_global_command_config WHERE command_key = ?', [nameV.value]);
            if (builtin) return res.status(409).json({ error: 'That name is a built-in command' });
            try {
                const [result] = await pool.execute(
                    `INSERT INTO tokes_custom_commands (channel_id, command_name, response, cooldown, mod_only, created_by, broadcaster_only)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`,
                    [o.id, nameV.value, respV.value, cdV.value, who.columns.mod_only || 0, createdBy(req), who.columns.broadcaster_only || 0]
                );
                invalidateChannelCache(o.id);
                res.json({ success: true, commandId: result.insertId, also: await sameWord(req, o, { name: nameV.value }) });
            } catch (e) {
                if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Command already exists' });
                throw e;
            }
        } catch (error) { fail(res, 'create command', error); }
    });

    router.put(`${base}/:channelId/custom/:cmdId`, guard, async (req, res) => {
        try {
            const o = await owned(req, res); if (!o) return;
            const [[existing]] = await pool.execute('SELECT id, command_name FROM tokes_custom_commands WHERE id = ? AND channel_id = ?', [req.params.cmdId, o.id]);
            if (!existing) return res.status(404).json({ error: 'Command not found' });
            const respV = validateCommandResponse(req.body.response);
            if (!respV.valid) return res.status(400).json({ error: respV.error });
            const cdV = validateCooldown(req.body.cooldown);
            const who = limitColumns(req.body);
            const enV = validateBoolean(req.body.is_enabled, true);
            if (!cdV.valid) return res.status(400).json({ error: cdV.error });
            if (who.error) return res.status(400).json({ error: who.error });
            if (!enV.valid) return res.status(400).json({ error: enV.error });
            const limits = Object.entries(who.columns);
            await pool.query(
                `UPDATE tokes_custom_commands SET response = ?, cooldown = ?, is_enabled = ?${limits.map(([k]) => `, ${k} = ?`).join('')} WHERE id = ?`,
                [respV.value, cdV.value, enV.value ? 1 : 0, ...limits.map(([, v]) => v), req.params.cmdId]
            );
            invalidateChannelCache(o.id);
            res.json({ success: true, also: enV.value ? await sameWord(req, o, { name: existing.command_name }) : [] });
        } catch (error) { fail(res, 'update command', error); }
    });

    router.delete(`${base}/:channelId/custom/:cmdId`, guard, async (req, res) => {
        try {
            const o = await owned(req, res); if (!o) return;
            const [result] = await pool.execute('DELETE FROM tokes_custom_commands WHERE id = ? AND channel_id = ?', [req.params.cmdId, o.id]);
            if (!result.affectedRows) return res.status(404).json({ error: 'Command not found' });
            invalidateChannelCache(o.id);
            res.json({ success: true });
        } catch (error) { fail(res, 'delete command', error); }
    });

    mountResponderRoutes(router, { base, guard, resolve, createdBy, label });
}

/** The channel row and the answer for a failure, the same for every route here. */
const helpers = (resolve, label) => ({
    owned: async (req, res) => {
        const o = await resolve(req);
        if (!o) res.status(404).json({ error: 'Channel not found' });
        return o;
    },
    fail: (res, what, error) => {
        logger.error(`${label} ${what} error`, { error: error.message });
        res.status(500).json({ error: `Failed to ${what}` });
    },
});

/** Keyword replies (auto-responders) and the phrase lists they use. */
export function mountResponderRoutes(router, { base, guard, resolve, createdBy = () => 'owner', label = '[Keyword replies]', db = pool, changed = async () => {} }) {
    const { owned, fail } = helpers(resolve, label);
    const tell = async (...what) => { try { await changed(...what); } catch { /* the change itself is saved */ } };
    const nameOf = (trigger) => `Keyword reply "${String(trigger).slice(0, 60)}"`;
    const view = (r) => ({ trigger: r.trigger_text, match: r.match_type, reply: r.response, cooldown: Number(r.cooldown) || 0, on: Number(r.is_enabled) !== 0, rule: typeof r.rule_json === 'string' ? JSON.parse(r.rule_json) : r.rule_json ?? null });
    router.get(`${base}/:channelId/responders`, guard, async (req, res) => {
        try {
            const o = await owned(req, res); if (!o) return;
            const [rows] = await db.execute(
                `SELECT id, trigger_text, match_type, response, cooldown, is_enabled, use_count, rule_json, last_match, last_fired_at
                 FROM tokes_auto_responders WHERE channel_id = ? ORDER BY id DESC`, [o.id]);
            const [[ch]] = await db.execute('SELECT features_enabled FROM tokes_channels WHERE id = ?', [o.id]);
            let f = {};
            try { f = ch?.features_enabled ? (typeof ch.features_enabled === 'string' ? JSON.parse(ch.features_enabled) : ch.features_enabled) : {}; } catch { f = {}; }
            res.json({ responders: rows.map((r) => ({ ...r, rule: r.rule_json ? (typeof r.rule_json === 'string' ? JSON.parse(r.rule_json) : r.rule_json) : null })), phraseLists: f?.phrase_lists || {} });
        } catch (error) { fail(res, 'load auto-responders', error); }
    });

    router.post(`${base}/:channelId/responders`, guard, async (req, res) => {
        try {
            const o = await owned(req, res); if (!o) return;
            const trigger = String(req.body.trigger_text || '').trim().slice(0, 100);
            if (!trigger) return res.status(400).json({ error: 'trigger_text required' });
            const matchType = AR_MATCH_TYPES.includes(req.body.match_type) ? req.body.match_type : 'contains';
            const respV = validateCommandResponse(req.body.response);
            if (!respV.valid) return res.status(400).json({ error: respV.error });
            const cdV = validateCooldown(req.body.cooldown);
            if (!cdV.valid) return res.status(400).json({ error: cdV.error });
            const rule = responderRule(req.body, matchType);
            if (rule.error) return res.status(400).json({ error: rule.error });
            const [result] = await db.execute(
                `INSERT INTO tokes_auto_responders (channel_id, trigger_text, match_type, response, cooldown, created_by, rule_json)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [o.id, trigger, matchType, respV.value, cdV.value, createdBy(req), rule.value]
            );
            clearAutoResponderCache(o.id);
            await tell(req, o, { action: 'add', target: nameOf(trigger), after: view({ trigger_text: trigger, match_type: matchType, response: respV.value, cooldown: cdV.value, is_enabled: 1, rule_json: rule.value }) });
            res.json({ success: true, id: result.insertId });
        } catch (error) { fail(res, 'create auto-responder', error); }
    });

    router.put(`${base}/:channelId/responders/:id`, guard, async (req, res) => {
        try {
            const o = await owned(req, res); if (!o) return;
            const [[existing]] = await db.execute('SELECT id, trigger_text, match_type, response, cooldown, is_enabled, rule_json FROM tokes_auto_responders WHERE id = ? AND channel_id = ?', [req.params.id, o.id]);
            if (!existing) return res.status(404).json({ error: 'Responder not found' });
            const trigger = String(req.body.trigger_text || '').trim().slice(0, 100);
            if (!trigger) return res.status(400).json({ error: 'trigger_text required' });
            const matchType = AR_MATCH_TYPES.includes(req.body.match_type) ? req.body.match_type : 'contains';
            const respV = validateCommandResponse(req.body.response);
            if (!respV.valid) return res.status(400).json({ error: respV.error });
            const cdV = validateCooldown(req.body.cooldown);
            if (!cdV.valid) return res.status(400).json({ error: cdV.error });
            const enV = validateBoolean(req.body.is_enabled, true);
            const rule = responderRule(req.body, matchType);
            if (rule.error) return res.status(400).json({ error: rule.error });
            await db.execute(
                `UPDATE tokes_auto_responders SET trigger_text = ?, match_type = ?, response = ?, cooldown = ?, is_enabled = ?, rule_json = ?
                 WHERE id = ?`,
                [trigger, matchType, respV.value, cdV.value, enV.value ? 1 : 0, rule.value, req.params.id]
            );
            clearAutoResponderCache(o.id);
            const before = view(existing), after = view({ trigger_text: trigger, match_type: matchType, response: respV.value, cooldown: cdV.value, is_enabled: enV.value ? 1 : 0, rule_json: rule.value });
            const onlySwitch = JSON.stringify({ ...before, on: null }) === JSON.stringify({ ...after, on: null });
            if (!onlySwitch || before.on !== after.on) await tell(req, o, { action: onlySwitch ? (after.on ? 'on' : 'off') : 'edit', target: nameOf(trigger), before, after });
            res.json({ success: true });
        } catch (error) { fail(res, 'update auto-responder', error); }
    });

    // Wave B: the channel's named phrase lists (@name in a phrase group).
    router.put(`${base}/:channelId/phrase-lists`, guard, async (req, res) => {
        try {
            const o = await owned(req, res); if (!o) return;
            const v = cleanPhraseLists(req.body?.lists ?? {});
            if (v.errors.length) return res.status(400).json({ error: v.errors[0] });
            await db.execute(`UPDATE tokes_channels SET features_enabled = JSON_SET(COALESCE(features_enabled, '{}'), '$.phrase_lists', JSON_EXTRACT(?, '$')) WHERE id = ?`,
                [JSON.stringify(v.value), o.id]);
            clearAutoResponderCache(o.id);
            await tell(req, o, { action: 'set', target: 'Phrase lists', after: v.value });
            res.json({ success: true, lists: v.value });
        } catch (error) { fail(res, 'save phrase lists', error); }
    });

    router.delete(`${base}/:channelId/responders/:id`, guard, async (req, res) => {
        try {
            const o = await owned(req, res); if (!o) return;
            const [[gone]] = await db.execute('SELECT id, trigger_text, match_type, response, cooldown, is_enabled, rule_json FROM tokes_auto_responders WHERE id = ? AND channel_id = ?', [req.params.id, o.id]);
            const [result] = await db.execute('DELETE FROM tokes_auto_responders WHERE id = ? AND channel_id = ?', [req.params.id, o.id]);
            if (!result.affectedRows) return res.status(404).json({ error: 'Responder not found' });
            clearAutoResponderCache(o.id);
            if (gone) await tell(req, o, { action: 'delete', target: nameOf(gone.trigger_text), before: view(gone) });
            res.json({ success: true });
        } catch (error) { fail(res, 'delete auto-responder', error); }
    });
}

export default { mountChannelCommandRoutes, mountResponderRoutes, commandsPageData, BUILTIN_COMMANDS_SQL };
