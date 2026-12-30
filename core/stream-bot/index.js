/*
 * Stream bot (Phase 1, "the engine"): the process-wide instance and the hooks the existing receivers call.
 * Design: docs/superpowers/specs/2026-11-19-stream-bot-design.md. Module map:
 *
 *   events.js      normalised event model + converters (pure)       conditions.js  triggers, conditions, cooldowns
 *   actions.js     action catalogue + validation                    engine.js      runs automations, logs runs
 *   render.js      action text through core/custom-command-vars.js  store.js       all SQL (table prefix for tests)
 *   ingest.js      event intake from the existing hooks             feed.js        live feed for the dashboard (SSE)
 *   realtime.js    WebSocket hub for Studio and overlays            pairing.js     device tokens and pairing codes
 *   webhook-out.js SSRF-safe webhook action                         tip-feeds.js   StreamElements / Streamlabs sockets
 *   scopes.js      the Stream bot Twitch grant + feature coverage   live.js        live io, linkable channels, health
 *   privacy.js     /privacy export and delete                       backfill.js    history from before a channel was linked
 *   studio.js      Phase 2: CertiFried Studio's state, OBS events and requests   sounds.js  Phase 2: the sound library
 *   twitch-auth.js the Stream bot grant's token, refreshed before use        helix.js   Twitch Helix calls (stream actions)
 *   kick-api.js    Kick public API (title, category, delete message)        stream-info.js {stream.*}, cached 60 s
 *   stream-actions.js clips, title, category, ads, raids, polls, predictions, announcements, shoutouts, chat clear/delete
 *   counters.js    Counter changed events (observed variable store)          timers.js / timer-job.js  timers (tokes_timers)
 *   overlays/      Phase 3: OBS overlays and alerts (alert box, chat, events, goal, counter, now playing, text and media)
 *   session.js / stream-numbers.js   what one stream is, its numbers, {session.*} and the "Stream is over" trigger
 *   devices/       Phase 5: lights (Studio's and Govee / LIFX cloud), Voicemeeter and Stream Deck actions and requests
 *   viewers/       viewer stats and loyalty points (H-747): records, watch time, points, ranks, the points commands
 *   youtube/       YouTube Live (H-741): live detection, chat through streamList, Super Chats, memberships, quota guard
 *   heart/         heart rate (Studio 0.2.14): the watch over Bluetooth through Studio, Pulsoid as a fallback; memory only
 *   watch/         Game watcher (2026-12-14): pictures of the game from OBS, saved examples, the live moment detector
 *   collab/        {collab.*}: who the streamer is playing with (Twitch Shared Chat and @names in the title)
 *   extras/        wave 3: more Twitch triggers, webhooks in, flow steps, combos, pronouns, emote changes, more games and currencies
 *   ai-chat/       Wave E: AI replies in chat (@mention, !ask) and the spoiler / backseat / harassment guard
 *   wave-h/ relay/ devapi/ mcp/   Wave H: activity log and editors glue, chat relay, developer event API, Studio's AI tools
 *
 *   getStreamBot()             → { store, feed, hub, engine, ingest, io, render, sounds, studio, auth, helix, kick, streamInfo,
 *                                  streamActions } (built on first use)
 *   startStreamBot(httpServer) the dashboard calls this once it listens: WebSocket endpoint, tip sockets,
 *                              interrupted-run cleanup
 *   onTwitch / onKick / onTip  fire-and-forget hooks for the existing receivers; never throw, never wait
 */
