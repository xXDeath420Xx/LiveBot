/*
 * Stream bot overlays: the overlay types, their settings, and which alert an event shows (pure; design §9).
 *
 *   OVERLAY_TYPES                 alerts, chat, events, goal, counter, nowplaying, canvas, scene, and the widgets train (hype train
 *                                 and sub train), tipjar, credits, emotewall, poll, labels, viewers, heartrate (Studio 0.2.14):
 *                                 label, the OBS source name
 *                                 CertiFried Studio gives it, and which overlay actions it carries out
 *   ALERT_KINDS                   the alert box's event types (follow, sub tier, resub months, gift count, Bits, raid,
 *                                 redemption, power-up, tip, hype train, watch streak, charity, Kick follow / sub / gift / Kicks,
 *                                 YouTube subscriber, Super Chat, Super Sticker, new member, member milestone and gift memberships)
 *   LABEL_KEYS                    the stream labels: latest follower, sub, tip, cheer, Kicks, raid and gifter; top cheer, donor and
 *                                 gifter; this stream's followers, subs, Bits, Kicks and tips; one goal's progress
 *   TWITCH_NEEDS                  which Twitch features (scopes.js TWITCH_FEATURES keys) a widget needs
 *   CHAT_PLATFORMS                what a Chat overlay can show (YouTube only reaches it once YouTube is set up, §13.1)
 *   alertKeyFor(ev, general)      the alert an event shows, or null
 *   alertAmount(key, ev)          the number a min-amount variation compares (tier, months, count, Bits, viewers …)
 *   pickVariation(alert, amount)  the alert's own settings with the highest matching variation laid over them
 *   defaultConfig(type)           what a new overlay starts with
 *   validateConfig(type, input, { mediaIds, soundIds })  → { ok, errors[], value }   a dashboard save
 *   withDefaults(type, stored)    stored JSON → complete settings (unknown keys dropped, bad values replaced)
 *   goalIncrement(metric, ev)     how much an event moves an automatic goal
 *   sampleFor(key)                the event a Test button shows for an alert
 *
 * Every overlay page is a transparent 1920×1080 canvas; widgets sit at one of nine positions with a margin. A scene screen
 * (`scene`) fills the canvas with the streamer's artwork (cover fit) and places everything in % of that artwork.
 * Wave 4b adds leaderboard and widget (their settings: types-wave4b.js). Tested in tests/stream-bot-overlays.test.js.
 * Studio Web hub (2026-11-22): `layout` places the profile's other overlays as boxes on one canvas (cleanLayout), and the alert
 * box may carry its own HTML, CSS and JavaScript (general.code, cleanAlertCode), run only in the sandboxed widget frame.
 * Tested in tests/studio-web-alerts-layout.test.js.
 * Wave D (2026-11-23): clips, vods, emoterain, gif, weather, steam, topwords and socials (types-wave-d.js), and goal tiers (a goal's
 * `tiers`, each running an automation when the goal reaches it). Tested in tests/wave-d-overlays.test.js.
 */
import { TIP_SOURCES } from '../events.js';
import { LEADERBOARD_DEFAULTS, WIDGET_DEFAULTS, WIDGET_CODE_LIMITS, cleanLeaderboard, cleanWidget, widgetBytes } from './types-wave4b.js';
import { WAVE_D_DEFAULTS, WAVE_D_TYPES, cleanWaveD, cleanGoalTiers } from './types-wave-d.js';
import { WATCH_DEFAULTS, cleanWatch } from '../watch/settings.js';
import { YT_BESIDE_NOTE } from '../youtube/policy.js';

export const POSITIONS = Object.freeze(['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right']);
export const POSITION_LABEL = Object.freeze({
    'top-left': 'Top left', top: 'Top centre', 'top-right': 'Top right', left: 'Middle left', center: 'Centre', right: 'Middle right',
    'bottom-left': 'Bottom left', bottom: 'Bottom centre', 'bottom-right': 'Bottom right',
});
/** Windows fonts only: the overlay loads nothing from outside CertiFried, and OBS runs on Windows. */
export const FONTS = Object.freeze({
    system: { label: 'Segoe UI (Windows default)', css: '"Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif' },
    bahnschrift: { label: 'Bahnschrift (condensed)', css: 'Bahnschrift, "Segoe UI", system-ui, sans-serif' },
    georgia: { label: 'Georgia (serif)', css: 'Georgia, "Times New Roman", serif' },
    mono: { label: 'Cascadia Mono (monospace)', css: '"Cascadia Mono", Consolas, monospace' },
    // Studio Web (2026-11-22): more fonts that ship with Windows 10 and 11, still nothing downloaded.
    arial: { label: 'Arial', css: 'Arial, "Segoe UI", system-ui, sans-serif' },
    verdana: { label: 'Verdana (wide)', css: 'Verdana, "Segoe UI", system-ui, sans-serif' },
    tahoma: { label: 'Tahoma', css: 'Tahoma, "Segoe UI", system-ui, sans-serif' },
    trebuchet: { label: 'Trebuchet MS', css: '"Trebuchet MS", "Segoe UI", system-ui, sans-serif' },
    franklin: { label: 'Franklin Gothic (bold headline)', css: '"Franklin Gothic Medium", "Arial Narrow", Arial, sans-serif' },
    impact: { label: 'Impact (heavy, tall)', css: 'Impact, "Arial Black", "Segoe UI", sans-serif' },
    comicsans: { label: 'Comic Sans MS (casual)', css: '"Comic Sans MS", "Segoe Print", "Segoe UI", sans-serif' },
    print: { label: 'Segoe Print (handwritten)', css: '"Segoe Print", "Comic Sans MS", "Segoe UI", sans-serif' },
    palatino: { label: 'Palatino Linotype (book serif)', css: '"Palatino Linotype", "Book Antiqua", Georgia, serif' },
    courier: { label: 'Courier New (typewriter)', css: '"Courier New", Courier, monospace' },
});
export const LAYOUTS = Object.freeze(['stacked', 'side', 'banner', 'over', 'text']);
export const LAYOUT_LABEL = Object.freeze({ stacked: 'Image above the text', side: 'Image beside the text', banner: 'Lower-third banner', over: 'Text over the image', text: 'Text only' });
export const ANIMATIONS = Object.freeze(['rise', 'fade', 'pop', 'slide', 'none']);
export const ANIMATION_LABEL = Object.freeze({ rise: 'Rise in', fade: 'Fade', pop: 'Scale in', slide: 'Slide from the side', none: 'No animation' });
/** How an alert leaves (Studio Web, 2026-11-22). 'fadeup' is the leave every alert had before. */
export const EXIT_ANIMATIONS = Object.freeze(['fadeup', 'fade', 'sink', 'shrink', 'slide', 'none']);
export const EXIT_ANIMATION_LABEL = Object.freeze({ fadeup: 'Fade upwards', fade: 'Fade', sink: 'Sink and fade', shrink: 'Scale out', slide: 'Slide to the side', none: 'Disappear at once' });
export const PLATES = Object.freeze(['none', 'soft', 'solid']);
export const PLATE_LABEL = Object.freeze({ none: 'No background (text shadow only)', soft: 'Soft dark panel', solid: 'Solid dark panel' });

