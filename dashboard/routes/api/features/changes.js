/**
 * Dashboard change history (core/dashboard-changes.js, migration 566), per server.
 *   GET  /api/guilds/:guildId/changes?page=<key>&limit=&before=   newest first; page omitted = every page
 *   POST /api/guilds/:guildId/changes/:id/revert                    put a settings save back
 * A revert writes the saved "before" values through the same code as the page's Save
 * (feature-config.js saveFeatureConfig), so the after-save steps run and the revert is itself a change row. It is
 * refused when any of those settings has changed again since: the newer change has to be reverted first.
 * "Turn on the basics" changes several tables at once and is put back by core/basics.js, by the same rule. A case that was edited or
 * removed on a member's page is put back by core/member-actions.js, for people who may change it.
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { listChanges, getChange, markReverted, sameValue } from '../../../../core/dashboard-changes.js';
import { readConfig } from '../../../../core/feature-config.js';
import { getSpec } from '../../../../core/feature-config-spec.js';
import { undoBasics } from '../../../../core/basics.js';
import { fromDashboard, undoCaseChange } from '../../../../core/member-actions.js';
import { saveFeatureConfig } from './feature-config.js';

const router = express.Router({ mergeParams: true });

router.get('/', async (req, res) => {
    try {
        const page = typeof req.query.page === 'string' && /^[a-z0-9-]{1,64}$/.test(req.query.page) ? req.query.page : null;
        const changes = await listChanges(req.params.guildId, { page, limit: req.query.limit, beforeId: req.query.before });
        res.json({ success: true, changes });
    } catch (error) {
        logger.error('[API Changes] list failed', { error: error.message });
        res.status(500).json({ success: false, error: 'Could not load the change history' });
    }
});

router.post('/:id/revert', async (req, res) => {
    try {
        const { guildId } = req.params;
        const row = /^\d{1,19}$/.test(req.params.id) ? await getChange(guildId, req.params.id) : null;
        if (!row) return res.status(404).json({ success: false, error: 'That change was not found.' });
        if (!row.revertable || !(row.detail?.feature || row.detail?.basics || row.detail?.case)) return res.status(400).json({ success: false, error: 'That change cannot be reverted from here.' });
        if (row.reverted_at) return res.status(409).json({ success: false, error: 'That change was already reverted.' });
        if (row.detail.basics) {
            const out = await undoBasics(req.guildObject, row.detail.basics, { by: req.user, changeId: row.id });
            if (!out.ok) return res.status(409).json({ success: false, error: out.error });
            await markReverted(guildId, row.id, req.user?.id);
            return res.json({ success: true, message: out.message });
        }
        if (row.detail.case) {
            const out = await undoCaseChange(await fromDashboard(req.guildObject, req.user), row.detail.case);
            if (!out.ok) return res.status(409).json({ success: false, error: out.text });
            await markReverted(guildId, row.id, req.user?.id);
            return res.json({ success: true, message: out.text });
        }

        const { feature, before, after } = row.detail;
        const spec = getSpec(feature);
        if (!spec) return res.status(400).json({ success: false, error: 'That setting no longer exists.' });
        const { value: current, failed } = await readConfig(feature, guildId, { fresh: true });
        if (failed) return res.status(503).json({ success: false, error: 'The current settings could not be read, so nothing was changed. Try again in a minute.' });
        const fieldOf = (k) => spec.fields.find(f => f.key === k) || null;
        const moved = Object.keys(after || {}).filter(k => !sameValue(current?.[k], after[k], fieldOf(k)));
        if (moved.length) {
            const labels = moved.map(k => fieldOf(k)?.label || k);
            return res.status(409).json({ success: false, error: `Changed again since: ${labels.join(', ')}. Revert the newer change first.` });
        }
        const r = await saveFeatureConfig(guildId, feature, before, { user: req.user, page: row.page, raw: true, revertOf: row.id });
        if (r.status !== 200) return res.status(r.status).json({ success: false, ...r.json });
        await markReverted(guildId, row.id, req.user?.id);
        res.json({ success: true, message: `Reverted: ${spec.label}` });
    } catch (error) {
        // A required column (a sign-up announcement channel) had no value before it was first set.
        if (error?.code === 'ER_BAD_NULL_ERROR') return res.status(409).json({ success: false, error: 'This was empty before and cannot be emptied again. Change it on the page instead.' });
        logger.error('[API Changes] revert failed', { error: error.message });
        res.status(500).json({ success: false, error: 'Could not revert that change' });
    }
});

export default router;
