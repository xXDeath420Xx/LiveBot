/*
 * A custom command's reply text, filled in: variable pack 2's looked-up tokens (vars2.js), then the classic {{variables}}
 * (template-processor.js), then {{random:…}}, {{pick:…}} and {{math:…}}. Used by the command handler and by {{command:name}}.
 * ctx: the handler's command context (username, userId, platform, channelId, channel, profile, channelStats, args, depth?).
 */
import { processTemplate } from './template-processor.js';

let resolverP = null;
const resolver = () => (resolverP ||= import('./vars2-live.js').then((m) => m.liveVars2));

export async function renderCommandReply(template, ctx = {}, { vars = null } = {}) {
    const v = vars || await resolver();
    const c = { platform: ctx.platform, channelId: ctx.channelId, channelRowId: ctx.channel?.id ?? ctx.channelRowId, channelName: ctx.channelName,
        userId: ctx.userId, username: ctx.username, profileId: ctx.profileId ?? null, depth: ctx.depth || 0 };
    const withAsync = await v.fillAsync(String(template || ''), c);
    return v.fillPure(processTemplate(withAsync, ctx)).slice(0, 500);
}

export default { renderCommandReply };
