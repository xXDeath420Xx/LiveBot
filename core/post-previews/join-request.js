/*
 * Applications to join the server: what the server log says when staff approve or reject one, with the last decision.
 */
import pool from '../../utils/db.js';
import { buildDecisionEmbed, requiresApplication } from '../join-request-tracker.js';
import { resolveLogTarget } from '../log-manager.js';
import { dayOf } from './when.js';

export default {
    async settings({ guild }) {
        const [[last]] = await pool.execute("SELECT * FROM guild_join_requests WHERE guild_id = ? AND status IN ('APPROVED', 'REJECTED') AND reviewed_at IS NOT NULL ORDER BY reviewed_at DESC LIMIT 1", [guild.id]);
        const target = await resolveLogTarget(guild.id, 'memberJoin').catch(() => null);
        return { last: last ?? null, asks: requiresApplication(guild), channelId: target?.channelId ?? null };
    },
    channel: (s) => s.channelId,
    next: async (s) => {
        if (!s.asks && !s.last) return { missing: ['this server does not ask people to apply (Server Settings, Access)'], alone: true };
        return s.channelId ? 'when staff approve or reject the next application' : { missing: ['choose a channel for joins on the Logging page'], alone: true };
    },
    async build(s, { guild, user, now, test }) {
        const last = test ? null : s.last;   // nobody's answers are posted a second time
        const example = {
            request_id: '0', user_id: user.id, username: user.username ?? 'you', status: 'APPROVED', actioned_by_id: user.id, actioned_by_name: user.username ?? 'you', applied_at: new Date(now.getTime() - 3_600_000), reviewed_at: now,
            form_responses: JSON.stringify([{ label: 'Why do you want to join?', response: 'A friend told me about you' }]),
        };
        return {
            message: { embeds: [buildDecisionEmbed(guild, last ?? example)] },
            ...(last ? { from: `the last decision, ${dayOf(last.reviewed_at)}`, also: 'A test shows you as the one who applied.' } : { example: 'nobody has applied yet, so you are the one who did' }),
        };
    },
};