export const OVERLAY_TYPES = Object.freeze([
    { type: 'alerts', label: 'Alert box', sourceName: 'CertiFried Alerts', capabilities: ['alert', 'show'], audio: true,
        description: 'Follows, subs, Bits, raids, tips and more, one at a time, with your images, sounds and wording.' },
    { type: 'chat', label: 'Chat', sourceName: 'CertiFried Chat', capabilities: ['show'], audio: false,
        description: 'Twitch and Kick chat together, with badges and emotes. Deleted messages and banned viewers disappear.' },
    { type: 'events', label: 'Recent events', sourceName: 'CertiFried Events', capabilities: ['show'], audio: false,
        description: 'A short list of the latest follows, subs, Bits, raids and tips.' },
    { type: 'goal', label: 'Goal bar', sourceName: 'CertiFried Goal', capabilities: ['show'], audio: false,
        description: 'Progress towards a follower, sub, Bits or tip goal, counted from your events or set by hand.' },
    { type: 'counter', label: 'Counter', sourceName: 'CertiFried Counter', capabilities: ['show'], audio: false,
        description: 'A stream bot counter or value on screen, such as Deaths or Dabs, updated the moment it changes.' },
    { type: 'nowplaying', label: 'Now playing', sourceName: 'CertiFried Now Playing', capabilities: ['show'], audio: false,
        description: 'The song request playing now: the same card as the music player, shown on its own.' },
    { type: 'canvas', label: 'Text and media', sourceName: 'CertiFried Canvas', capabilities: ['show'], audio: true,
        description: 'An empty layer for the Show text and Show an image or video actions.' },
    { type: 'scene', label: 'Scene screen', sourceName: 'CertiFried Scene', capabilities: ['show'], audio: false,
        description: 'A full-screen starting soon, be right back or ending screen: your artwork, a title, a scrolling line, a countdown and weather effects.' },
    { type: 'train', label: 'Hype train and sub train', sourceName: 'CertiFried Hype Train', capabilities: ['show'], audio: false,
        description: 'A bar for a Twitch hype train, and a sub train that counts subs and gifts arriving close together on Twitch, Kick and YouTube.' },
    { type: 'tipjar', label: 'Tip jar', sourceName: 'CertiFried Tip Jar', capabilities: ['show'], audio: false,
        description: 'A jar that fills with coins as tips, Bits, Super Chats and Kicks arrive, towards a target you set.' },
    { type: 'credits', label: 'End credits', sourceName: 'CertiFried Credits', capabilities: ['show'], audio: false,
        description: 'Credits that roll for this stream: followers, subs, gifters, raiders, cheerers, tippers and mods.' },
    { type: 'emotewall', label: 'Emote wall', sourceName: 'CertiFried Emote Wall', capabilities: ['show'], audio: false,
        description: 'Emotes from chat float up the screen: Twitch and Kick emotes, and 7TV, BTTV and FFZ ones.' },
    { type: 'poll', label: 'Polls and predictions', sourceName: 'CertiFried Poll', capabilities: ['show'], audio: false,
        description: 'Twitch polls and predictions as they run, and chat polls you start here that Twitch, Kick and YouTube chat vote in.' },
    { type: 'labels', label: 'Stream labels', sourceName: 'CertiFried Labels', capabilities: ['show'], audio: false,
        description: 'Latest follower, latest sub, latest tip and top cheer as text, each one also as a plain text address.' },
    { type: 'viewers', label: 'Viewer count', sourceName: 'CertiFried Viewers', capabilities: ['show'], audio: false,
        description: 'How many people are watching on Twitch, Kick and YouTube, added up or one by one.' },
    { type: 'heartrate', label: 'Heart rate', sourceName: 'CertiFried Heart Rate', capabilities: ['show'], audio: false,
        description: 'Your heart rate from your watch, through CertiFried Studio: the number, a heart that beats with it and a graph.' },
    // Wave 3 (W3.10; extra-widgets.js).
    { type: 'boss', label: 'Stream Boss', sourceName: 'CertiFried Stream Boss', capabilities: ['show'], audio: false,
        description: 'A boss with a health bar. Follows, subs, Bits, Kicks, raids and tips hit it; whoever lands the last hit becomes the next boss.' },
    { type: 'sponsors', label: 'Sponsors', sourceName: 'CertiFried Sponsors', capabilities: ['show'], audio: false,
        description: 'Your sponsors or partners in turn: a logo from your media and a line of text, each for a few seconds.' },
    // Proxy members (core/proxy, 2026-12-28): who is at the front of the streamer's plural system.
    { type: 'front', label: 'Who is fronting', sourceName: 'CertiFried Fronting', capabilities: ['show'], audio: false,
        description: 'For plural systems: who is at the front now, from your CertiFried proxy members, with pictures and pronouns. It changes the moment you switch.' },
    { type: 'clock', label: 'Clock', sourceName: 'CertiFried Clock', capabilities: ['show'], audio: false,
        description: 'The time, and the date if you like, in your time zone or the PC\'s own.' },
    // Wave 4b (types-wave4b.js; core/stream-bot/wave4b).
    { type: 'leaderboard', label: 'Leaderboard', sourceName: 'CertiFried Leaderboard', capabilities: ['show'], audio: false,
        description: 'Your top viewers by points, watch time, messages, Bits, Kicks, tips or gifted subs: all time, this stream, this week or this month.' },
    { type: 'widget', label: 'Custom widget', sourceName: 'CertiFried Widget', capabilities: ['show'], audio: true,
        description: 'Your own HTML, CSS and JavaScript, fed your events, chat and values. It runs walled off from CertiFried and the internet.' },
    // Studio Web hub (2026-11-22): several of your overlays placed on one 1920×1080 canvas, so OBS needs one browser source.
    { type: 'layout', label: 'Layout', sourceName: 'CertiFried Layout', capabilities: [], audio: true,
        description: 'Place your other overlays (alert box, goals, chat, labels and the rest) on one 1920 × 1080 canvas by dragging them, and add a single browser source to OBS.' },
    // Wave D (types-wave-d.js; core/stream-bot/media).
    { type: 'clips', label: 'Clip player', sourceName: 'CertiFried Clips', capabilities: [], audio: true,
        description: 'Plays a clip of the channel you shout out with !so, replays clips CertiFried makes when chat goes wild, and can rotate your own clips between scenes.' },
    { type: 'vods', label: 'Away screen player', sourceName: 'CertiFried Away Player', capabilities: [], audio: true,
        description: 'Your highlights or past broadcasts back to back, for a be right back or away scene.' },
    { type: 'emoterain', label: 'Emote rain', sourceName: 'CertiFried Emote Rain', capabilities: [], audio: false,
        description: "Chat's emotes rain down the screen and burst when chat spams one, on raids or subs you pick, or from an automation." },
    { type: 'gif', label: 'GIFs from chat', sourceName: 'CertiFried GIFs', capabilities: [], audio: false,
        description: 'Shows the GIF a viewer finds with !gif for a few seconds. Rated G, with cooldowns you set.' },
    { type: 'weather', label: 'Weather and time', sourceName: 'CertiFried Weather', capabilities: [], audio: false,
        description: 'The weather right now at a place you pick, and the time there.' },
    { type: 'steam', label: 'Steam achievements', sourceName: 'CertiFried Steam', capabilities: [], audio: false,
        description: 'Achievement progress for the Steam game you are playing, and each new one as you unlock it.' },
    { type: 'topwords', label: 'Top words', sourceName: 'CertiFried Top Words', capabilities: [], audio: false,
        description: 'A live ranking of the words or numbers chat types while a word vote is open.' },
    { type: 'socials', label: 'Social links', sourceName: 'CertiFried Socials', capabilities: [], audio: false,
        description: "Your handles with each platform's icon, in a row or one at a time, in your font and colours." },
    // 2026-12-13 (Maple's cart-hit counter): shows nothing; sends a small picture of the game to CertiFried (core/stream-bot/watch).
    { type: 'watch', label: 'Game watcher', sourceName: 'CertiFried Game Watcher', capabilities: [], audio: false,
        description: 'Sends a small picture of your game to CertiFried each second, through OBS on your PC, so automations can save examples of moments like getting hit by the cart. Shows nothing on stream.' },
]);
const TYPE = new Map(OVERLAY_TYPES.map((t) => [t.type, t]));
export const overlayType = (t) => TYPE.get(t) || null;
export const isOverlayType = (t) => TYPE.has(t);
/** Overlay types a capability is carried out on ('alert': the overlay.alert action; 'show': text and media). */
export const typesFor = (capability) => OVERLAY_TYPES.filter((t) => t.capabilities.includes(capability)).map((t) => t.type);

export const LIMITS = Object.freeze({
    overlays: 200, name: 80, template: 300, variations: 10, durationMs: [2000, 30000], volume: [0, 100], fontSize: [16, 120],
    margin: [0, 400], width: [160, 1920], chatMessages: [1, 50], chatFade: [0, 600], events: [1, 20], goalTarget: [1, 1e9], gapMs: [0, 5000],
    ttsMin: [0, 1e6], ttsChars: 200, mediaScale: [10, 200], textDelayMs: [0, 5000], contains: 60,
});

/** Scene screens (type `scene`): a title style, effect ranges, and the most glows. Positions are % of the artwork. */
export const TITLE_STYLES = Object.freeze(['plain', 'glow', 'shimmer']);
export const TITLE_STYLE_LABEL = Object.freeze({ plain: 'Plain, with a shadow', glow: 'Glowing', shimmer: 'Glowing, with a moving shine' });
export const GLOW_STYLES = Object.freeze(['pulse', 'flicker', 'lantern']);
export const GLOW_STYLE_LABEL = Object.freeze({ pulse: 'Slow pulse', flicker: 'Pulse and flicker (eyes)', lantern: 'Fast flicker (flame)' });
export const SCENE_LIMITS = Object.freeze({
    title: 80, subtitle: 160, socials: 200, glows: 6, titleSize: [24, 200], subtitleSize: [12, 80], pct: [0, 100], size: [0.5, 30],
    kenBurnsScale: [100, 130], kenBurnsSec: [5, 120], marqueeSec: [4, 120], minutes: [1, 180], embers: [0, 150], effect: [0, 100], grain: [0, 30],
});
/** Layout (type `layout`): boxes on the 1920×1080 canvas, each showing one of the profile's other overlays at that size. */
export const LAYOUT_LIMITS = Object.freeze({ items: 16, width: 1920, height: 1080, min: 40 });

/**
 * The alert box's own HTML, CSS and JavaScript (general.code). When it is on, the overlay page draws nothing itself: each
 * alert is passed as plain data to the streamer's code, which runs only in the sandboxed widget frame
 * (core/stream-bot/wave4b/widgets.js, CertiFried.on('alert') and 'alert_end'). Sounds and read-aloud still play in the page.
 */
export const ALERT_CODE_EXAMPLE = Object.freeze({
    html: '<div id="alert" hidden>\n  <div id="pic"></div>\n  <p id="title"></p>\n  <p id="detail"></p>\n  <p id="msg"></p>\n</div>',
    css: '#alert { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); text-align: center; color: #fff;\n  font: 700 52px "Segoe UI", sans-serif; text-shadow: 0 2px 10px #000; }\n#alert[hidden] { display: none; }\n#pic img, #pic video { max-width: 520px; max-height: 380px; }\n#detail, #msg { margin: 8px 0 0; font-size: 28px; font-weight: 500; }\n.in { animation: in 500ms ease-out both; }\n@keyframes in { from { opacity: 0; transform: translate(-50%, -40%); } }',
    js: "CertiFried.on('alert', function (a) {\n  var box = document.getElementById('alert');\n  var pic = document.getElementById('pic');\n  document.getElementById('title').textContent = a.title;\n  document.getElementById('detail').textContent = a.detail || '';\n  document.getElementById('msg').textContent = a.message || '';\n  pic.textContent = '';\n  if (a.media) {\n    var m = document.createElement(a.media.kind === 'video' ? 'video' : 'img');\n    m.src = a.media.src;\n    if (a.media.kind === 'video') { m.autoplay = true; m.muted = true; }\n    pic.appendChild(m);\n  }\n  box.hidden = false;\n  box.classList.remove('in'); void box.offsetWidth; box.classList.add('in');\n});\nCertiFried.on('alert_end', function () { document.getElementById('alert').hidden = true; });",
});

export const NOWPLAYING_BACKGROUNDS = Object.freeze(['panel', 'cover']);
export const NOWPLAYING_BACKGROUND_LABEL = Object.freeze({ panel: 'Dark panel', cover: 'The song\'s cover art, blurred, under a dark wash' });

// ── alerts ─────────────────────────────────────────────────────────────────────────────────

