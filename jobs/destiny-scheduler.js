/*
 * Destiny 2 (core/destiny/). Nothing is asked for without BUNGIE_API_KEY or while no server has it switched on.
 *   every 10 minutes   what is switched off is forgotten (also without a key); the names of a new version of the game (looked at once an hour);
 *                      the weekly post and the one about Xûr, for servers that wait for them
 *   every 15 minutes   who joined and who left the clans, for servers that post it, then the roles of clan members
 *   every 20 minutes   up to 40 linked accounts that were not read for 12 hours
 *   daily 04:50        links of members who left their server
 * A run that Bungie stops (maintenance, too many calls) ends there; the next one goes on.
 */
import cron from '../core/schedule.js';
import logger from '../utils/logger.js';
import { notReady, stopsAll } from '../core/destiny/bungie.js';

const running = new Set();
const tasks = [];
let namesLooked = 0;

let waited = false;
const say = (what) => (err) => {
    if (notReady(err)) { if (!waited) logger.info('[Destiny] Waiting for migrations 793 and 794'); waited = true; return; }
    if (!stopsAll(err)) logger.warn(`[Destiny] ${what}: ${err.message}`);
};

/** A run that takes longer than its interval is not started twice. */
async function once(name, work, { always = false } = {}) {
    if (running.has(name)) return;
    running.add(name);
    try {
        const posts = await import('../core/destiny/posts.js');
        if (always || await posts.anybodyThere()) await work(posts);
    } catch (err) { say(name)(err); } finally { running.delete(name); }
}

export const runWeek = () => once('posts', async (p) => {
    await p.forgetWhatIsOff();
    if (!await p.anybodyThere()) return;
    if (Date.now() - namesLooked > 55 * 60_000) await p.refreshDefinitions().then(() => { namesLooked = Date.now(); }, say('the names of the game'));
    await p.runWeekly().catch(say('the weekly post'));
    await p.runXur().catch(say('the post about Xûr'));
}, { always: true });

/** The roles do not wait for the posts to work, and also run where only something has to be taken back. */
const runClans = () => once('clans', async (p) => {
    await p.runClans().catch(say('joins and leaves'));
    await p.runRoles().catch(say('clan roles'));
}, { always: true });

export function startDestinyScheduler() {
    if (tasks.length) return;
    tasks.push(
        cron.schedule('3-59/10 * * * *', runWeek, { name: 'destiny-weekly' }),
        cron.schedule('*/15 * * * *', runClans, { name: 'destiny-clans' }),
        cron.schedule('7-59/20 * * * *', () => once('linked accounts', (p) => p.runLinks()), { name: 'destiny-links' }),
        // Also while nobody has it on, and without a key: who left is forgotten either way.
        cron.schedule('50 4 * * *', () => import('../core/destiny/links.js').then((l) => l.sweepLinks()).catch(say('members who left')), { name: 'destiny-left' }),
    );
    setTimeout(runWeek, 90_000).unref?.();   // the names should be there soon after the first start with a key
    logger.info('[Destiny] Started');
}

export function stopDestinyScheduler() {
    for (const t of tasks.splice(0)) t.stop();
}