import { createStore } from './store.js';
import { createBackfill, createHelixFollowers } from './backfill.js';
import { createFeed } from './feed.js';
import { createHub, WS_PATH } from './realtime.js';
import { createEngine } from './engine.js';
import { createIngest } from './ingest.js';
import { createRenderer, createTargetFinder } from './render.js';
import { createLoginResolver } from './import/resolve-logins.js';
import { createIo } from './live.js';
import { createTipFeeds } from './tip-feeds.js';
import { createSoundLibrary } from './sounds.js';
import { createStudioServices } from './studio.js';
import * as viewerOptOuts from '../viewer-optouts.js';
import { createGrantAuth } from './twitch-auth.js';
import { createHelix } from './helix.js';
import { createKickApi } from './kick-api.js';
import { createStreamInfo, pickInfoChannel, twitchAppStreamInfo } from './stream-info.js';
import { createStreamActions } from './stream-actions.js';
import { createChannelTotals } from './channel-totals.js';
import { observeVariables, variableChangedEvent } from './counters.js';
import { noteChatLine } from './timers.js';
import { createRedemptionCounts, countForEvent } from '../twitch-redemption-counts.js';
import { saveOnStop } from '../shutdown.js';

let building = null;
let started = false;

async function build() {
    const [{ default: pool }, { default: encryption }, { default: logger }, { safeFetch }] = await Promise.all([
        import('../../utils/db.js'), import('../../utils/encryption.js'), import('../../utils/logger.js'), import('../../utils/safe-fetch.js'),
    ]);
    const store = createStore({ db: pool, encryption });
    // History backfill (backfill.js, 2026-11-22): linking a channel copies what CertiFried already stored about it from
    // before the link (Twitch analytics tables, Kick webhook log) into the event log, straight to the store: no automation,
    // feed, overlay, alert or chat. Twitch also lists the channel's followers from Helix (90 days). Every link path (stream-bot.js, stream-connect.js, auth-twitch-streambot.js) goes
    // through store.linkChannel, so wrapping it here covers them all.
    // Follower dates from Helix (moderator:read:followers, the Stream bot grant). box.auth is set further down, before any link.
    const followers = createHelixFollowers({ auth: { token: (...a) => box.auth.token(...a) }, logger });
    const backfill = createBackfill({ db: pool, store, logger, followers });
    const linkChannel = store.linkChannel;
    store.linkChannel = async (profileId, c) => {
        const r = await linkChannel(profileId, c);
        if (r?.ok && c?.platform && c?.platformUserId != null) backfill.soon(profileId, c.platform, c.platformUserId);
        return r;
    };
    // Every value write ({sdb:}/{db:}, Set a variable, Add to a counter) raises "Counter or variable changed" (counters.js).
    store.variableStore = observeVariables(store.variableStore, { onChange: (c) => box.ingest?.internal(c.profileId, variableChangedEvent(c)), logger });
    const feed = createFeed();
    const hub = createHub({ store, logger });
    // {tdb:} (the person named after a command): viewer records by login (box.viewers loads later), then Twitch Helix by login.
    const findTarget = createTargetFinder({
        viewerByLogin: (profileId, platform, login) => box.viewers?.vstore?.byLogin(profileId, login, platform) ?? null,
        resolveLogins: createLoginResolver(),
    });
    // {reward.count}: this viewer's redemptions of the reward (the !redeems rules), read only when a text uses it.
    const redemptionCounts = createRedemptionCounts({ db: pool });
    const render = createRenderer({ variableStore: store.variableStore, fetcher: (url) => safeFetch(url), findTarget,
        rewardCount: (ev) => countForEvent(redemptionCounts, ev),
        onError: (err) => logger.debug?.(`[StreamBot] template: ${err?.message}`) });
    const ignoreLogins = [process.env.TWITCH_BOT_USERNAME, process.env.TWITCH_USERNAME].filter(Boolean);
    const box = { store, feed, hub, render, logger, pool, backfill };
    let ownBotSync = () => false;   // the own-bot account set loads lazily (channel-basics/bot-accounts.js); no own bots until then
    import('./channel-basics/bot-accounts.js').then((m) => { ownBotSync = m.isOwnBotSync; }).catch(() => {});
    const io = createIo({ store, hub, ingest: { noteSent: (...a) => box.ingest?.noteSent(...a) }, logger });
    // Stream management (Phase 4 pulled forward): the grant's token refreshed before use, Helix and Kick calls, stream info.
    const auth = createGrantAuth({ store, logger });
    const helix = createHelix({ auth, logger });
    const kick = createKickApi();
    const streamInfo = createStreamInfo({ fetchers: { twitch: ({ channelId }) => twitchAppStreamInfo(channelId), kick: ({ channelId }) => kick.streamInfo(channelId),
        youtube: (c) => box.youtube?.service?.streamInfo(c) || null } });   // YouTube: the service's own state, no API call
    const totals = createChannelTotals({ store, helix, kick, youtube: (pid) => box.youtube?.service?.subscriberCount(pid) });   // followers and subs as the platforms say them
    const streamActions = createStreamActions({ helix, kick, streamInfo, sendChat: (m) => io.sendChat(m) });
    io.streamAction = (step, ctx) => streamActions.run(step, ctx);
    io.streamInfo = async (profileId, ev) => {
        const pick = pickInfoChannel(ev, await io.channelsFor(profileId).catch(() => []));
        return pick ? streamInfo.get({ profileId, ...pick }) : null;
    };
    const engine = createEngine({ store, render, io, logger });
    const ingest = createIngest({ store, engine, feed, hub, logger, ignoreLogins, onChatLine: noteChatLine,
        isOwnBot: (p, id, line) => ownBotSync(p, id, line), optouts: viewerOptOuts, runsServer: io.runsServer });
    const sounds = createSoundLibrary({ store });
    const studio = createStudioServices({ store, engine, ingest, sounds, logger });
    // Studio's music.* requests (music.overlay: the "CertiFried Music" source URL) go to song requests; the rest as before.
    let onRequest = (conn, method, params) => (String(method).startsWith('music.') && box.music ? box.music.service.onStudioRequest(conn, method, params) : studio.onRequest(conn, method, params));
    hub.use({ onState: studio.onState, onEvent: studio.onEvent, onRequest, onConnect: studio.onConnect });
    Object.assign(box, { io, engine, ingest, sounds, studio, auth, helix, kick, streamInfo, totals, streamActions });
    // One-off Studio jobs (studio-jobs.js, 2026-11-20): run when the streamer's Studio is connected, new enough and they are not live.
    try {
        const { ownerLiveCheck } = await import('./studio-jobs.js');
        await studio.attachJobs({ hub, isLive: ownerLiveCheck({ db: pool, store }) });
    } catch (err) {
        logger.warn?.(`[StreamBot] Studio jobs did not load: ${err?.message}`);
    }
    // Song requests through CertiFried's music pipeline (core/stream-bot/music, migration 457): the "Song requests" action,
    // the "Song changed" trigger and {music.*} variables register through the hooks in actions.js, events.js and render.js.
    try {
        const [{ createMusic }, { registerMusic }, actionsMod, eventsMod, renderMod] = await Promise.all([
            import('./music/index.js'), import('./music/register.js'), import('./actions.js'), import('./events.js'), import('./render.js'),
        ]);
        box.musicRef = { current: null };
        registerMusic({ musicRef: box.musicRef, actions: actionsMod, events: eventsMod, render: renderMod });
        box.music = createMusic({ db: pool, store, hub, ingest, encryption, logger });
        box.musicRef.current = box.music;
    } catch (err) {
        logger.warn?.(`[StreamBot] song requests did not load: ${err?.message}`);
    }
    // Lights, Voicemeeter and the Stream Deck (Phase 5; core/stream-bot/devices, migration 461): registers the light.* and
    // voicemeeter.* actions, runs cloud lights here (hub.dispatch for target 'studio' light actions) and answers Studio's
    // 'lights.*' and 'counters.*' requests. Before overlays, so the overlay request wrapper hands other methods on to it.
    try {
        const { attachDevices } = await import('./devices/index.js');
        box.devices = await attachDevices(box, { onRequest });
        onRequest = box.devices.onRequest;
    } catch (err) {
        logger.warn?.(`[StreamBot] devices did not load: ${err?.message}`);
    }
    // Viewer stats and loyalty points (H-747; core/stream-bot/viewers, migration 464): records from every published event,
    // the 5-minute watch-time sample (started in startStreamBot), the points actions, conditions, variables and rank-up trigger.
    try {
        const { attachViewers } = await import('./viewers/index.js');
        box.viewers = await attachViewers(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] viewers did not load: ${err?.message}`);
    }
    // YouTube Live (H-741; core/stream-bot/youtube, migration 470): chat, Super Chats, memberships and going live through the
    // YouTube Data API with the streamer's own Google sign-in. Wraps io.sendChat and io.streamAction (YouTube chat, delete) and
    // feed.publish (go-live hints); registers chat.timeout and chat.ban. Off (Connections says why) without GOOGLE_OAUTH_CLIENT_ID.
    try {
        const { attachYouTube } = await import('./youtube/index.js');
        box.youtube = await attachYouTube(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] YouTube did not load: ${err?.message}`);
    }
    // Heart rate (Studio 0.2.14; core/stream-bot/heart): Studio's 'heart.rate' readings, the optional Pulsoid fallback, the
    // "Heart rate" trigger, the "Heart rate now" condition and {heart.*}. Kept in memory only. Before the overlays, so their
    // request wrapper hands 'heart.*' on to this one; the Heart rate overlay reads box.heart when a page opens.
    try {
        const { attachHeart } = await import('./heart/index.js');
        box.heart = await attachHeart(box, { onRequest });
        onRequest = box.heart.onRequest;
    } catch (err) {
        logger.warn?.(`[StreamBot] heart rate did not load: ${err?.message}`);
    }
    // Overlays and alerts (Phase 3; core/stream-bot/overlays, migration 459): OBS browser-source pages fed over SSE. It wraps
    // hub.dispatch / hasDevice (target 'overlay'), feed.publish, ingest.twitch / kick (chat) and Studio's requests ('overlays.*').
    try {
        const { attachOverlays } = await import('./overlays/index.js');
        box.overlays = await attachOverlays(box, { onRequest });
    } catch (err) {
        logger.warn?.(`[StreamBot] overlays did not load: ${err?.message}`);
    }
    // This stream's numbers (stream-numbers.js): {session.*} and the "Stream is over" trigger. After the overlays: their store reads
    // the event log.
    try {
        const { attachStreamNumbers } = await import('./stream-numbers.js');
        box.numbers = await attachStreamNumbers(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] stream numbers did not load: ${err?.message}`);
    }
    // Bluesky (core/stream-bot/bluesky): the live badge and posts on a streamer's own account, with an app password they connect.
    try {
        const { attachBluesky } = await import('./bluesky/index.js');
        box.bluesky = await attachBluesky(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] Bluesky did not load: ${err?.message}`);
    }
    // Collab partners (2026-12-14; core/stream-bot/collab): {collab.text} {collab.names} {collab.links} {collab.channels} {collab.count} from Twitch
    // Shared Chat (the stored shared_chat events) and the @names in the stream title, without the profile's own channels.
    try {
        const { attachCollab } = await import('./collab/index.js');
        box.collab = await attachCollab(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] collab partners did not load: ${err?.message}`);
    }
    // Game watcher (2026-12-14; core/stream-bot/watch): the "Game watcher: a moment seen" trigger and the live detector (started in
    // startStreamBot, so only the bot process runs it). After the overlays: it reads the Game watcher overlay's settings.
    try {
        const { attachWatch } = await import('./watch/index.js');
        box.watch = await attachWatch(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] game watcher did not load: ${err?.message}`);
    }
    // Community (Wave 2 group B; core/stream-bot/community, migration 475): text to speech, quotes, chat games on points, the
    // loyalty store and media share. Registers its actions and trigger; reads box.viewers (points) and box.music (VOD-safe audio).
    try {
        const { attachCommunity } = await import('./community/index.js');
        box.community = await attachCommunity(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] community features did not load: ${err?.message}`);
    }
    // Wave 2 group A (core/stream-bot/control, 2026-11-20): moderation triggers and steps, conditions (live, time, category,
    // viewers, follow, stored value), action queues, on/off steps, rewards, marker / snooze / cancel raid / YouTube title,
    // reply, run program, first words, viewer arrived, viewer count, upcoming ad, goals, Kick extras and chat polls.
    try {
        const { attachControl } = await import('./control/index.js');
        box.control = await attachControl(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] control features did not load: ${err?.message}`);
    }
    // Wave 3 (core/stream-bot/extras, migration 483): extra Twitch triggers, Webhook received, run log / signals / lists, combos,
    // pyramids, pronouns, 7TV and BetterTTV emote changes, DonorDrive, auctions, emote bingo, vote kick, extra currencies.
    // After control: vote kick times out through box.control.twitch.
    try {
        const { attachExtras } = await import('./extras/index.js');
        box.extras = await attachExtras(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] wave 3 features did not load: ${err?.message}`);
    }
    // Wave 4 (core/stream-bot/wave4, migration 484): On a schedule, values that expire, viewer groups, pin / unpin, OBS read into
    // an argument, points to everyone chatting, active chatters and writing-system conditions, shoutout card, chat highlight,
    // confetti, countdown and wheel on stream. After extras.
    try {
        const { attachWave4 } = await import('./wave4/index.js');
        box.wave4 = await attachWave4(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] wave 4 features did not load: ${err?.message}`);
    }
    // Highlights (core/highlights, migration 485): per-minute chat counts and the stream lifecycle from every published event,
    // ranked moments after a Twitch or Kick stream ends, clips from the VOD, the owner's PC audio check (127.0.0.1:4651).
    try {
        const { attachHighlights } = await import('../highlights/index.js');
        box.highlights = await attachHighlights(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] highlights did not load: ${err?.message}`);
    }
    // Wave A (core/stream-bot/channel-basics, migration 503): own bot accounts (io.sendChat), auto ads, auto shoutouts, first-wave
    // VIPs, social posts in chat, the Whisper / tags / stopwatch steps. After wave 4 (the stopwatch joins its overlay frames).
    try {
        const { attachChannelBasics } = await import('./channel-basics/index.js');
        box.basics = await attachChannelBasics(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] wave A features did not load: ${err?.message}`);
    }
    // Wave B (core/stream-bot/moderation, migration 505): Lockdown, Sweep, the AutoMod queue, chat history, the participation gate,
    // trusted viewers and feature bans, mod pings and the shared ban list. Last: it wraps feed.publish and the engine's run gate.
    try {
        const { attachModeration } = await import('./moderation/index.js');
        box.moderation = await attachModeration(box);
        // A viewer who opted out of everything (core/viewer-optouts.js): their chat skips the feed, but not the moderation check.
        ingest.setPrivateChat?.((profileId, ev) => box.moderation.checkPrivateChat(profileId, ev));
    } catch (err) {
        logger.warn?.(`[StreamBot] wave B moderation did not load: ${err?.message}`);
    }
    // Wave C (core/stream-bot/effects, migration 506): the Effect board, channel point rewards from Studio Web with their rules, the
    // game vote, YouTube polls, and the steps CertiFried Studio 0.2.22 carries out (game servers, emulators, the game connector).
    try {
        const { attachEffects } = await import('./effects/index.js');
        box.effects = await attachEffects(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] wave C effects did not load: ${err?.message}`);
    }
    // Wave D (core/stream-bot/media): clip player and clip shoutouts, automatic clips, emote rain, !gif, weather, the away player,
    // Steam achievements, the word vote, social links, goal tiers and the custom widget's function calls. No tables of its own.
    try {
        const { attachMedia } = await import('./media/index.js');
        box.media = await attachMedia(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] wave D media did not load: ${err?.message}`);
    }
    // Wave E (core/stream-bot/ai-chat): AI replies to @mentions and !ask, and the spoiler / backseat / harassment guard. Free models
    // only (the core/twitch-ai.js local chain, Gemini only where the streamer allowed it). No tables of its own. After Wave D.
    try {
        const { attachAiChat } = await import('./ai-chat/index.js');
        box.ai = await attachAiChat(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] wave E AI chat did not load: ${err?.message}`);
    }
    // Wave F (core/stream-bot/tts, migration 509): text to speech 2 (voice tags, sound bites, saved voices, sources with minimums,
    // review, pause/mute/skip/replay, the extension panel backend) and remote overlay controls. After Wave E.
    try {
        const { attachTts } = await import('./tts/index.js');
        box.tts = await attachTts(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] wave F text to speech did not load: ${err?.message}`);
    }
    // Wave G (core/stream-bot/economy, migration 510): more points games, point drops, held bets (escrow), the inventory and trades,
    // loyalty tiers, the free season pass, point resets and !link. Loyalty points only; YouTube never earns or spends. After Wave F.
    try {
        const { attachEconomy } = await import('./economy/index.js');
        box.economy = await attachEconomy(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] wave G economy did not load: ${err?.message}`);
    }
    // Wave H (migration 511, wave-h-report.md). The relay and the developer API wrap feed.publish, so they come after Wave B moderation.
    // Wave H glue (core/stream-bot/wave-h): the activity log around the store's writes (#54), variable pack 2 for automations (#46),
    // commands past their end date (#45), scheduled giveaways and prize keys (#52).
    try {
        const { attachWaveH } = await import('./wave-h/index.js');
        box.waveH = await attachWaveH(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] wave H did not load: ${err?.message}`);
    }
    // The cross-platform chat relay (core/stream-bot/relay): Twitch, Kick, YouTube and one Discord channel. Off by default.
    try {
        const { attachRelay } = await import('./relay/index.js');
        box.relay = await attachRelay(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] wave H chat relay did not load: ${err?.message}`);
    }
    // The developer event API (core/stream-bot/devapi, stream_bot_api_keys): per-streamer keys, scoped and revocable.
    try {
        const { attachDevApi } = await import('./devapi/index.js');
        box.devapi = await attachDevApi(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] wave H developer API did not load: ${err?.message}`);
    }
    // CertiFried Studio 0.2.24's AI tools (core/stream-bot/mcp): answers Studio's 'mcp.call' / 'mcp.tools' (desktop app only, off by
    // default, write tools allowed one by one). Chains into the hub's onRequest itself.
    try {
        const { attachMcp } = await import('./mcp/index.js');
        box.mcp = await attachMcp(box);
    } catch (err) {
        logger.warn?.(`[StreamBot] wave H AI tools did not load: ${err?.message}`);
    }
    // Web Push (core/web-push): CertiFried Studio dropping its connection unexpectedly reaches the streamer's devices.
    try {
        const [{ studioDisconnectHook }, { ownerLiveCheck }] = await Promise.all([import('../web-push/studio-hook.js'), import('./studio-jobs.js')]);
        hub.use({ onDisconnect: studioDisconnectHook({ store, hub, isLive: ownerLiveCheck({ db: pool, store }) }) });
    } catch (err) {
        logger.warn?.(`[StreamBot] Studio push hook did not load: ${err?.message}`);
    }
    return box;
}