const f = (label, opts) => ({ label, ...opts });
export const ALERT_KINDS = Object.freeze({
    follow: f('Follow (Twitch)', { platform: 'twitch', amountLabel: null, message: '{user.name} followed', detail: '' }),
    sub: f('Subscription (Twitch)', { platform: 'twitch', amountLabel: 'Tier at least (1, 2 or 3)', message: '{user.name} subscribed', detail: 'Tier {tier}' }),
    resub: f('Resubscription (Twitch)', { platform: 'twitch', amountLabel: 'Months at least', message: '{user.name} resubscribed', detail: '{months} months', showMessage: true }),
    gift_sub: f('Gift subs (Twitch)', { platform: 'twitch', amountLabel: 'Gifts at least', message: '{user.name} gifted {count} subs', detail: '' }),
    cheer: f('Bits (Twitch)', { platform: 'twitch', amountLabel: 'Bits at least', message: '{user.name} cheered {amount} Bits', detail: '', showMessage: true, ttsCapable: true }),
    raid: f('Raid (Twitch)', { platform: 'twitch', amountLabel: 'Viewers at least', message: '{user.name} is raiding', detail: 'with {viewers} viewers' }),
    redemption: f('Channel points (Twitch)', { platform: 'twitch', amountLabel: 'Cost at least', message: '{user.name} redeemed {reward}', detail: '', showMessage: true }),
    powerup: f('Power-up (Twitch)', { platform: 'twitch', amountLabel: 'Bits at least', message: '{user.name} used a {powerup}', detail: '' }),
    tip: f('Tip', { platform: 'tips', amountLabel: 'Amount at least', message: '{user.name} tipped {amount} {currency}', detail: '', showMessage: true, ttsCapable: true }),
    hype_train: f('Hype train (Twitch)', { platform: 'twitch', amountLabel: 'Level at least', message: 'Hype train level {level}', detail: '' }),
    watch_streak: f('Watch streak (Twitch)', { platform: 'twitch', amountLabel: 'Streams at least', message: '{user.name} watched {amount} streams in a row', detail: '', showMessage: true }),
    charity: f('Charity donation (Twitch)', { platform: 'twitch', amountLabel: 'Amount at least', message: '{user.name} gave {amount} {currency} to charity', detail: '' }),
    kick_follow: f('Follow (Kick)', { platform: 'kick', amountLabel: null, message: '{user.name} followed', detail: '' }),
    kick_sub: f('Subscription (Kick)', { platform: 'kick', amountLabel: 'Months at least', message: '{user.name} subscribed', detail: '' }),
    kick_gift: f('Gift subs (Kick)', { platform: 'kick', amountLabel: 'Gifts at least', message: '{user.name} gifted {count} subs', detail: '' }),
    kicks: f('Kicks (Kick)', { platform: 'kick', amountLabel: 'Kicks at least', message: '{user.name} sent {amount} Kicks', detail: '', showMessage: true, ttsCapable: true }),
    // YouTube (design §13.10). The editor lists them only when YouTube is set up on the server (youtube/config.js).
    yt_subscriber: f('Subscriber (YouTube)', { platform: 'youtube', amountLabel: null, message: '{user.name} subscribed', detail: '' }),
    yt_superchat: f('Super Chat (YouTube)', { platform: 'youtube', amountLabel: 'Amount at least', message: '{user.name} sent {amount} {currency}', detail: '', showMessage: true, ttsCapable: true }),
    yt_sticker: f('Super Sticker (YouTube)', { platform: 'youtube', amountLabel: 'Amount at least', message: '{user.name} sent a Super Sticker', detail: '{amount} {currency}' }),
    yt_member: f('New member (YouTube)', { platform: 'youtube', amountLabel: null, message: '{user.name} became a member', detail: '{tier}' }),
    yt_milestone: f('Member milestone (YouTube)', { platform: 'youtube', amountLabel: 'Months at least', message: '{user.name} has been a member for {months} months', detail: '', showMessage: true }),
    yt_gift: f('Gift memberships (YouTube)', { platform: 'youtube', amountLabel: 'Gifts at least', message: '{user.name} gifted {count} memberships', detail: '' }),
});
export const ALERT_KEYS = Object.freeze(Object.keys(ALERT_KINDS));
/** Alert kinds the editor offers: the YouTube ones only when YouTube is set up (youtubeBotConfig().enabled). */
export const alertKeysFor = ({ youtube = false } = {}) => ALERT_KEYS.filter((k) => youtube || ALERT_KINDS[k].platform !== 'youtube');
/** Platforms a Chat overlay can show. */
export const CHAT_PLATFORMS = Object.freeze(['twitch', 'kick', 'youtube']);

/** The alert an event shows (null: none). Test events from the automation editor are not alerts. */
export function alertKeyFor(ev, general = {}) {
    if (!ev || ev.test) return null;
    const p = ev.platform;
    const m = ev.metadata || {};
    switch (ev.type) {
        case 'follow': return p === 'twitch' ? 'follow' : p === 'kick' ? 'kick_follow' : p === 'youtube' ? 'yt_subscriber' : null;
        case 'watch_streak': return p === 'twitch' ? 'watch_streak' : null;
        case 'charity': return p === 'twitch' ? 'charity' : null;
        case 'kicks.gifted': return p === 'kick' ? 'kicks' : null;   // core/stream-bot/control/events.js
        case 'sub':
            if (p === 'kick') return 'kick_sub';
            if (p !== 'twitch') return null;
            return m.isGift && !general.showGiftedSubs ? null : 'sub';
        case 'resub': return p === 'twitch' ? 'resub' : p === 'kick' ? 'kick_sub' : null;
        case 'gift_sub': return p === 'twitch' ? 'gift_sub' : p === 'kick' ? 'kick_gift' : p === 'youtube' ? 'yt_gift' : null;
        case 'cheer': return p === 'twitch' ? 'cheer' : null;
        case 'raid': return p === 'twitch' ? 'raid' : null;
        case 'redemption': return p === 'twitch' ? 'redemption' : null;
        case 'bits.used': return p === 'twitch' && (m.kind === 'power_up' || m.kind === 'custom_power_up') ? 'powerup' : null;
        case 'tip':
            // YouTube Super Chats and Super Stickers have their own alert (§13.10); Jewels stay a tip alert, like the other tip services.
            if (p === 'youtube') return m.kind === 'super_chat' ? 'yt_superchat' : m.kind === 'super_sticker' ? 'yt_sticker' : 'tip';
            return TIP_SOURCES.includes(p) ? 'tip' : null;
        case 'membership':
            if (p !== 'youtube') return null;
            if (m.kind === 'milestone') return 'yt_milestone';
            if (m.kind === 'gift') return general.showGiftedSubs ? 'yt_member' : null;   // a gift shows once, as Gift memberships
            return 'yt_member';
        case 'hype_train.begin': case 'hype_train.end': return p === 'twitch' ? 'hype_train' : null;
        default: return null;
    }
}

const num = (v) => { const n = typeof v === 'number' ? v : Number.parseFloat(v); return Number.isFinite(n) ? n : null; };
export function tierNumber(t) {
    const s = String(t ?? '').toLowerCase();
    if (s === 'prime') return 1;
    if (/^[123]000$/.test(s)) return Number(s[0]);
    return num(s) ?? 1;
}

/** The number an alert's variations compare against. */
export function alertAmount(key, ev) {
    const m = ev?.metadata || {};
    switch (key) {
        case 'sub': return tierNumber(m.tier);
        case 'resub': return num(m.months) ?? num(ev.amount) ?? 0;
        case 'kick_sub': return num(m.months) ?? num(ev.amount) ?? 1;
        case 'yt_milestone': return num(m.months) ?? num(ev.amount) ?? 1;
        case 'yt_gift': return num(m.count) ?? num(ev.amount) ?? 1;
        case 'yt_member': return 0;
        case 'hype_train': return num(m.level) ?? num(ev.amount) ?? 1;
        case 'watch_streak': return num(m.streak) ?? num(ev.amount) ?? 0;
        case 'follow': case 'kick_follow': case 'yt_subscriber': return 0;
        default: return num(ev?.amount) ?? 0;
    }
}

const VARIATION_FIELDS = ['message', 'detail', 'media', 'sound', 'layout', 'durationMs', 'animation', 'exitAnimation', 'font'];
/**
 * Does a variation apply? (Studio Web, 2026-11-22: StreamElements / Streamlabs variation conditions.)
 *   min        the amount is at least this (tier, months, gifts, Bits, viewers, money ...)
 *   max        and at most this ('' or absent: no upper limit), so min = max is "exactly" and min..max a range
 *   contains   the viewer's message contains this text (any case; '': any message)
 *   chance     1-100: the share of matching alerts that use it (100 or absent: always)
 */
export function variationMatches(v, amount, { message = '', rand = Math.random } = {}) {
    const a = Number(amount);
    if (!(a >= Number(v.min))) return false;
    if (v.max !== '' && v.max != null && Number.isFinite(Number(v.max)) && a > Number(v.max)) return false;
    if (v.contains && !String(message || '').toLowerCase().includes(String(v.contains).toLowerCase())) return false;
    const chance = v.chance === '' || v.chance == null ? 100 : Number(v.chance);
    if (chance < 100 && !(Number(rand()) * 100 < chance)) return false;
    return true;
}
/**
 * The alert's settings with the best matching variation laid over them: the highest minimum wins; on a tie, the one with a
 * message condition, then the narrower range, then the first in the list. ctx { message, rand } (see variationMatches).
 */
export function pickVariation(alert, amount, ctx = {}) {
    const base = { ...alert, variation: null };
    delete base.variations;
    const span = (v) => (v.max === '' || v.max == null ? Infinity : Number(v.max) - Number(v.min));
    const list = (alert.variations || []).map((v, i) => ({ ...v, index: i })).filter((v) => variationMatches(v, amount, ctx))
        .sort((a, b) => b.min - a.min || (b.contains ? 1 : 0) - (a.contains ? 1 : 0) || span(a) - span(b) || a.index - b.index);
    const v = list[0];
    if (!v) return base;
    for (const k of VARIATION_FIELDS) if (v[k] !== undefined && v[k] !== null && v[k] !== '') base[k] = v[k];
    base.variation = v.index;
    return base;
}

