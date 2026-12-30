/*
 * POST /manage/:guildId/release-quarantine: the Release button on the Quarantine page (views/partials/manage/quarantine.ejs).
 *
 * req.guildObject is the server as its own bot sees it. This route used to look the server up in the main bot only, so in a server
 * with a custom bot nothing happened in Discord while the saved roles were deleted. The release itself is core/quarantine.js, the
 * same as the command's.
 */
import logger from '../../utils/logger.js';
import { logFeatureEvent, userLabel } from '../../core/feature-log.js';
import { releaseFromQuarantine, releaseText } from '../../core/quarantine.js';

export function registerQuarantineReleaseRoute(app, { checkAuth, checkGuildAdmin }) {
    app.post('/manage/:guildId/release-quarantine', checkAuth, checkGuildAdmin, async (req, res) => {
        const guild = req.guildObject;
        const userId = String(req.body?.userId || '');
        // The page posts with fetch and shows the JSON answer; a plain form post gets the same sentence on the redirect.
        const answer = (ok, text) => (req.xhr
            ? res.status(ok ? 200 : 400).json(ok ? { success: true, message: text } : { success: false, error: text })
            : res.redirect(`/manage/${req.params.guildId}?page=quarantine&${ok ? 'success' : 'error'}=${encodeURIComponent(text)}`));
        if (!/^\d{15,25}$/.test(userId)) return answer(false, 'Pick the member to release.');
        try {
            const out = await releaseFromQuarantine(guild, userId, { reason: `Released from quarantine by ${req.user.username} (dashboard)` });
            void logFeatureEvent(() => (guild), 'moderation.release', () => ({
                title: '🔓 Released From Quarantine',
                fields: [['Member', userLabel(userId)], ['Moderator', userLabel(req.user)],
                    ['Roles restored', out.left ? 'They are not in the server' : out.hadRecord ? String(out.restored) : 'None on record'],
                    ['Not restored', out.notRestored > 0 ? String(out.notRestored) : null], ['Where', 'Web dashboard']],
            }));
            return answer(true, releaseText('The member', out));
        } catch (error) {
            logger.warn(`[Release Quarantine] ${userId} in ${guild?.id}: ${error.message}`);
            return answer(false, 'Discord refused, so the member stays in quarantine and their saved roles are kept. Check that the bot has Manage Roles and that its own role is above theirs, then try again.');
        }
    });
}

export default { registerQuarantineReleaseRoute };
