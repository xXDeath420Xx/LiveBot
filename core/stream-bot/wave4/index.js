/*
 * Stream bot wave 4 (feature-parity backlog, 2026-11-21; wave4-report.md). Module map:
 *
 *   cron.js         five-field schedules (pure)                    events.js    the new triggers (pure)
 *   scheduler.js    the minute ticker: schedules and values that expire (migration 484)
 *   groups.js       viewer groups: store, steps, the "In a group" condition, {user.groups} (migration 484)
 *   live.js         who chatted recently, the OBS scene before this one; "Active chatters" and "Message is written in"
 *   steps.js        Set a value that expires, pin / unpin, OBS read into an argument, points to everyone chatting,
 *                   {stream.followers} {stream.subs}
 *   overlay-fx.js   chat highlight, confetti, shoutout card, countdown, wheel (drawn by public/js/stream-bot-overlay-fx.js)
 *   privacy.js      /privacy export and delete of group memberships
 *
 *   attachWave4(box) → { scheduler, groups, tracker, fx, wave4b, start(), stop() }
 *     Called once from core/stream-bot/index.js build(), after extras. Registers through the hooks of actions.js, events.js,
 *     conditions.js and render.js, and wraps feed.publish (the chat tracker, and the countdowns' subathon rules).
 *     startStreamBot() calls start(). Wave 4b (core/stream-bot/wave4b) attaches from here: countdowns kept in the database
 *     (migration 486), the Leaderboard and Custom widget overlays, phone decks and the Viewer groups page.
 */
import { WAVE4_EVENT_TYPES, WAVE4_INTERNAL, WAVE4_UNSTORED, describeWave4, validateCronOption, validateZoneOption } from './events.js';
import { createScheduler } from './scheduler.js';
import { createGroupStore, groupActions, groupCondition, groupVars } from './groups.js';
import { createLiveTracker, chatConditions } from './live.js';
import { wave4Steps, countVars } from './steps.js';
import { createFx } from './overlay-fx.js';
import { createCountdownStore } from '../wave4b/countdowns.js';

export async function attachWave4(box) {
    const { store, feed, logger, pool, hub } = box;
    const [actionsMod, eventsMod, conditionsMod, renderMod] = await Promise.all([import('../actions.js'), import('../events.js'), import('../conditions.js'), import('../render.js')]);
    const raise = (pid, ev) => box.ingest.internal(pid, ev);
    const prefix = store.prefix || 'stream_bot_';
    const viewersRef = () => box.viewers || null;

    // Triggers.
    for (const def of WAVE4_EVENT_TYPES) eventsMod.registerEventType(def);
    eventsMod.registerDescriber?.(describeWave4);
    for (const t of WAVE4_INTERNAL) box.ingest.allowInternal?.(t, { store: !WAVE4_UNSTORED.includes(t) });
    conditionsMod.registerTriggerOption?.('cron', validateCronOption);
    conditionsMod.registerTriggerOption?.('zone', validateZoneOption);

    // Chat tracker (in memory) and its conditions and variables.
    const tracker = createLiveTracker({ hub });
    const publish = feed.publish.bind(feed);
    let fx = null;
    feed.publish = (profileId, ev) => {
        publish(profileId, ev);
        try { tracker.onPublish(profileId, ev); } catch { /* best effort */ }
        if (fx) fx.onEvent(profileId, ev).catch(() => {});   // countdown subathon rules (wave 4b)
    };
    for (const def of chatConditions(tracker)) conditionsMod.registerConditionType(def);
    renderMod.registerTemplateVars(tracker.vars);

    // Groups.
    const groups = createGroupStore({ db: pool, prefix });
    const gref = { groups, viewers: viewersRef };
    for (const def of groupActions({ ref: gref, raise })) actionsMod.registerActionType(def);
    conditionsMod.registerConditionType(groupCondition(gref));
    renderMod.registerTemplateVars(groupVars(gref));

    // Steps and counts.
    for (const def of wave4Steps({ db: pool, prefix, hub, helix: box.helix, tracker, viewersRef })) actionsMod.registerActionType(def);
    renderMod.registerTemplateVars(countVars({ totals: box.totals }));

    // Overlay effects.
    fx = createFx({ hub, helix: box.helix, raise, logger, persist: createCountdownStore({ db: pool, prefix, logger }) });
    for (const def of fx.actions()) actionsMod.registerActionType(def);
    renderMod.registerTemplateVars(fx.vars);

    // The minute ticker.
    const isLive = async (pid) => {
        const chans = (await box.io.channelsFor(pid).catch(() => [])).filter((c) => ['twitch', 'kick', 'youtube'].includes(c.platform));
        for (const c of chans) {
            const info = await box.streamInfo.get({ profileId: pid, platform: c.platform, channelId: c.platform_user_id }).catch(() => null);
            if (info?.live) return true;
        }
        return false;
    };
    const scheduler = createScheduler({ db: pool, store, raise, isLive, logger, prefix });

    // Wave 4b: the overlay plugins, decks and the groups page (after the overlays, which wave 4 runs after).
    let wave4b = null;
    try {
        const { attachWave4b } = await import('../wave4b/index.js');
        wave4b = await attachWave4b(box, { fx, groups });
    } catch (err) {
        logger?.warn?.(`[StreamBot] wave 4b features did not load: ${err?.message}`);
    }

    return {
        scheduler, groups, tracker, fx, wave4b,
        start() { scheduler.start(); wave4b?.start().catch((err) => logger?.warn?.(`[StreamBot] countdowns did not resume: ${err?.message}`)); },
        stop() { scheduler.stop(); fx.stop(); wave4b?.stop(); },
    };
}

export default { attachWave4 };