/** The event a Test button shows (invented viewers, like the stream bot's own samples). */
export function sampleFor(key, amount = null) {
    const fan = { id: '100000001', login: 'maplefan_88', name: 'MapleFan_88', roles: ['subscriber'] };
    const yt = { id: 'UCmApLeFaN0000000000000a', login: 'maplefan_88', name: 'MapleFan_88', roles: ['subscriber'] };
    const base = { channelId: null, user: fan, amount: null, currency: null, message: null, metadata: {}, occurredAt: new Date(), dedupeKey: null, raw: null };
    const ev = (platform, type, o = {}) => ({ ...base, platform, type, ...o, metadata: { ...(o.metadata || {}) } });
    const a = (d) => (amount == null ? d : amount);
    switch (key) {
        case 'follow': return ev('twitch', 'follow');
        case 'sub': return ev('twitch', 'sub', { metadata: { tier: `${Math.min(3, Math.max(1, Math.round(a(1))))}000`, isGift: false } });
        case 'resub': return ev('twitch', 'resub', { amount: a(7), currency: 'months', message: 'Seven months already!', metadata: { tier: '1000', months: a(7) } });
        case 'gift_sub': return ev('twitch', 'gift_sub', { amount: a(5), currency: 'subs', metadata: { tier: '1000', count: a(5) } });
        case 'cheer': return ev('twitch', 'cheer', { amount: a(500), currency: 'bits', message: 'Good luck on the boss' });
        case 'raid': return ev('twitch', 'raid', { user: { id: '100000002', login: 'bramblebyte_live', name: 'BrambleByte_Live', roles: [] }, amount: a(42), currency: 'viewers', metadata: { viewers: a(42) } });
        case 'redemption': return ev('twitch', 'redemption', { amount: a(500), currency: 'points', message: 'Play the sad trombone', metadata: { reward: 'Sound alert' } });
        case 'powerup': return ev('twitch', 'bits.used', { amount: a(100), currency: 'bits', message: 'Big text for a big win', metadata: { kind: 'power_up', powerUp: 'message_effect' } });
        case 'tip': return ev('streamelements', 'tip', { user: { id: null, login: null, name: 'Juniper', roles: [] }, amount: a(5), currency: 'USD', message: 'Coffee is on me' });
        case 'hype_train': return ev('twitch', 'hype_train.begin', { user: null, amount: a(1), currency: 'level', metadata: { level: a(1) } });
        case 'kick_follow': return ev('kick', 'follow', { user: { id: '200000001', login: 'pipsqueak', name: 'Pipsqueak', roles: [] } });
        case 'kick_sub': return ev('kick', 'sub', { user: { id: '200000001', login: 'pipsqueak', name: 'Pipsqueak', roles: ['subscriber'] }, metadata: { months: a(1) } });
        case 'kick_gift': return ev('kick', 'gift_sub', { user: { id: '200000001', login: 'pipsqueak', name: 'Pipsqueak', roles: [] }, amount: a(3), currency: 'subs', metadata: { count: a(3) } });
        case 'watch_streak': return ev('twitch', 'watch_streak', { amount: a(5), currency: 'streams', message: 'Five in a row', metadata: { streak: a(5), points: 450 } });
        case 'charity': return ev('twitch', 'charity', { amount: a(10), currency: 'USD', metadata: { charity: 'Maple Hollow Food Bank' } });
        case 'kicks': return ev('kick', 'kicks.gifted', { user: { id: '200000001', login: 'pipsqueak', name: 'Pipsqueak', roles: [] }, amount: a(100), currency: 'kicks', message: 'w', metadata: { gift: 'Rage Quit' } });
        case 'yt_subscriber': return ev('youtube', 'follow', { user: { ...yt, roles: [] }, metadata: { subscriber: true } });
        case 'yt_superchat': return ev('youtube', 'tip', { user: yt, amount: a(5), currency: 'USD', message: 'Coffee is on me', metadata: { kind: 'super_chat', display: '$5.00' } });
        case 'yt_sticker': return ev('youtube', 'tip', { user: yt, amount: a(2), currency: 'USD', metadata: { kind: 'super_sticker', display: '$2.00' } });
        case 'yt_member': return ev('youtube', 'membership', { user: yt, metadata: { kind: 'new', tier: 'Lantern Club', months: 1, isGift: false } });
        case 'yt_milestone': return ev('youtube', 'membership', { user: yt, amount: a(6), currency: 'months', message: 'Half a year already', metadata: { kind: 'milestone', tier: 'Lantern Club', months: a(6), isGift: false } });
        case 'yt_gift': return ev('youtube', 'gift_sub', { user: yt, amount: a(5), currency: 'subs', metadata: { count: a(5), tier: 'Lantern Club' } });
        default: return null;
    }
}

// ── defaults ───────────────────────────────────────────────────────────────────────────────

function defaultAlert(key) {
    const k = ALERT_KINDS[key];
    return {
        enabled: true, layout: 'stacked', animation: 'rise', exitAnimation: 'fadeup', message: k.message, detail: k.detail || '', showMessage: !!k.showMessage,
        media: '', sound: '', volume: 70, durationMs: 6000, tts: false, ttsMin: 0, mediaScale: 100, textDelayMs: 0,
        // Studio Web (2026-11-22): this alert's own look. font '' and ownColors false use the alert box's.
        font: '', ownColors: false, textColor: '#ffffff', accentColor: '#b4e04f', variations: [],
    };
}

/** The kinds of goal that show a real number, and where goal-numbers.js reads it: totals (channel-totals.js) added up, or the streamer's own goal on Twitch. */
export const GOAL_READS = Object.freeze({
    all_followers: { totals: ['twitch.followers'] }, all_subs: { totals: ['twitch.subs', 'kick.subs'] }, all_youtube: { totals: ['youtube.subs'] },
    twitch_followers: { goal: ['followers'] }, twitch_subs: { goal: ['subs'] }, twitch_bits: { goal: ['bits', 'cheerers'] },
});
const COUNTED = 'Counted from your events as they arrive; correct it here at any time. Test events do not count.';
const TWITCH_GOAL = 'The number and the target are those of the goal you set in your Twitch Creator Dashboard, and move with it. Nothing is shown while no such goal is running.';
/** What a goal can count: [group on the page, label, where the number comes from, the label where YouTube is linked next to other platforms].
 *  The first seven start at 0. */
const GOALS = Object.freeze({
    followers: ['Counted from 0', 'Followers (Twitch, Kick and YouTube subscribers)', COUNTED, 'Followers (YouTube subscribers beside them)'],
    subs: ['Counted from 0', 'Subs (new, resubs and gifts)', COUNTED, 'Subs (new, resubs and gifts; YouTube members beside them)'],
    members: ['Counted from 0', 'YouTube members (new and gifted)', COUNTED],
    bits: ['Counted from 0', 'Bits (cheers and power-ups)', COUNTED],
    kicks: ['Counted from 0', 'Kicks', COUNTED],
    tips: ['Counted from 0', 'Tips', COUNTED, 'Tips (Super Chats beside them)'],
    manual: ['Counted from 0', 'Set by hand or by an automation', 'Set it here or with the Change a goal action.'],
    all_followers: ['Your real total', 'All your Twitch followers', 'The number Twitch shows. New followers are added at once, and it is read again every two minutes while the goal is open. Kick does not tell apps how many followers you have.'],
    all_subs: ['Your real total', 'All your subs on Twitch and Kick', 'The numbers Twitch and Kick show, added up, gifted subs included. New subs are added at once, and both are read again every two minutes while the goal is open.'],
    all_youtube: ['Your real total', 'Your YouTube subscribers', 'The number YouTube shows, read again every 15 minutes while the goal is open. YouTube rounds it (1,234 shows as 1,230) and does not allow adding it to other numbers.'],
    twitch_followers: ['Your goal on Twitch', 'Your follower goal on Twitch', TWITCH_GOAL],
    twitch_subs: ['Your goal on Twitch', 'Your sub goal on Twitch', TWITCH_GOAL],
    twitch_bits: ['Your goal on Twitch', 'Your Bits goal on Twitch', TWITCH_GOAL],
});
export const GOAL_METRICS = Object.freeze(Object.keys(GOALS));
/** For the edit page: [{ value, label, group, note, reads: '' | 'total' | 'goal' }]. youtube: how it is linked (youtube/policy.js youtubeAmong). */
export const goalChoices = (youtube = null) => Object.entries(GOALS).map(([value, [group, label, note, beside]]) => ({ value, group, reads: GOAL_READS[value]?.goal ? 'goal' : GOAL_READS[value] ? 'total' : '',
    ...(beside && youtube === 'beside' ? { label: beside, note: `${note} ${YT_BESIDE_NOTE}` } : { label, note }) }));
export const GOAL_CHOICES = Object.freeze(goalChoices());
/** A goal overlay's number and target now, from its row; current null: a real number that is not read yet. youtube: its part, which stands beside
 *  the number, or is in it when YouTube is the only platform linked (o.alone). */
export function goalNow(o, read = o.state?.read) {
    const metric = o.config?.metric;
    if (!GOAL_READS[metric]) {
        const own = Number(o.state?.current) || 0, youtube = Number(o.state?.youtube) || 0;
        return { current: o.alone ? own + youtube : own, youtube: o.alone ? 0 : youtube, target: o.config?.target };
    }
    const r = read?.metric === metric ? read : {};
    return { current: r.current ?? null, target: r.target || o.config?.target };
}
export const EVENT_LIST_TYPES = Object.freeze(['follow', 'sub', 'resub', 'gift_sub', 'cheer', 'raid', 'tip', 'redemption', 'bits.used', 'membership', 'hype_train.begin',
    'watch_streak', 'charity', 'kicks.gifted']);

const COMMON = { position: 'bottom-left', margin: 48 };

// ── widgets ────────────────────────────────────────────────────────────────────────────────
/** Stream labels: the key, its title on the overlay, and its plain text address (/text/<key>). */
export const LABEL_KEYS = Object.freeze(['latest_follower', 'latest_sub', 'latest_tip', 'top_cheer',
    'latest_cheer', 'latest_kicks', 'latest_raid', 'latest_gifter', 'top_donor', 'top_gifter', 'session_followers', 'session_subs', 'session_bits', 'session_kicks', 'session_tips', 'goal_progress']);
export const LABEL_TITLE = Object.freeze({ latest_follower: 'Latest follower', latest_sub: 'Latest sub', latest_tip: 'Latest tip', top_cheer: 'Top cheer',
    latest_cheer: 'Latest cheer', latest_kicks: 'Latest Kicks', latest_raid: 'Latest raid', latest_gifter: 'Latest gifter', top_donor: 'Top donor', top_gifter: 'Top gifter',
    session_followers: 'Followers this stream', session_subs: 'Subs this stream', session_bits: 'Bits this stream', session_kicks: 'Kicks this stream', session_tips: 'Tips this stream', goal_progress: 'Goal' });
/** What fills the tip jar. Bits and Kicks count as money at bitsPerUnit / kicksPerUnit to one unit of the jar. */
export const TIPJAR_SOURCES = Object.freeze(['tips', 'superchats', 'bits', 'kicks']);
export const TIPJAR_SOURCE_LABEL = Object.freeze({ tips: 'Tips (StreamElements, Streamlabs, Ko-fi and the others)', superchats: 'YouTube Super Chats and Super Stickers', bits: 'Bits (cheers and power-ups)', kicks: 'Kicks' });
/** What is in a tip jar now, from its row. Super Chats stand beside the total; they are in it when nothing else is: YouTube is the only platform
 *  linked (o.alone), or the jar takes nothing but Super Chats. */
