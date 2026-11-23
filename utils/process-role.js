/*
 * Which kind of CertiFried process this is (reliability phase 2).
 *
 *   bot        index.js: the main bot, its gateway sessions, schedulers, webhooks, and (until the split is complete)
 *              the in-process dashboard. The default.
 *   dashboard  services/dashboard/run.js (pm2 app cf-dashboard): the web dashboard only, no gateway session; bots are
 *              reached through the bot bridge (core/bot-bridge/consumer.js).
 *   worker     services/bot-worker/run.js (pm2 app cf-bots): a share of the custom bots' gateway sessions.
 *
 * Background jobs that must run exactly once (Epic sessions, alert DMs, sync sweeps) check runsSingletonJobs().
 */
export function processRole(env = process.env) {
    const r = String(env.CF_PROCESS_ROLE || 'bot');
    return r === 'dashboard' || r === 'worker' ? r : 'bot';
}
export const isDashboardProcess = (env = process.env) => processRole(env) === 'dashboard';
export const isWorkerProcess = (env = process.env) => processRole(env) === 'worker';
/** Jobs with outside effects that the bot process owns; never duplicated in dashboard or worker processes. */
export const runsSingletonJobs = (env = process.env) => processRole(env) === 'bot';
