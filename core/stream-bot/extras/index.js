/*
 * Stream bot wave 3 (server side of the feature-parity backlog, 2026-11-21). Module map:
 *
 *   events.js         the extra Twitch triggers (sub upgrades, Bits badges, announcements, raids out and cancelled, shoutouts,
 *                     automatic rewards, charity campaigns, shared chat, whispers), Webhook received, combos, pyramids,
 *                     7TV / BetterTTV emotes, auction, bingo and vote kick results (pure)
 *   flow.js           Write to the run log, signals (send, wait), lists (change, read); Repeat / switch / stop are in engine.js
 *   hooks.js          Webhook received: keys, signatures, body parsing, {webhook.body} and {args.<field>}
 *   chat-patterns.js  emote combos and pyramids          pronouns.js  {user.pronouns} from pronouns.alejo.io
 *   emote-watch.js    7TV / BetterTTV emote changes      tips.js      DonorDrive (Extra Life) poller, link parsing
 *   settings.js / games.js / currency-store.js / register.js   auction, emote bingo, vote kick, extra currencies
 *   privacy.js        /privacy export and delete of currency balances
 *
 *   attachExtras(box) → { games, cstore, signals, patterns, pronouns, emotes, donorDrive, hooks }
 *     Called once from core/stream-bot/index.js build(), after control. Registers through the hooks of actions.js, events.js,
 *     conditions.js and render.js and wraps feed.publish (combos, pyramids, bingo guesses, vote kick targets, chat earning).
 *     startStreamBot() calls start() (the emote watcher and the DonorDrive poller).
 */
import { EXTRA_EVENT_TYPES, EXTRA_INTERNAL, EXTRA_UNSTORED, normaliseExtraTwitch, describeExtra } from './events.js';
import { createSignals, flowActions } from './flow.js';
import { validateHookOption, hookVars, createHookFinder } from './hooks.js';
import { createChatPatterns } from './chat-patterns.js';
import { createPronouns } from './pronouns.js';
import { frontVars } from '../../proxy/stream-vars.js';
import { loadSystem } from '../../proxy/store.js';
import { createEmoteWatch } from './emote-watch.js';
import { createDonorDrivePoller } from './tips.js';
import { createExtraGames } from './games.js';
import { createCurrencyStore } from './currency-store.js';
import { extraActions, currencyCondition } from './register.js';
import { replyInEventChat } from '../music/register.js';

export async function attachExtras(box) {
    const { store, feed, logger, pool } = box;
    const [actionsMod, eventsMod, conditionsMod, renderMod] = await Promise.all([import('../actions.js'), import('../events.js'), import('../conditions.js'), import('../render.js')]);
    const raise = (pid, ev) => box.ingest.internal(pid, ev);
    const prefix = store.prefix || 'stream_bot_';

    // Triggers.
    for (const def of EXTRA_EVENT_TYPES) eventsMod.registerEventType(def);
    eventsMod.registerNormaliser?.('twitch', normaliseExtraTwitch);
    eventsMod.registerDescriber?.(describeExtra);
    for (const t of EXTRA_INTERNAL) box.ingest.allowInternal?.(t, { store: !EXTRA_UNSTORED.includes(t) });
    box.ingest.allowInternal?.('whisper', { store: false });   // whispers are never written to the event log
    conditionsMod.registerTriggerOption?.('hook', validateHookOption);

    // Flow steps, games, currencies.
    const signals = createSignals();
    for (const def of flowActions({ signals, logger })) actionsMod.registerActionType(def);
    const cstore = createCurrencyStore({ db: pool, prefix });
    const viewersRef = { get current() { return box.viewers || null; } };
    const timeout = async ({ profileId, platform, channelId, userId, seconds, reason }) => {
        try {
            if (platform === 'twitch') {
                if (!box.control?.twitch?.ban) return { ok: false, error: 'Twitch moderation is not loaded' };
                await box.control.twitch.ban(profileId, { userId: String(userId), seconds, reason });
                return { ok: true };
            }
            if (platform === 'kick') {
                await box.kick.ban(channelId, userId, { seconds: Math.max(60, seconds) });   // Kick: whole minutes
                return { ok: true };
            }
            return { ok: false, error: 'not on this platform' };
        } catch (err) { return { ok: false, error: String(err?.message || 'failed').slice(0, 200) }; }
    };
    const games = createExtraGames({ store, viewersRef, cstore, io: box.io, raise, timeout, logger });
    const ref = { current: { games, cstore, viewers: () => box.viewers || null } };
    for (const def of extraActions(ref)) actionsMod.registerActionType(def);
    conditionsMod.registerConditionType(currencyCondition(ref));

    // Variables: {user.pronouns} …, {webhook.body} and {args.<field>} of a webhook.
    const pronouns = createPronouns();
    renderMod.registerTemplateVars(pronouns.vars);
    // {front} / {front.names}: who is fronting in the streamer's plural system (core/proxy; the profile owner's Discord account).
    renderMod.registerTemplateVars(frontVars({
        ownerOf: async (profileId) => (profileId ? (await store.getProfile(profileId))?.owner_discord_id || null : null),
        fronters: async (userId) => (await loadSystem(userId))?.fronters ?? null,
    }));
    renderMod.registerTemplateVars(hookVars);

    // Chat: combos and pyramids (and the optional "5x Kappa combo!" line), bingo guesses, vote kick targets, currency earning.
    const patterns = createChatPatterns({
        raise: (pid, ev) => {
            const p = raise(pid, ev);
            if (ev.type === 'chat.combo') {
                games.settingsOf(pid).then((s) => {
                    if (s.combo.announce && ev.amount >= s.combo.min) return replyInEventChat(box.io, pid, ev, `${ev.amount}x ${ev.message} combo!`);
                    return null;
                }).catch(() => {});
            }
            return p;
        },
    });
    const publish = feed.publish.bind(feed);
    feed.publish = (profileId, ev) => {
        publish(profileId, ev);
        if (ev?.type !== 'chat' || ev.test || ev.metadata?.echo === true) return;   // sent by CertiFried (ingest.js)
        try { patterns.onChat(profileId, ev); } catch { /* best effort */ }
        games.onChat(profileId, ev).catch((err) => logger?.debug?.(`[StreamBotExtras] chat hook: ${err?.message}`));
    };

    const emotes = createEmoteWatch({ db: pool, prefix, io: box.io, raise, logger });
    const donorDrive = createDonorDrivePoller({ store, ingest: box.ingest, logger });
    const hooks = createHookFinder({ db: pool, prefix });
    return {
        games, cstore, signals, patterns, pronouns, emotes, donorDrive, hooks,
        start() { emotes.start(); donorDrive.start(); },
    };
}

export default { attachExtras };