export function jarNow(o) {
    const own = Number(o.state?.total) || 0, youtube = Number(o.state?.youtube) || 0;
    const together = o.alone || (o.config?.sources || []).every((s) => s === 'superchats');
    return { total: Math.round((together ? own + youtube : own) * 100) / 100, youtube: together ? 0 : youtube };
}
/** End credits: the sections, in the order they roll. */
export const CREDIT_SECTIONS = Object.freeze(['followers', 'subs', 'gifters', 'raiders', 'cheerers', 'tippers', 'mods']);
export const CREDIT_TITLE = Object.freeze({ followers: 'New followers', subs: 'Subscribers', gifters: 'Gifted subs', raiders: 'Raiders', cheerers: 'Cheered Bits', tippers: 'Tips', mods: 'Moderators' });
/** The Twitch features (scopes.js TWITCH_FEATURES keys) a widget's Twitch part needs; any one is enough. */
export const TWITCH_NEEDS = Object.freeze({ train: ['hype'], poll: ['poll', 'prediction'] });
export const WIDGET_LIMITS = Object.freeze({
    subTrainSec: [10, 600], subTrainMin: [1, 50], jarSize: [120, 900], jarTarget: [1, 1e7], perUnit: [1, 100000], creditsSec: [10, 600], creditsDim: [0, 90],
    emoteSize: [24, 256], emoteMax: [5, 150], emoteRise: [2, 30], emotePerMessage: [1, 20], pollHide: [0, 600], title: 60,
    heartBpm: [40, 240], heartGraphSec: [10, 120], heartHide: [0, 600], heartPause: [10, 55], heartGraphWidth: [120, 900],
    bossHp: [10, 1_000_000], bossDamage: [0, 100_000], sponsorSec: [3, 120], sponsorLogo: [40, 600],
});
const DEFAULTS = {
    alerts: () => ({
        general: { font: 'system', textColor: '#ffffff', accentColor: '#b4e04f', fontSize: 44, position: 'center', plate: 'none', gapMs: 600,
            showGiftedSubs: false, ttsVoice: '', ttsVolume: 80, code: { enabled: false, ...ALERT_CODE_EXAMPLE } },
        alerts: Object.fromEntries(ALERT_KEYS.map((k) => [k, defaultAlert(k)])),
    }),
    layout: () => ({ items: [] }),
    chat: () => ({ ...COMMON, width: 460, font: 'system', fontSize: 22, textColor: '#ffffff', plate: 'soft', maxMessages: 12, fadeAfterSec: 0,
        showBadges: true, showPlatform: true, hideCommands: false, hideUsers: '', platforms: ['twitch', 'kick', 'youtube'], thirdParty: true, gifs: false }),
    events: () => ({ ...COMMON, position: 'top-right', width: 440, font: 'system', fontSize: 20, textColor: '#ffffff', accentColor: '#b4e04f', plate: 'soft', max: 5,
        types: ['follow', 'sub', 'resub', 'gift_sub', 'cheer', 'raid', 'tip'] }),
    goal: () => ({ ...COMMON, position: 'bottom', width: 720, font: 'system', fontSize: 22, textColor: '#ffffff', barColor: '#b4e04f', plate: 'soft',
        title: 'Follower goal', metric: 'followers', target: 100, showNumbers: true, tiers: [] }),
    counter: () => ({ ...COMMON, position: 'top-left', font: 'system', fontSize: 40, textColor: '#ffffff', accentColor: '#b4e04f', plate: 'none', key: 'deaths', label: 'Deaths' }),
    // showUpNext (2026-12-02): the next songs under the card; off by default so no existing overlay changes by itself
    nowplaying: () => ({ ...COMMON, showArt: true, showRequester: true, width: 440, titleSize: 16, barColor: '#2fbf71', background: 'panel', showTimes: false,
        showUpNext: false, upNextCount: 3 }),
    canvas: () => ({ font: 'system', textColor: '#ffffff', fontSize: 56, plate: 'none' }),
    train: () => ({ ...COMMON, position: 'top', width: 720, font: 'system', fontSize: 22, textColor: '#ffffff', accentColor: '#b4e04f', barColor: '#9146ff', plate: 'soft',
        showHype: true, showSubTrain: true, subTrainSec: 60, subTrainMin: 2, hypeTitle: 'Hype train', subTitle: 'Sub train' }),
    tipjar: () => ({ ...COMMON, position: 'bottom-right', size: 300, font: 'system', fontSize: 20, textColor: '#ffffff', accentColor: '#f2c94c', plate: 'none',
        title: 'Tip jar', target: 100, symbol: '$', sources: ['tips', 'superchats', 'bits', 'kicks'], bitsPerUnit: 100, kicksPerUnit: 100, resetOnLive: true, showTotal: true }),
    credits: () => ({ font: 'system', fontSize: 34, textColor: '#ffffff', accentColor: '#b4e04f', plate: 'none', title: 'Thanks for watching',
        sections: ['followers', 'subs', 'gifters', 'raiders', 'cheerers', 'tippers', 'mods'], durationSec: 45, loop: false, dim: 0 }),
    emotewall: () => ({ size: 84, max: 40, riseSec: 7, perMessage: 5, platforms: ['twitch', 'kick', 'youtube'], thirdParty: true }),
    poll: () => ({ ...COMMON, position: 'top-right', width: 520, font: 'system', fontSize: 22, textColor: '#ffffff', accentColor: '#b4e04f', barColor: '#9146ff', plate: 'soft',
        twitchPolls: true, predictions: true, chatPolls: true, hideAfterSec: 20 }),
    labels: () => ({ ...COMMON, position: 'top-left', font: 'system', fontSize: 26, textColor: '#ffffff', accentColor: '#b4e04f', plate: 'none',
        items: ['latest_follower', 'latest_sub', 'latest_tip', 'top_cheer'], layout: 'column', showTitles: true, topCheerScope: 'stream', empty: 'None yet', goalId: '' }),
    viewers: () => ({ ...COMMON, position: 'top-left', font: 'system', fontSize: 32, textColor: '#ffffff', accentColor: '#b4e04f', plate: 'soft',
        label: 'Viewers', platforms: ['twitch', 'kick', 'youtube'], mode: 'total', hideOffline: false }),
    // Heart rate (Studio 0.2.14): colour zones change the number's colour from warmAt and hotAt; hideAfterSec 0 never hides.
    // Studio 0.2.20: hideAfterSec 90 (was 15). The watch pauses for 8 to 25 s and the last reading is held for 60 s, so a
    // default under 60 s hid the widget during an ordinary pause.
    // 2026-11-22: pauseToleranceSec (45, 10 to 55): how long a pause with the link up shows the number unmarked (was 20 s).
    heartrate: () => ({ ...COMMON, position: 'top-right', font: 'system', fontSize: 56, textColor: '#ffffff', accentColor: '#ff4d6a', plate: 'soft',
        label: 'BPM', showHeart: true, showGraph: true, graphSec: 60, graphWidth: 260, showStats: false,
        zones: true, warmAt: 120, hotAt: 150, warmColor: '#f2c94c', hotColor: '#ff4d6a', hideAfterSec: 90, pauseToleranceSec: 45 }),
    // Wave 3: Stream Boss damage is per event (Bits and Kicks per unit, tips per currency unit, raids per viewer).
    boss: () => ({ ...COMMON, position: 'top-left', width: 520, font: 'system', fontSize: 24, textColor: '#ffffff', accentColor: '#b4e04f', barColor: '#e5484d', plate: 'soft',
        title: 'Stream Boss', startName: 'The streamer', baseHp: 1000, hpStep: 250, followDamage: 25, subDamage: 300, bitDamage: 1, tipDamage: 100, raidDamage: 2, healSelf: true }),
    sponsors: () => ({ ...COMMON, position: 'bottom-right', font: 'system', fontSize: 24, textColor: '#ffffff', plate: 'soft', items: [], intervalSec: 12, logoHeight: 120 }),
    clock: () => ({ ...COMMON, position: 'top-right', font: 'system', fontSize: 36, textColor: '#ffffff', plate: 'none', timeZone: '', hour12: false, showSeconds: false, showDate: false, label: '' }),
    front: () => ({ ...COMMON, position: 'top-left', font: 'system', fontSize: 28, textColor: '#ffffff', plate: 'soft', label: 'Fronting',
        showAvatars: true, showPronouns: true, hideWhenNobody: false, nobodyText: 'Nobody set' }),
    leaderboard: LEADERBOARD_DEFAULTS,
    widget: WIDGET_DEFAULTS,
    ...WAVE_D_DEFAULTS,
    watch: WATCH_DEFAULTS,
    scene: () => ({
        font: 'georgia', title: 'Starting soon', subtitle: '', subtitleMode: 'marquee', marqueeSec: 18,
        titleSize: 110, subtitleSize: 28, titleColor: '#ffffff', titleStyle: 'glow', glowColor: '#b4e04f', subtitleColor: '#f4f4f5', titleY: 70, subtitleY: 79,
        background: '', kenBurns: true, kenBurnsScale: 106, kenBurnsSec: 38, dim: 0,
        inset: { media: '', x: 70, y: 40, w: 10, h: 15 },
        window: { enabled: false, x: 60, y: 40, w: 20, h: 25, feather: 0.4 },
        glows: [],
        smoke: { enabled: false, x: 50, y: 50, intensity: 100 },
        embers: 0, emberArea: 'all', rain: 0, lightning: false, fog: 0, vignette: 40, grain: 0,
        countdown: { enabled: false, minutes: 5, label: 'Starting in', endText: 'Starting now', y: 88 },
        socials: '', socialsY: 94,
    }),
};
export const defaultConfig = (type) => (DEFAULTS[type] ? DEFAULTS[type]() : {});

// ── validation ─────────────────────────────────────────────────────────────────────────────

const COLOR = /^#[0-9a-f]{6}$/i;
const KEY = /^[a-z0-9_.-]{1,64}$/;
const MEDIA_ID = /^[0-9a-f]{16}$/;
const clampInt = (v, [lo, hi], d) => { const n = Math.round(Number(v)); return v === '' || v == null || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, n)); };
const pick = (v, list, d) => (list.includes(v) ? v : d);
const bool = (v, d) => (v === undefined ? d : v === true || v === 'true' || v === 'on' || v === 1 || v === '1');
const color = (v, d) => (COLOR.test(String(v || '')) ? String(v).toLowerCase() : d);
const text = (v, max, d = '') => (v == null ? d : String(v).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, max));

