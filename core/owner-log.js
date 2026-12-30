/*
 * A line in the owner's own server log (the server that holds #server-alerts), for what only the owner can put right: the paid AI budget
 * (utils/gemini-client.js), the spare X account (core/feeds/x-fallback.js). Alerts that are read out of our logs come from the Loki rules in
 * ops/logging instead. Never throws, and does nothing where the bot is not in that server (staging, a copy of the code elsewhere).
 */
import logger from '../utils/logger.js';
import { privateValue } from './private-values.js';

/**
 * @param {string} key  an action of core/log-actions.js, for its colour and the server's own switches
 * @param {() => object} build  the entry: title, description, fields, footer
 * @param {{ logFeatureEvent?: Function }} [deps]  tests
 */
export async function ownerLog(key, build, deps = {}) {
    try {
        const channelId = process.env.SERVER_ALERTS_CHANNEL_ID || privateValue('serverAlertsChannel');
        const guild = global.botManager?.getDefaultClient?.()?.channels?.cache?.get(channelId)?.guild;
        if (!guild) return false;
        const { logFeatureEvent } = deps.logFeatureEvent ? deps : await import('./feature-log.js');
        await logFeatureEvent(() => guild, key, build);
        return true;
    } catch (e) {
        logger.debug(`[OwnerLog] ${key} not posted: ${e.message}`);
        return false;
    }
}

export default { ownerLog };