export function getStreamBot() {
    building ||= build().catch((err) => { building = null; throw err; });
    return building;
}

/** Start the realtime endpoint and tip sockets on the dashboard's HTTP server (once). */
export async function startStreamBot(server) {
    if (started) return;
    started = true;
    const sb = await getStreamBot();
    sb.hub.attach(server, WS_PATH);
    sb.store.failInterruptedRuns(new Date()).catch(() => {});
    sb.music?.service.boot(new Date()).catch(() => {});   // song requests: plays cut off by the restart, the VOD gate sweep
    sb.viewers?.service.start();                           // viewer watch time: a sample every 5 minutes while a channel is live
    sb.youtube?.service?.start();                          // YouTube Live: live checks and the chat reader (only when set up)
    sb.control?.service.start();                           // viewer count steps and upcoming ads (only for profiles that use them)
    sb.numbers?.start();                                   // this stream's viewers once a minute, and "Stream is over"
    sb.bluesky?.start().catch((err) => sb.logger?.warn?.(`[StreamBot] Bluesky did not start: ${err?.message}`));   // live badges and posts under way
    sb.extras?.start();                                    // 7TV / BetterTTV emote changes and DonorDrive (only sources and automations that use them)
    sb.highlights?.start();                                // highlights: the minute flush, the ranking tick and the PC audio job API
    sb.wave4?.start();                                     // the minute ticker: On a schedule automations and values that expire
    sb.basics?.start().catch((err) => sb.logger.warn?.(`[StreamBot] wave A did not start: ${err.message}`));   // auto ads tick, stopwatches
    sb.moderation?.start();                                // Wave B: the lockdown quiet check and sweep blocked-term expiry
    sb.effects?.start();                                   // Wave C: refunds of requests a restart cut off, game votes that end
    sb.media?.start();                                     // Wave D: word votes that end by themselves
    sb.tts?.start().catch((err) => sb.logger.warn?.(`[StreamBot] wave F did not start: ${err.message}`));   // TTS points a restart cut off
    sb.economy?.start();                                   // Wave G: held bets a restart cut off go back; drops, store refills, point resets
    sb.waveH?.start();                                     // Wave H: scheduled giveaways, commands past their end date, prize key sweep
    sb.community?.panel?.start();                          // the line-up Discord panels: a check a minute, and edits a few seconds after each change
    sb.heart?.start().catch((err) => sb.logger.warn?.(`[StreamBot] Pulsoid did not start: ${err.message}`));   // only profiles with a Pulsoid token
    sb.watch?.start();                                     // Game watcher: the live moment detector (does nothing without fresh pictures)
    sb.tipFeeds = createTipFeeds({ store: sb.store, ingest: sb.ingest, logger: sb.logger });
    sb.tipFeeds.start().catch((err) => sb.logger.warn?.(`[StreamBot] tip feeds did not start: ${err.message}`));
    sb.logger.info?.(`[StreamBot] realtime endpoint on ${WS_PATH}; tip feeds started`);
    saveOnStop('stream bot', () => Promise.all([sb.music?.service.close(), sb.highlights?.stop(), sb.youtube?.service?.stop()]));
}