function cleanAlert(raw, key, ids, errors) {
    const d = defaultAlert(key);
    const r = raw && typeof raw === 'object' ? raw : {};
    const label = ALERT_KINDS[key].label;
    const media = (v) => {
        const s = String(v ?? '');
        if (!s) return '';
        if (!MEDIA_ID.test(s) || (ids.mediaIds && !ids.mediaIds.has(s))) { errors?.push(`${label}: that image or video is no longer in your media.`); return ''; }
        return s;
    };
    const sound = (v) => {
        const s = String(v ?? '');
        if (!s) return '';
        if (!MEDIA_ID.test(s) || (ids.soundIds && !ids.soundIds.has(s))) { errors?.push(`${label}: that sound is no longer in your sound library.`); return ''; }
        return s;
    };
    const out = {
        enabled: bool(r.enabled, d.enabled),
        layout: pick(r.layout, LAYOUTS, d.layout),
        animation: pick(r.animation, ANIMATIONS, d.animation),
        exitAnimation: pick(r.exitAnimation, EXIT_ANIMATIONS, d.exitAnimation),
        font: r.font ? pick(r.font, Object.keys(FONTS), '') : '',
        ownColors: bool(r.ownColors, d.ownColors),
        textColor: color(r.textColor, d.textColor),
        accentColor: color(r.accentColor, d.accentColor),
        message: text(r.message, LIMITS.template, d.message).trim() || d.message,
        detail: text(r.detail, LIMITS.template, d.detail),
        showMessage: bool(r.showMessage, d.showMessage),
        media: media(r.media),
        sound: sound(r.sound),
        volume: clampInt(r.volume, LIMITS.volume, d.volume),
        durationMs: clampInt(r.durationMs, LIMITS.durationMs, d.durationMs),
        tts: ALERT_KINDS[key].ttsCapable ? bool(r.tts, false) : false,
        ttsMin: ALERT_KINDS[key].ttsCapable ? Math.min(LIMITS.ttsMin[1], Math.max(0, Number(r.ttsMin) || 0)) : 0,
        mediaScale: clampInt(r.mediaScale, LIMITS.mediaScale, d.mediaScale),
        textDelayMs: clampInt(r.textDelayMs, LIMITS.textDelayMs, d.textDelayMs),
        variations: [],
    };
    const vars = Array.isArray(r.variations) ? r.variations : [];
    if (vars.length > LIMITS.variations) errors?.push(`${label}: at most ${LIMITS.variations} variations.`);
    for (const v of vars.slice(0, LIMITS.variations)) {
        if (!v || typeof v !== 'object') continue;
        const min = Number(v.min);
        if (!Number.isFinite(min) || min < 0) { errors?.push(`${label}: each variation needs a minimum of 0 or more.`); continue; }
        const max = v.max === '' || v.max == null ? '' : Number(v.max);
        if (max !== '' && (!Number.isFinite(max) || max < min)) { errors?.push(`${label}: a variation's "up to" must be empty or at least its minimum.`); continue; }
        const chance = v.chance === '' || v.chance == null ? 100 : Math.round(Number(v.chance));
        if (!Number.isFinite(chance) || chance < 1 || chance > 100) { errors?.push(`${label}: a variation's chance is 1 to 100 per cent.`); continue; }
        out.variations.push({
            min: Math.min(1e9, min),
            max: max === '' ? '' : Math.min(1e9, max),
            contains: text(v.contains, LIMITS.contains).trim(),
            chance,
            exitAnimation: v.exitAnimation ? pick(v.exitAnimation, EXIT_ANIMATIONS, '') : '',
            font: v.font ? pick(v.font, Object.keys(FONTS), '') : '',
            message: text(v.message, LIMITS.template).trim(),
            detail: text(v.detail, LIMITS.template),
            media: media(v.media),
            sound: sound(v.sound),
            layout: v.layout ? pick(v.layout, LAYOUTS, '') : '',
            animation: v.animation ? pick(v.animation, ANIMATIONS, '') : '',
            durationMs: v.durationMs === '' || v.durationMs == null ? '' : clampInt(v.durationMs, LIMITS.durationMs, ''),
        });
    }
    out.variations.sort((a, b) => a.min - b.min);   // a stable sort: variations with the same minimum keep their order
    return out;
}

function cleanBox(r, d) {
    return {
        position: pick(r.position, POSITIONS, d.position),
        margin: clampInt(r.margin, LIMITS.margin, d.margin),
    };
}
const textStyle = (r, d) => ({
    font: pick(r.font, Object.keys(FONTS), d.font),
    fontSize: clampInt(r.fontSize, LIMITS.fontSize, d.fontSize),
    textColor: color(r.textColor, d.textColor),
    plate: pick(r.plate, PLATES, d.plate),
});

const num1 = (v, [lo, hi], d) => { const n = Number(v); return v === '' || v == null || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, Math.round(n * 10) / 10)); };
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
/** A list sent as an array, or as an object with numbered keys (the settings form's "glows.0.x" fields). */
const listOf = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.keys(v).filter((k) => /^\d{1,2}$/.test(k)).sort((a, b) => a - b).map((k) => v[k]) : []);

/** Scene screen settings: positions are % of the artwork, so they stay put whatever its size. */
function cleanScene(r, d, ids, errors) {
    const L = SCENE_LIMITS;
    const pct = (v, dv) => num1(v, L.pct, dv);
    const mediaId = (v, what) => {
        const s = String(v ?? '');
        if (!s) return '';
        if (!MEDIA_ID.test(s) || (ids.mediaIds && !ids.mediaIds.has(s))) { errors?.push(`Scene screen: the ${what} is no longer in your media.`); return ''; }
        return s;
    };
    const ins = obj(r.inset); const di = d.inset;
    const win = obj(r.window); const dw = d.window;
    const sm = obj(r.smoke); const ds = d.smoke;
    const cd = obj(r.countdown); const dc = d.countdown;
    const glows = [];
    for (const g of listOf(r.glows)) {
        if (!g || typeof g !== 'object' || g.on === false || g.on === 'false') continue;
        if (glows.length >= L.glows) { errors?.push(`Scene screen: at most ${L.glows} glows.`); break; }
        glows.push({ x: pct(g.x, 50), y: pct(g.y, 50), size: num1(g.size, L.size, 4), color: color(g.color, '#ffb256'), style: pick(g.style, GLOW_STYLES, 'pulse') });
    }
    return {
        font: pick(r.font, Object.keys(FONTS), d.font),
        title: text(r.title, L.title, d.title).trim(),
        subtitle: text(r.subtitle, L.subtitle, d.subtitle).trim(),
        subtitleMode: pick(r.subtitleMode, ['marquee', 'still'], d.subtitleMode),
        marqueeSec: clampInt(r.marqueeSec, L.marqueeSec, d.marqueeSec),
        titleSize: clampInt(r.titleSize, L.titleSize, d.titleSize),
        subtitleSize: clampInt(r.subtitleSize, L.subtitleSize, d.subtitleSize),
        titleColor: color(r.titleColor, d.titleColor),
        titleStyle: pick(r.titleStyle, TITLE_STYLES, d.titleStyle),
        glowColor: color(r.glowColor, d.glowColor),
        subtitleColor: color(r.subtitleColor, d.subtitleColor),
        titleY: pct(r.titleY, d.titleY),
        subtitleY: pct(r.subtitleY, d.subtitleY),
        background: mediaId(r.background, 'background'),
        kenBurns: bool(r.kenBurns, d.kenBurns),
        kenBurnsScale: clampInt(r.kenBurnsScale, L.kenBurnsScale, d.kenBurnsScale),
        kenBurnsSec: clampInt(r.kenBurnsSec, L.kenBurnsSec, d.kenBurnsSec),
        dim: clampInt(r.dim, [0, 90], d.dim),
        inset: { media: mediaId(ins.media, 'picture in the frame'), x: pct(ins.x, di.x), y: pct(ins.y, di.y), w: pct(ins.w, di.w), h: pct(ins.h, di.h) },
        window: { enabled: bool(win.enabled, dw.enabled), x: pct(win.x, dw.x), y: pct(win.y, dw.y), w: pct(win.w, dw.w), h: pct(win.h, dw.h), feather: num1(win.feather, [0, 10], dw.feather) },
        glows,
        smoke: { enabled: bool(sm.enabled, ds.enabled), x: pct(sm.x, ds.x), y: pct(sm.y, ds.y), intensity: clampInt(sm.intensity, [10, 300], ds.intensity) },
        embers: clampInt(r.embers, L.embers, d.embers),
        emberArea: pick(r.emberArea, ['all', 'centre'], d.emberArea),
        rain: clampInt(r.rain, L.effect, d.rain),
        lightning: bool(r.lightning, d.lightning),
        fog: clampInt(r.fog, L.effect, d.fog),
        vignette: clampInt(r.vignette, L.effect, d.vignette),
        grain: clampInt(r.grain, L.grain, d.grain),
        countdown: { enabled: bool(cd.enabled, dc.enabled), minutes: clampInt(cd.minutes, L.minutes, dc.minutes), label: text(cd.label, 40, dc.label).trim(),
            endText: text(cd.endText, 60, dc.endText).trim(), y: pct(cd.y, dc.y) },
        socials: text(r.socials, L.socials, d.socials).trim(),
        socialsY: pct(r.socialsY, d.socialsY),
    };
}

const CODE_JUNK = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
/** The alert box's custom code (general.code): the Custom widget's limits (64 000 / 32 000 / 64 000 characters, 128 KB in all). */
function cleanAlertCode(raw, d, errors) {
    const r = obj(raw);
    const L = WIDGET_CODE_LIMITS;
    const out = { enabled: bool(r.enabled, d.enabled) };
    for (const k of ['html', 'css', 'js']) {
        const s = String(r[k] ?? d[k]).replace(CODE_JUNK, '');
        if (s.length > L[k]) errors?.push(`Alert box custom code: the ${k.toUpperCase()} is longer than ${L[k].toLocaleString('en-US')} characters.`);
        out[k] = s.slice(0, L[k]);
    }
    if (widgetBytes(out) > L.totalBytes) errors?.push(`Alert box custom code: HTML, CSS and JavaScript together are over ${L.totalBytes / 1024} KB.`);
    return out;
}

/**
 * A layout's boxes: { overlayId, x, y, w, h, pos } in px of the 1920×1080 canvas (kept inside it), pos one of POSITIONS
 * (where the overlay's own widget sits inside its box). `ids.overlayIds` (a Set) lists the overlays a box may show: the
 * profile's own, never a layout (no nesting); without it (a stored row) only the shape is checked.
 */
