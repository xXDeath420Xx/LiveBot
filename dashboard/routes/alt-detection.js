/*
 * Alt detection page actions (dashboard/views/partials/manage/alt-detection.ejs; the logic is core/alt-detection.js).
 *
 *   POST /manage/:guildId/security/alts            settings (AJAX form). Switching it on the first time starts the
 *                                                  ban-list backfill in the background.
 *   POST /manage/:guildId/alts/sync                read the ban list again (data-no-ajax)
 *   POST /manage/:guildId/alts/flags/:id/dismiss   "Not an alt" (data-no-ajax)
 *   POST /manage/:guildId/alts/flags/:id/confirm   "Confirm and ban" (data-no-ajax)
 *
 * Every route runs behind the dashboard's checkAuth + checkGuildAdmin (Manage Server, or a bot-manager role checked
 * live) and the session CSRF check that guards every /manage POST (utils/csrf-protection.js). Banning, and undoing a
 * ban, additionally need Ban Members in the server, checked live, as on the Avatar protection page.
 */
import { PermissionFlagsBits } from 'discord.js';
import logger from '../../utils/logger.js';
import { liveConfigAccess } from '../../core/protection-exempt.js';
import { normaliseAltAction } from '../../core/alt-detection-logic.js';

const FLAG_ID = /^\d{1,18}$/;

const defaults = {
    core: () => import('../../core/alt-detection.js'),
    gate: () => import('../../core/join-gate.js'),
    access: liveConfigAccess,
};

/** May this request ban (or unban) members in the server? Owner, Ban Members, or a super-admin. */
export async function canBan(req, access = liveConfigAccess) {
    if (req.isSuperAdmin) return true;
    const guild = req.guildObject;
    if (!guild) return false;
    const a = await access(guild, req.user.id).catch(() => null);
    const member = a?.member;
    if (!member) return false;
    return guild.ownerId === member.id || !!member.permissions?.has?.(PermissionFlagsBits.BanMembers);
}

/** The settings form's body as join_gate_config columns. */
export function settingsPatch(b = {}) {
    const on = (v) => (v === 'on' || v === '1' || v === 1 || v === true || v === 'true' ? 1 : 0);
    return {
        alt_enabled: on(b.altEnabled),
        alt_medium_action: normaliseAltAction(b.altMediumAction, 'log'),
        alt_high_action: normaliseAltAction(b.altHighAction, 'quarantine'),
        alt_watch_kicks: on(b.altWatchKicks),
        alt_watch_protection: on(b.altWatchProtection),
        alt_include_global: on(b.altIncludeGlobal),
    };
}

export function registerAltDetectionRoutes(app, { checkAuth, checkGuildAdmin, deps = {} }) {
    const d = { ...defaults, ...deps };
    const page = (guildId, extra = '') => `/manage/${guildId}?page=alt-detection${extra}`;
    const fail = (res, guildId, message) => res.redirect(page(guildId, `&alt_error=${encodeURIComponent(message)}`));

    app.post('/manage/:guildId/security/alts', checkAuth, checkGuildAdmin, async (req, res) => {
        const guildId = req.params.guildId;
        try {
            const { setConfig } = await d.gate();
            const cfg = await setConfig(guildId, settingsPatch(req.body || {}));
            if (cfg?.alt_enabled && !cfg.alt_backfilled_at && req.guildObject) {
                const { backfillGuild } = await d.core();
                backfillGuild(req.guildObject).catch((err) => logger.error(`[Dashboard] alt detection backfill failed for ${guildId}: ${err.message}`));
            }
            res.redirect(page(guildId, '&success=saved'));
        } catch (error) {
            logger.error('[POST /manage/:guildId/security/alts Error]', error);
            fail(res, guildId, 'The settings could not be saved.');
        }
    });

    app.post('/manage/:guildId/alts/sync', checkAuth, checkGuildAdmin, async (req, res) => {
        const guildId = req.params.guildId;
        try {
            if (!req.guildObject) return fail(res, guildId, 'The bot is not in this server.');
            const { backfillGuild } = await d.core();
            backfillGuild(req.guildObject).catch((err) => logger.error(`[Dashboard] alt detection backfill failed for ${guildId}: ${err.message}`));
            res.redirect(page(guildId, '&notice=syncing'));
        } catch (error) {
            logger.error('[POST /manage/:guildId/alts/sync Error]', error);
            fail(res, guildId, 'The ban list could not be read.');
        }
    });

    app.post('/manage/:guildId/alts/flags/:flagId/dismiss', checkAuth, checkGuildAdmin, async (req, res) => {
        const { guildId, flagId } = req.params;
        try {
            if (!FLAG_ID.test(flagId)) return fail(res, guildId, 'That flag was not found.');
            if (!req.guildObject) return fail(res, guildId, 'The bot is not in this server.');
            const core = await d.core();
            const out = await core.dismissFlag(req.guildObject, flagId, req.user.id, {
                // Lifting a ban the feature made needs the same permission as making one.
                mayUnban: await canBan(req, d.access),
            });
            if (!out.ok) return fail(res, guildId, out.error || 'That flag could not be cleared.');
            logger.info(`[Dashboard] alt flag #${flagId} in ${guildId} marked not an alt by ${req.user.id}`);
            res.redirect(page(guildId, `&notice=${out.undone || 'dismissed'}`));
        } catch (error) {
            logger.error('[POST /manage/:guildId/alts/flags/:flagId/dismiss Error]', error);
            fail(res, guildId, 'That flag could not be cleared.');
        }
    });

    app.post('/manage/:guildId/alts/flags/:flagId/confirm', checkAuth, checkGuildAdmin, async (req, res) => {
        const { guildId, flagId } = req.params;
        try {
            if (!FLAG_ID.test(flagId)) return fail(res, guildId, 'That flag was not found.');
            if (!req.guildObject) return fail(res, guildId, 'The bot is not in this server.');
            if (!(await canBan(req, d.access))) return fail(res, guildId, 'You need the Ban Members permission in this server to confirm an alt.');
            const core = await d.core();
            const out = await core.confirmFlag(req.guildObject, flagId, req.user.id);
            if (!out.ok) return fail(res, guildId, out.error || 'That flag could not be confirmed.');
            logger.info(`[Dashboard] alt flag #${flagId} in ${guildId} confirmed by ${req.user.id}`);
            res.redirect(page(guildId, '&notice=confirmed'));
        } catch (error) {
            logger.error('[POST /manage/:guildId/alts/flags/:flagId/confirm Error]', error);
            fail(res, guildId, 'That flag could not be confirmed.');
        }
    });
}

export default { registerAltDetectionRoutes, settingsPatch, canBan };