const fire = (fn) => { getStreamBot().then(fn).catch(() => { /* the stream bot never breaks a receiver */ }); };

/** core/twitch-eventsub-manager.js handleNotification(). */
export function onTwitch(subType, event, specKey) { fire((sb) => sb.ingest.twitch(subType, event, specKey)); }
/** services/certifried-bot/kick-events.js. */
export function onKick(eventType, event) { fire((sb) => sb.ingest.kick(eventType, event)); }
/** Ko-fi (ref = server id), Throne (ref = creator username), Fourthwall (ref = server id), Buy Me a Coffee (ref = Discord user id). */
export function onTip(source, payload, ref) { fire((sb) => sb.ingest.tip(source, payload, ref)); }

/** Stream bot grant scopes for a Twitch user (EventSub eligibility). Empty set on any error. */
export async function streamBotScopesFor(twitchUserId) {
    try { return await (await getStreamBot()).store.grantScopesForTwitchUser(twitchUserId); } catch { return new Set(); }
}
/** Twitch channels linked to profiles (EventSub reconcile keeps their subscriptions). */
export async function streamBotTwitchChannels() {
    try { return await (await getStreamBot()).store.linkedTwitchChannels(); } catch { return []; }
}
/** Buy Me a Coffee: Discord users who turned it on as a stream-bot tip source (the poller polls them too). */
export async function streamBotBmacOwners() {
    try { return await (await getStreamBot()).store.bmacOwnersWithSource(); } catch { return []; }
}

export default { getStreamBot, startStreamBot, onTwitch, onKick, onTip, streamBotScopesFor, streamBotTwitchChannels, streamBotBmacOwners };