function cleanLayout(r, ids, errors) {
    const L = LAYOUT_LIMITS;
    const list = listOf(r.items);
    if (list.length > L.items) errors?.push(`Layout: at most ${L.items} boxes.`);
    const items = [];
    for (const it of list.slice(0, L.items)) {
        if (!it || typeof it !== 'object') continue;
        const overlayId = /^\d{1,15}$/.test(String(it.overlayId ?? '')) ? Number(it.overlayId) : null;
        if (!overlayId) { errors?.push('Layout: choose an overlay for every box.'); continue; }
        if (ids.overlayIds && !ids.overlayIds.has(overlayId)) { errors?.push('Layout: a box shows an overlay that no longer exists (or another layout).'); continue; }
        const w = clampInt(it.w, [L.min, L.width], 640);
        const h = clampInt(it.h, [L.min, L.height], 360);
        items.push({
            overlayId, w, h,
            x: clampInt(it.x, [0, L.width - w], 0),
            y: clampInt(it.y, [0, L.height - h], 0),
            pos: pick(it.pos, POSITIONS, 'center'),
        });
    }
    return { items };
}

/**
 * Stored or submitted settings → complete settings. `errors` (an array) collects plain-words problems for a save;
 * `ids` ({ mediaIds, soundIds } Sets) check that chosen media and sounds still exist (skipped when not given).
 */
export function withDefaults(type, raw, ids = {}, errors = null) {
    const d = defaultConfig(type);
    const r = raw && typeof raw === 'object' ? raw : {};
    switch (type) {
        case 'alerts': {
            const g = r.general && typeof r.general === 'object' ? r.general : {};
            const dg = d.general;
            const alerts = {};
            for (const k of ALERT_KEYS) alerts[k] = cleanAlert(r.alerts?.[k], k, ids, errors);
            return {
                general: {
                    ...textStyle(g, dg),
                    accentColor: color(g.accentColor, dg.accentColor),
                    position: pick(g.position, ['top', 'center', 'bottom'], dg.position),
                    gapMs: clampInt(g.gapMs, LIMITS.gapMs, dg.gapMs),
                    showGiftedSubs: bool(g.showGiftedSubs, dg.showGiftedSubs),
                    ttsVoice: /^[a-z0-9_-]{0,50}$/i.test(String(g.ttsVoice ?? '')) ? String(g.ttsVoice ?? '') : '',
                    ttsVolume: clampInt(g.ttsVolume, LIMITS.volume, dg.ttsVolume),
                    code: cleanAlertCode(g.code, dg.code, errors),
                },
                alerts,
            };
        }
        case 'layout':
            return cleanLayout(r, ids, errors);
        case 'chat': {
            const platforms = Array.isArray(r.platforms) ? CHAT_PLATFORMS.filter((p) => r.platforms.includes(p)) : d.platforms;
            if (Array.isArray(r.platforms) && !platforms.length) errors?.push('Chat: show at least one platform.');
            return {
                ...cleanBox(r, d), ...textStyle(r, d),
                width: clampInt(r.width, LIMITS.width, d.width),
                maxMessages: clampInt(r.maxMessages, LIMITS.chatMessages, d.maxMessages),
                fadeAfterSec: clampInt(r.fadeAfterSec, LIMITS.chatFade, d.fadeAfterSec),
                showBadges: bool(r.showBadges, d.showBadges), showPlatform: bool(r.showPlatform, d.showPlatform), hideCommands: bool(r.hideCommands, d.hideCommands),
                hideUsers: text(r.hideUsers, 500).split(/[\s,]+/).map((x) => x.replace(/^@/, '').toLowerCase()).filter((x) => /^[a-z0-9_.-]{1,40}$/.test(x)).slice(0, 30).join(', '),   // YouTube handles allow . and -
                platforms: platforms.length ? platforms : d.platforms,
                thirdParty: bool(r.thirdParty, d.thirdParty), gifs: bool(r.gifs, d.gifs),
            };
        }
        case 'events': {
            const types = Array.isArray(r.types) ? EVENT_LIST_TYPES.filter((t) => r.types.includes(t)) : d.types;
            if (Array.isArray(r.types) && !types.length) errors?.push('Recent events: tick at least one kind of event.');
            return { ...cleanBox(r, d), ...textStyle(r, d), width: clampInt(r.width, LIMITS.width, d.width), accentColor: color(r.accentColor, d.accentColor),
                max: clampInt(r.max, LIMITS.events, d.max), types: types.length ? types : d.types };
        }
        case 'goal': {
            const target = Number(r.target);
            if (r.target !== undefined && (!Number.isFinite(target) || target < 1)) errors?.push('Goal: the target must be 1 or more.');
            const goalTarget = Number.isFinite(target) && target >= 1 ? Math.min(LIMITS.goalTarget[1], Math.round(target * 100) / 100) : d.target;
            return { ...cleanBox(r, d), ...textStyle(r, d), width: clampInt(r.width, LIMITS.width, d.width), barColor: color(r.barColor, d.barColor),
                title: text(r.title, 80, d.title).trim() || d.title, metric: pick(r.metric, GOAL_METRICS, d.metric),
                target: goalTarget,
                showNumbers: bool(r.showNumbers, d.showNumbers),
                // Wave D (#59): marks on the bar, each running an automation when the goal reaches it (core/stream-bot/media)
                tiers: cleanGoalTiers(r.tiers, GOAL_READS[r.metric]?.goal ? Infinity : goalTarget, { text, listOf }, ids, errors) };   // Twitch sets that target
        }
        case 'counter': {
            const key = String(r.key ?? d.key).trim().toLowerCase();
            if (r.key !== undefined && !KEY.test(key)) errors?.push('Counter: the name may use 1 to 64 letters, numbers, _ . or -.');
            return { ...cleanBox(r, d), ...textStyle(r, d), accentColor: color(r.accentColor, d.accentColor), key: KEY.test(key) ? key : d.key,
                label: text(r.label, 60, d.label).trim() };
        }
        case 'nowplaying':
            return { ...cleanBox(r, d), showArt: bool(r.showArt, d.showArt), showRequester: bool(r.showRequester, d.showRequester),
                width: clampInt(r.width, [240, 1920], d.width), titleSize: clampInt(r.titleSize, [12, 48], d.titleSize), barColor: color(r.barColor, d.barColor),
                background: pick(r.background, NOWPLAYING_BACKGROUNDS, d.background), showTimes: bool(r.showTimes, d.showTimes),
                showUpNext: bool(r.showUpNext, d.showUpNext), upNextCount: clampInt(r.upNextCount, [1, 5], d.upNextCount) };
        case 'canvas':
            return { ...textStyle(r, d) };
        case 'scene':
            return cleanScene(r, d, ids, errors);
        case 'train':
            return { ...cleanBox(r, d), ...textStyle(r, d), width: clampInt(r.width, LIMITS.width, d.width), accentColor: color(r.accentColor, d.accentColor), barColor: color(r.barColor, d.barColor),
                showHype: bool(r.showHype, d.showHype), showSubTrain: bool(r.showSubTrain, d.showSubTrain),
                subTrainSec: clampInt(r.subTrainSec, WIDGET_LIMITS.subTrainSec, d.subTrainSec), subTrainMin: clampInt(r.subTrainMin, WIDGET_LIMITS.subTrainMin, d.subTrainMin),
                hypeTitle: text(r.hypeTitle, WIDGET_LIMITS.title, d.hypeTitle).trim() || d.hypeTitle, subTitle: text(r.subTitle, WIDGET_LIMITS.title, d.subTitle).trim() || d.subTitle };
        case 'tipjar': {
            const sources = Array.isArray(r.sources) ? TIPJAR_SOURCES.filter((s) => r.sources.includes(s)) : d.sources;
            if (Array.isArray(r.sources) && !sources.length) errors?.push('Tip jar: tick at least one thing that fills it.');
            const target = Number(r.target);
            if (r.target !== undefined && (!Number.isFinite(target) || target < 1)) errors?.push('Tip jar: the target must be 1 or more.');
            return { ...cleanBox(r, d), ...textStyle(r, d), accentColor: color(r.accentColor, d.accentColor), size: clampInt(r.size, WIDGET_LIMITS.jarSize, d.size),
                title: text(r.title, WIDGET_LIMITS.title, d.title).trim(), target: Number.isFinite(target) && target >= 1 ? Math.min(WIDGET_LIMITS.jarTarget[1], Math.round(target * 100) / 100) : d.target,
                symbol: text(r.symbol, 4, d.symbol).trim(), sources: sources.length ? sources : d.sources,
                bitsPerUnit: clampInt(r.bitsPerUnit, WIDGET_LIMITS.perUnit, d.bitsPerUnit), kicksPerUnit: clampInt(r.kicksPerUnit, WIDGET_LIMITS.perUnit, d.kicksPerUnit),
                resetOnLive: bool(r.resetOnLive, d.resetOnLive), showTotal: bool(r.showTotal, d.showTotal) };
        }
        case 'credits': {
            const sections = Array.isArray(r.sections) ? CREDIT_SECTIONS.filter((s) => r.sections.includes(s)) : d.sections;
            if (Array.isArray(r.sections) && !sections.length) errors?.push('End credits: tick at least one section.');
            return { ...textStyle(r, d), accentColor: color(r.accentColor, d.accentColor), title: text(r.title, 80, d.title).trim(), sections: sections.length ? sections : d.sections,
                durationSec: clampInt(r.durationSec, WIDGET_LIMITS.creditsSec, d.durationSec), loop: bool(r.loop, d.loop), dim: clampInt(r.dim, WIDGET_LIMITS.creditsDim, d.dim) };
        }
        case 'emotewall': {
            const platforms = Array.isArray(r.platforms) ? CHAT_PLATFORMS.filter((x) => r.platforms.includes(x)) : d.platforms;
            if (Array.isArray(r.platforms) && !platforms.length) errors?.push('Emote wall: show at least one platform.');
            return { size: clampInt(r.size, WIDGET_LIMITS.emoteSize, d.size), max: clampInt(r.max, WIDGET_LIMITS.emoteMax, d.max), riseSec: clampInt(r.riseSec, WIDGET_LIMITS.emoteRise, d.riseSec),
                perMessage: clampInt(r.perMessage, WIDGET_LIMITS.emotePerMessage, d.perMessage), platforms: platforms.length ? platforms : d.platforms, thirdParty: bool(r.thirdParty, d.thirdParty) };
        }
        case 'poll':
            return { ...cleanBox(r, d), ...textStyle(r, d), width: clampInt(r.width, LIMITS.width, d.width), accentColor: color(r.accentColor, d.accentColor), barColor: color(r.barColor, d.barColor),
                twitchPolls: bool(r.twitchPolls, d.twitchPolls), predictions: bool(r.predictions, d.predictions), chatPolls: bool(r.chatPolls, d.chatPolls),
                hideAfterSec: clampInt(r.hideAfterSec, WIDGET_LIMITS.pollHide, d.hideAfterSec) };
        case 'labels': {
            const items = Array.isArray(r.items) ? LABEL_KEYS.filter((k) => r.items.includes(k)) : d.items;
            if (Array.isArray(r.items) && !items.length) errors?.push('Stream labels: tick at least one label.');
            return { ...cleanBox(r, d), ...textStyle(r, d), accentColor: color(r.accentColor, d.accentColor), items: items.length ? items : d.items,
                layout: pick(r.layout, ['column', 'row'], d.layout), showTitles: bool(r.showTitles, d.showTitles), topCheerScope: pick(r.topCheerScope, ['stream', 'all'], d.topCheerScope),
                empty: text(r.empty, 40, d.empty).trim(),
                // goal_progress: one of the profile's Goal overlays ('' : the first one); a goal that is gone shows the empty text
                goalId: /^\d{1,15}$/.test(String(r.goalId ?? '')) ? Number(r.goalId) : '' };
        }
        case 'viewers': {
            const platforms = Array.isArray(r.platforms) ? CHAT_PLATFORMS.filter((x) => r.platforms.includes(x)) : d.platforms;
            if (Array.isArray(r.platforms) && !platforms.length) errors?.push('Viewer count: count at least one platform.');
            return { ...cleanBox(r, d), ...textStyle(r, d), accentColor: color(r.accentColor, d.accentColor), label: text(r.label, 40, d.label).trim(),
                platforms: platforms.length ? platforms : d.platforms, mode: pick(r.mode, ['total', 'each'], d.mode), hideOffline: bool(r.hideOffline, d.hideOffline) };
        }
        case 'heartrate': {
            const W = WIDGET_LIMITS;
            const warmAt = clampInt(r.warmAt, W.heartBpm, d.warmAt);
            const hotAt = clampInt(r.hotAt, W.heartBpm, d.hotAt);
            if (bool(r.zones, d.zones) && hotAt <= warmAt) errors?.push('Heart rate: the red line must be above the amber line.');
            return { ...cleanBox(r, d), ...textStyle(r, d), accentColor: color(r.accentColor, d.accentColor), label: text(r.label, 20, d.label).trim(),
                showHeart: bool(r.showHeart, d.showHeart), showGraph: bool(r.showGraph, d.showGraph), graphSec: clampInt(r.graphSec, W.heartGraphSec, d.graphSec),
                graphWidth: clampInt(r.graphWidth, W.heartGraphWidth, d.graphWidth), showStats: bool(r.showStats, d.showStats),
                zones: bool(r.zones, d.zones), warmAt, hotAt: Math.max(hotAt, Math.min(W.heartBpm[1], warmAt + 1)), warmColor: color(r.warmColor, d.warmColor), hotColor: color(r.hotColor, d.hotColor),
                hideAfterSec: clampInt(r.hideAfterSec, W.heartHide, d.hideAfterSec), pauseToleranceSec: clampInt(r.pauseToleranceSec, W.heartPause, d.pauseToleranceSec) };
        }
        case 'boss': {
            const W = WIDGET_LIMITS;
            return { ...cleanBox(r, d), ...textStyle(r, d), width: clampInt(r.width, LIMITS.width, d.width), accentColor: color(r.accentColor, d.accentColor), barColor: color(r.barColor, d.barColor),
                title: text(r.title, W.title, d.title).trim(), startName: text(r.startName, 40, d.startName).trim() || d.startName,
                baseHp: clampInt(r.baseHp, W.bossHp, d.baseHp), hpStep: clampInt(r.hpStep, [0, W.bossHp[1]], d.hpStep),
                followDamage: clampInt(r.followDamage, W.bossDamage, d.followDamage), subDamage: clampInt(r.subDamage, W.bossDamage, d.subDamage),
                bitDamage: num1(r.bitDamage, [0, 1000], d.bitDamage), tipDamage: clampInt(r.tipDamage, W.bossDamage, d.tipDamage), raidDamage: num1(r.raidDamage, [0, 1000], d.raidDamage),
                healSelf: bool(r.healSelf, d.healSelf) };
        }
        case 'sponsors': {
            const lines = Array.isArray(r.items) ? r.items : String(r.items ?? '').split(/\r?\n/);
            const items = [];
            for (const raw of lines) {
                const it = raw && typeof raw === 'object' ? raw : (() => { const [t, m] = String(raw).split('|'); return { text: t, media: m }; })();
                const t = text(it.text, 120).trim();
                const m = text(it.media, 120).trim();
                if (t || m) items.push({ text: t, media: m });
            }
            if (items.length > 12) errors?.push('Sponsors: at most 12.');
            return { ...cleanBox(r, d), ...textStyle(r, d), items: items.slice(0, 12), intervalSec: clampInt(r.intervalSec, WIDGET_LIMITS.sponsorSec, d.intervalSec),
                logoHeight: clampInt(r.logoHeight, WIDGET_LIMITS.sponsorLogo, d.logoHeight) };
        }
        case 'front':
            return { ...cleanBox(r, d), ...textStyle(r, d), label: text(r.label, 40, d.label).trim(), showAvatars: bool(r.showAvatars, d.showAvatars),
                showPronouns: bool(r.showPronouns, d.showPronouns), hideWhenNobody: bool(r.hideWhenNobody, d.hideWhenNobody), nobodyText: text(r.nobodyText, 60, d.nobodyText).trim() };
        case 'clock': {
            let tz = text(r.timeZone, 64).trim();
            if (tz) { try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); } catch { errors?.push(`Clock: "${tz.slice(0, 40)}" is not a time zone, such as Europe/London or America/Chicago.`); tz = ''; } }
            return { ...cleanBox(r, d), ...textStyle(r, d), timeZone: tz, hour12: bool(r.hour12, d.hour12), showSeconds: bool(r.showSeconds, d.showSeconds),
                showDate: bool(r.showDate, d.showDate), label: text(r.label, 40, d.label).trim() };
        }
        case 'leaderboard':
            return cleanLeaderboard(r, d, { clampInt, pick, bool, color, text, cleanBox, textStyle }, errors);
        case 'widget':
            return cleanWidget(r, d, { clampInt, pick, bool, color, text }, errors);
        case 'watch':
            return cleanWatch(r, d);
        default:
            if (WAVE_D_TYPES.includes(type)) return cleanWaveD(type, r, d, { clampInt, pick, bool, color, text, cleanBox, textStyle, listOf }, ids, errors);
            return {};
    }
}

