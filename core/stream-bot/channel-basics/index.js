/*
 * Stream bot wave A (2026-11-23; competitor-gap-analysis.md items 1, 2, 16, 17, 18, 20, 21, 27, 33, 34, 42; wave-a-report.md).
 * "Commands, timers and channel basics". Module map:
 *
 *   defaults.js       the channel bot's ready-made commands (!uptime !game !title !followage !accountage !lurk !commands), built-ins
 *                     in services/certifried-bot/command-registry.js (no third command system)
 *   public-page.js    the public channel page /stream/bot/page/<key> (commands and info, no sign-in)
 *   auto-ads.js       ad breaks every N minutes while live, aware of Twitch's ad schedule and snoozes
 *   auto-shoutouts.js the auto shoutout list (first chat in a stream, or a raid; once per stream; native shoutout queue)
 *   bot-accounts.js   the streamer's own bot account on Twitch / Kick, with the shared CertiFried bot as the fallback
 *   channel-tools.js  stream tags, the stream schedule and whispers (Helix)
 *   timer-groups.js   timers that take turns (migration 503)
 *   steps.js          Whisper a viewer, Set the stream tags, Stopwatch on stream; {stopwatch.*}
 *   first-wave.js     first-wave VIPs for the stream (opt-in)
 *   social-chat.js    new X / Bluesky posts and YouTube uploads (from the existing feeds) in stream chat
 *   settings.js       the profile settings each of them keeps
 *   reward-commands.js one chat command per Twitch channel point reward (channel bot; 30-minute reward list refresh started here)
 *
 *   attachChannelBasics(box) → { tools, autoAds, shoutouts, firstWave, social, bots, steps, start(), stop() }
 *     Called once from core/stream-bot/index.js build(), after wave 4 (it adds the stopwatch to wave 4's overlay frames).
 *     Wraps io.sendChat (own bot first, shared bot as the fallback) and feed.publish (auto ads' hype hold, auto shoutouts,
 *     first-wave VIPs). startStreamBot() calls start(): the auto-ads tick and the stopwatches saved before a restart.
 */
import { createChannelTools } from './channel-tools.js';
import { createBasicsSteps } from './steps.js';
import { createAutoAds } from './auto-ads.js';
import { createAutoShoutouts } from './auto-shoutouts.js';
import { createFirstWave } from './first-wave.js';
import { createSocialChat, setSocialChat } from './social-chat.js';
import { primeBotAccounts } from './bot-accounts.js';
import { wrapSendChatWithOwnBot } from './own-bot-send.js';
import { createRewardCommandSync } from './reward-commands.js';

export async function attachChannelBasics(box) {
    const { store, feed, logger, pool, hub } = box;
    const prefix = store.prefix || 'stream_bot_';
    const [actionsMod, renderMod] = await Promise.all([import('../actions.js'), import('../render.js')]);
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotWaveA] ${msg}`, meta); } catch { /* ignore */ } };

    // Own bot accounts: every Twitch / Kick send of the stream bot tries the streamer's own bot first (the one routing layer,
    // own-bot-send.js; live.js sendChat is the shared bot only and is the fallback).
    let bots = null;
    try { bots = await primeBotAccounts(); } catch (err) { log('warn', `own bot accounts did not load: ${err?.message}`); }
    wrapSendChatWithOwnBot(box.io, { bots, ingest: { noteSent: (...a) => box.ingest?.noteSent(...a) } });

    const tools = createChannelTools({ helix: box.helix });
    const basics = createBasicsSteps({ tools, hub, store, helix: box.helix });
    for (const def of basics.steps) actionsMod.registerActionType(def);
    renderMod.registerTemplateVars(basics.vars);
    // A page that opens or reloads gets the stopwatches too (wave 4b asks wave 4's fx.framesFor on page open).
    const fx = box.wave4?.fx;
    if (fx?.framesFor) {
        const orig = fx.framesFor.bind(fx);
        fx.framesFor = (pid, overlay, opts) => [...orig(pid, overlay, opts), ...basics.framesFor(pid, overlay, opts)];
    }

    const twitch = box.control?.twitch || null;
    const autoAds = twitch ? createAutoAds({ db: pool, store, helix: box.helix, twitch, io: box.io, streamInfo: box.streamInfo, prefix, logger }) : null;
    /** null when the platform could not be asked. */
    const isLive = async (pid, platform, channelId) => { const i = await box.streamInfo.get({ profileId: pid, platform, channelId }).catch(() => null); return i ? !!i.live : null; };
    const shoutouts = createAutoShoutouts({ store, io: box.io, helix: box.helix, isLive, logger });
    const firstWave = twitch ? createFirstWave({ store, twitch, io: box.io, isLive: (pid, channelId) => isLive(pid, 'twitch', channelId), logger }) : null;
    const social = createSocialChat({ db: pool, io: box.io, streamInfo: box.streamInfo, prefix, logger });
    setSocialChat(social);

    const publish = feed.publish.bind(feed);
    feed.publish = (profileId, ev) => {
        publish(profileId, ev);
        try { autoAds?.onPublish(profileId, ev); } catch { /* best effort */ }
        Promise.resolve().then(() => shoutouts.onPublish(Number(profileId), ev)).catch(() => {});
        Promise.resolve().then(() => firstWave?.onPublish(Number(profileId), ev)).catch(() => {});
    };

    // Reward commands: the reward list of each Twitch channel with the switch on, every 30 minutes (the channel bot drops its cache).
    const rewardSync = twitch ? createRewardCommandSync({ db: pool, store, twitch, logger,
        onChange: (rowId) => { import('../../../services/certifried-bot/command-registry.js').then((m) => m.invalidateChannelCache(rowId)).catch(() => {}); } }) : null;

    return {
        tools, autoAds, shoutouts, firstWave, social, bots, steps: basics, rewardSync,
        async start() {
            autoAds?.start();
            rewardSync?.start();
            const n = await basics.restore(pool, prefix).catch(() => 0);
            if (n) log('info', `${n} stopwatch(es) carried on after the restart`);
        },
        stop() { autoAds?.stop(); rewardSync?.stop(); },
    };
}

export default { attachChannelBasics };
