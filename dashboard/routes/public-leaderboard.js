import express from 'express';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { xpForLevel as getXPForLevel, totalXp as getTotalXP } from '../../core/xp-curve.js';
import { guildCurve } from '../../core/leveling-settings.js';
import { loadPeriodBoard, boardNote, PERIODS } from '../../core/level-periods.js';
import { mayBeNamedClause } from '../../core/privacy-settings.js';
import { levelBoardCard } from '../services/discord-card.js';
import { leaderboardPage } from '../services/leaderboard-page.js';

const router = express.Router();
const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');


/**
 * GET /lb/:guildId            everybody by level, all time
 * GET /lb/:guildId?period=    week | month: by the XP earned in it (core/level-periods.js)
 * Public leaderboard page — no auth required
 */
router.get('/lb/:guildId', async (req, res) => {
    try {
        const { guildId } = req.params;

        // Resolve guild from bot manager
        let guild = null;
        if (global.botManager) {
            const botClient = global.botManager.getClientForGuild(guildId);
            if (botClient) {
                guild = botClient.guilds.cache.get(guildId);
            }
        }

        if (!guild) {
            return res.status(404).render('public-leaderboard', {
                title: 'Leaderboard Not Found',
                user: req.user || null,
                guild: null,
                users: [],
                pagination: null,
                error: 'Server not found or bot is not in this server.'
            });
        }

        // Check if leveling is enabled
        const [configRows] = await pool.execute(
            'SELECT enabled FROM level_config WHERE guild_id = ?',
            [guildId]
        );

        if (configRows.length === 0 || !configRows[0].enabled) {
            return res.render('public-leaderboard', {
                title: `${guild.name} - Leaderboard`,
                user: req.user || null,
                guild: {
                    id: guild.id,
                    name: guild.name,
                    icon: guild.icon,
                    memberCount: guild.memberCount
                },
                users: [],
                pagination: null,
                error: 'Leveling is not enabled for this server.'
            });
        }

        // Everyone with XP, best first; leaderboardPage() leaves out the people who left and picks this page.
        const period = Object.hasOwn(PERIODS, req.query.period) ? req.query.period : null;
        const ofPeriod = period ? await loadPeriodBoard(guildId, period) : null;
        const ranked = ofPeriod ? ofPeriod.rows : (await pool.execute(`
            SELECT user_id, xp, level
            FROM user_levels
            WHERE guild_id = ? AND (level > 0 OR xp > 0)
              AND ${mayBeNamedClause()}
            ORDER BY level DESC, xp DESC
        `, [guildId]))[0];
        const board = await leaderboardPage(guild, ranked, { page: parseInt(req.query.page, 10) || 1 });

        const curve = await guildCurve(guild.id);
        const users = board.entries.map(({ rank, row, member }) => {
            const user = member.user;
            const totalXP = getTotalXP(row.level, row.xp ?? 0, curve);
            const xpForNext = getXPForLevel(row.level + 1, curve);
            const xpProgress = xpForNext > 0 ? Math.min(100, Math.round((row.xp / xpForNext) * 100)) : 0;

            let avatarURL;
            if (user.avatar) {
                avatarURL = `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64`;
            } else {
                const defaultIndex = (BigInt(user.id) >> 22n) % 6n;
                avatarURL = `https://cdn.discordapp.com/embed/avatars/${defaultIndex}.png`;
            }

            return {
                rank,
                userId: row.user_id,
                displayName: member.displayName || user.globalName || user.username,
                username: user.username,
                avatarURL,
                level: row.level,
                xp: row.xp,
                totalXP,
                xpForNext,
                xpProgress,
                points: row.points,   // this week or month: XP with voice XP, or messages
                voice: row.voice
            };
        });

        // The address of this very page, for the preview in Discord: its button leads back to the same tab.
        const here = new URLSearchParams([...(period ? [['period', period]] : []), ...(board.page > 1 ? [['page', board.page]] : [])]).toString();
        res.render('public-leaderboard', {
            title: `${guild.name} - Leaderboard`,
            user: req.user || null,
            guild: {
                id: guild.id,
                name: guild.name,
                icon: guild.icon,
                memberCount: guild.memberCount
            },
            users,
            pagination: { page: board.page, totalPages: board.totalPages, total: board.total, limit: board.limit },
            period, periods: PERIODS, measure: ofPeriod?.measure ?? null, note: ofPeriod ? boardNote(ofPeriod) : null,
            discordCard: levelBoardCard({ guild, users, total: board.total, url: `${DASHBOARD_URL}/lb/${guild.id}${here ? `?${here}` : ''}`, period: period && { label: PERIODS[period], measure: ofPeriod.measure } }),
            error: null
        });

    } catch (error) {
        logger.error('[Public Leaderboard] Error:', { error: error.message, guildId: req.params.guildId });
        res.status(500).render('public-leaderboard', {
            title: 'Leaderboard Error',
            user: req.user || null,
            guild: null,
            users: [],
            pagination: null,
            error: 'Something went wrong loading the leaderboard.'
        });
    }
});

export default router;