/** A save from the dashboard. */
export function validateConfig(type, input, ids = {}) {
    if (!isOverlayType(type)) return { ok: false, errors: ['Unknown overlay type.'], value: {} };
    const errors = [];
    const value = withDefaults(type, input, ids, errors);
    return { ok: !errors.length, errors: [...new Set(errors)], value };
}

/** How much an event moves an automatic goal (0: not at all). Test events never count. */
export function goalIncrement(metric, ev) {
    if (!ev || ev.test) return 0;
    const amt = num(ev.amount) || 0;
    switch (metric) {
        case 'followers': return ev.type === 'follow' && ['twitch', 'kick', 'youtube'].includes(ev.platform) ? 1 : 0;
        case 'subs':
            if (ev.platform === 'youtube') return goalIncrement('members', ev);
            if (ev.type === 'sub') return ev.metadata?.isGift ? 0 : 1;   // gifted ones are counted from the gift event
            if (ev.type === 'resub') return 1;
            if (ev.type === 'gift_sub') return Math.max(1, Math.round(amt));
            return 0;
        case 'bits':
            if (ev.type === 'cheer') return Math.max(0, amt);
            if (ev.type === 'bits.used' && ev.metadata?.kind !== 'cheer') return Math.max(0, amt);   // cheers arrive as 'cheer' too
            return 0;
        case 'kicks': return ev.type === 'kicks.gifted' ? Math.max(0, amt) : 0;
        case 'members':
            if (ev.platform !== 'youtube') return 0;   // a tip service's memberships are not YouTube's
            if (ev.type === 'gift_sub') return Math.max(1, Math.round(amt));
            // a gifted one is counted from the gift; a milestone and a higher level are people who were members already
            return ev.type === 'membership' && !['gift', 'milestone'].includes(ev.metadata?.kind) && !ev.metadata?.isUpgrade ? 1 : 0;
        case 'tips': return ev.type === 'tip' && ev.metadata?.kind !== 'jewels' ? Math.max(0, amt) : 0;   // Jewels are not money
        // Added to the number the platform gave, until it is read again (goal-numbers.js). A renewed sub is in it already.
        case 'all_followers': return ev.type === 'follow' && ev.platform === 'twitch' ? 1 : 0;
        case 'all_subs': return ['twitch', 'kick'].includes(ev.platform) && ['sub', 'gift_sub'].includes(ev.type) ? goalIncrement('subs', ev) : 0;
        default: return 0;
    }
}

export default {
    OVERLAY_TYPES, ALERT_KINDS, ALERT_KEYS, alertKeysFor, CHAT_PLATFORMS, POSITIONS, FONTS, LAYOUTS, ANIMATIONS, EXIT_ANIMATIONS, PLATES, GOAL_METRICS, GOAL_READS, GOAL_CHOICES, EVENT_LIST_TYPES, LIMITS,
    TITLE_STYLES, GLOW_STYLES, SCENE_LIMITS, NOWPLAYING_BACKGROUNDS, LABEL_KEYS, LABEL_TITLE, TIPJAR_SOURCES, CREDIT_SECTIONS, CREDIT_TITLE, TWITCH_NEEDS, WIDGET_LIMITS,
    LAYOUT_LIMITS, ALERT_CODE_EXAMPLE, overlayType, isOverlayType, typesFor, alertKeyFor, alertAmount, pickVariation, variationMatches, sampleFor, defaultConfig, withDefaults, validateConfig, goalIncrement, tierNumber,
};
