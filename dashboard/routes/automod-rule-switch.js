/*
 * POST /manage/:guildId/toggle-automod-rule { ruleId, enabled }: the on/off switch of one rule on the AutoMod page. A rule that is
 * off keeps its settings and does nothing (core/automod.js reads only the rules that are on).
 *
 * Filtered words is a row of the same table, but it also lives in Discord as a rule of its own (core/word-filter.js), so it is only
 * switched in its own section.
 */
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';

export function registerAutomodRuleSwitch(app, { checkAuth, checkGuildAdmin, dropAutomodCache }) {
    app.post('/manage/:guildId/toggle-automod-rule', checkAuth, checkGuildAdmin, async (req, res) => {
        const { guildId } = req.params;
        const on = ['1', 'true', 'on'].includes(String(req.body?.enabled));
        const answer = (ok, text) => (req.xhr
            ? res.status(ok ? 200 : 400).json(ok ? { success: true, message: text } : { success: false, error: text })
            : res.redirect(`/manage/${guildId}?page=automod&${ok ? 'success' : 'error'}=${encodeURIComponent(text)}`));
        try {
            const [r] = await pool.execute(
                "UPDATE automod_rules SET is_enabled = ? WHERE id = ? AND guild_id = ? AND filter_type <> 'word_filter'", [on ? 1 : 0, Number(req.body?.ruleId) || 0, guildId]);
            if (!r.affectedRows) return answer(false, 'That rule is gone. Reload the page.');
            await dropAutomodCache(guildId);
            return answer(true, on ? 'The rule is on.' : 'The rule is off. It keeps its settings.');
        } catch (error) {
            logger.error('[POST /manage/:guildId/toggle-automod-rule Error]', error);
            return answer(false, 'That could not be saved. Try again in a moment.');
        }
    });
}

export default { registerAutomodRuleSwitch };
