/**
 * Bot profile in this server API: `/api/guilds/:guildId/bot-profile` (Bot appearance page, "Profile in this server").
 *
 * Already gated by `apiCheckAuth` + `apiCheckGuildAdmin` at the parent router (dashboard/routes/api/index.js), and the
 * global CSRF check covers the PUT. Sets the avatar, banner and bio of the bot that SERVES this server (its custom bot
 * when it has one, else the default bot) through Modify Current Member; core/bot-server-profile.js has the rules.
 *
 *   GET /  the current server profile (avatar, banner, nickname from the bot's member; the bio we last set)
 *   PUT /  multipart: avatar (file), banner (file), bio (text), reset_avatar, reset_banner, reset_bio (flags).
 *          Only the fields sent change. One change per server per minute. Answers { ok, profile } or { ok: false, error }.
 *
 * The dependencies are injectable (createBotProfileRouter(deps)) so tests/bot-profile-route.test.js runs without Discord or a database.
 */
import express from 'express';
import multer from 'multer';
import realPool from '../../../../utils/db.js';
import logger from '../../../../utils/logger.js';
import { logFeatureEvent, userLabel } from '../../../../core/feature-log.js';
import {
    IMAGE_MAX_BYTES, planProfileChange, cooldownLeftMs, explainDiscordError, profileView, auditReason, beginChange, endChange,
    applyBotProfile, loadProfileRow, saveProfileRow, describeChanges,
} from '../../../../core/bot-server-profile.js';

const GUILD_ID = /^\d{17,20}$/;
const flag = (v) => v === 'on' || v === '1' || v === 'true' || v === true;

const defaultDeps = {
    pool: realPool,
    getClient: (guildId) => global.botManager?.getClientForGuild?.(guildId) || null,
    apply: applyBotProfile,
    logFeatureEvent,
    now: () => Date.now(),
};

export function createBotProfileRouter(overrides = {}) {
    const d = { ...defaultDeps, ...overrides };
    const router = express.Router({ mergeParams: true });
    const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: IMAGE_MAX_BYTES, files: 2, fields: 12 } })
        .fields([{ name: 'avatar', maxCount: 1 }, { name: 'banner', maxCount: 1 }]);

    const fail = (res, status, error, extra = {}) => res.status(status).json({ ok: false, error, ...extra });

    function target(guildId) {
        const client = d.getClient(guildId);
        const guild = client?.guilds?.cache?.get(guildId) || null;
        return { client, guild, botUserId: guild?.members?.me?.id || client?.user?.id || null };
    }

    router.get('/', async (req, res) => {
        const { guildId } = req.params;
        if (!GUILD_ID.test(guildId)) return fail(res, 400, 'Not a valid server id.');
        const { guild, botUserId } = target(guildId);
        if (!guild) return fail(res, 409, 'The bot is not connected to this server right now.');
        const row = await loadProfileRow(d.pool, guildId);
        res.json({ ok: true, profile: profileView({ guildId, userId: botUserId, member: guild.members.me, bio: row.bio, lastChangedAt: row.changedAt, now: d.now() }) });
    });

    router.put('/', (req, res, next) => upload(req, res, (err) => {
        if (!err) return next();
        if (err.code === 'LIMIT_FILE_SIZE') return fail(res, 413, `An image is larger than ${IMAGE_MAX_BYTES / 1024 / 1024} MB.`);
        return fail(res, 400, 'The upload could not be read.');
    }), async (req, res) => {
        const { guildId } = req.params;
        if (!GUILD_ID.test(guildId)) return fail(res, 400, 'Not a valid server id.');
        const { client, guild, botUserId } = target(guildId);
        if (!client || !guild) return fail(res, 409, 'The bot is not connected to this server right now.');

        // One save at a time per server, taken before the cooldown is read so two quick requests cannot both pass it.
        if (!beginChange(guildId)) return fail(res, 429, 'A change to this profile is already being saved.');
        let row; let plan; let answer;
        try {
            row = await loadProfileRow(d.pool, guildId);
            const wait = cooldownLeftMs(row.changedAt, d.now());
            if (wait > 0) {
                const seconds = Math.ceil(wait / 1000);
                return fail(res, 429, `The profile was changed a moment ago. Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`, { retryAfterSeconds: seconds });
            }

            const body = req.body || {};
            plan = planProfileChange({
                avatar: { buffer: req.files?.avatar?.[0]?.buffer, reset: flag(body.reset_avatar) },
                banner: { buffer: req.files?.banner?.[0]?.buffer, reset: flag(body.reset_banner) },
                bio: typeof body.bio === 'string' ? body.bio : undefined,
                resetBio: flag(body.reset_bio),
                currentBio: row.bio,
            });
            if (!plan.ok) return fail(res, 400, plan.errors.join(' '));

            try {
                answer = await d.apply({ client, guildId, body: plan.body, reason: auditReason(req.user) });
            } catch (err) {
                logger.warn(`[bot-profile] ${guildId}: Discord refused the change: ${err?.code ?? ''} ${String(err?.message || err).slice(0, 200)}`);
                return fail(res, 502, explainDiscordError(err));
            }

            const bioChanged = plan.changed.includes('bio');
            try {
                await saveProfileRow(d.pool, guildId, { bio: bioChanged ? plan.body.bio : row.bio, bioChanged, now: d.now() });
            } catch (err) {
                logger.error(`[bot-profile] ${guildId}: saved on Discord but not recorded: ${err.message}`);
            }
        } finally {
            endChange(guildId);
        }

        const newBio = plan.changed.includes('bio') ? plan.body.bio : row.bio;

        void d.logFeatureEvent(() => d.getClient(guildId)?.guilds?.cache?.get(guildId), 'http.botProfile', () => ({
            title: 'Bot profile changed',
            description: describeChanges(plan.changed, plan.body).join('\n'),
            fields: [['By', userLabel(req.user)], ['Where', 'Web dashboard']],
        }));

        // Discord's answer carries the new hashes; the cached member may lag behind until the gateway update arrives.
        res.json({ ok: true, changed: plan.changed, profile: profileView({ guildId, userId: botUserId, member: answer, bio: newBio, lastChangedAt: d.now(), now: d.now() }) });
    });

    return router;
}

export default createBotProfileRouter();
