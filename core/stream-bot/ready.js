/*
 * "Ready to go live?" on the stream bot overview, and the first steps for someone who has not connected a channel yet: the
 * things a stream needs, in order, with what is true about each now. Pure readyList(); readyFacts() collects what it needs.
 */
import { commandList } from './channel-basics/public-page.js';
import { onByDefault } from '../../services/certifried-bot/command-state.js';
import { GAME_FEATURE_BY_COMMAND, HELP_KEY } from '../../services/certifried-bot/game-switches.js';

const PLATFORM = { twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube' };
const names = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`);

/**
 * facts: { channels [{ platform, name, ok: true | false | null, canTalk: false when the bot may not post there }], overlays [{ online, lastSeenAt }] | null, destinations
 * [{ name, ready }], announcedIn: servers posting when you go live (null: not known), commands: chat commands that answer
 * (null: not known), commandsOff: platforms whose commands were chosen but whose chat commands switch is off }
 * Returns { setup, ready, items: [{ key, state: 'ok' | 'todo' | 'warn', text, note, href, action }] }. An item nothing is known
 * about is left out rather than guessed. Restreaming is only mentioned once there is a destination: it is optional.
 */
export function readyList({ channels = [], overlays = null, destinations = [], announcedIn = null, commands = null, commandsOff = [] } = {}) {
    const items = [];
    const add = (key, state, text, href, action, note = null) => items.push({ key, state, text, note, href, action });
    if (!channels.length) add('channel', 'todo', 'Connect your channel', '/stream/bot/connections', 'Connect', 'Twitch, Kick or YouTube. Everything below works on the channel you connect.');
    else {
        const broken = channels.filter((c) => c.ok === false);
        const mute = channels.filter((c) => c.ok && c.canTalk === false);
        if (broken.length) add('channel', 'warn', `The bot is not connected to ${names(broken.map((c) => `${c.name} on ${PLATFORM[c.platform] || c.platform}`))}`, '/stream/bot/connections', 'Fix it');
        else if (mute.length) add('channel', 'warn', `The bot is connected to ${names(mute.map((c) => PLATFORM[c.platform] || c.platform))}, but it cannot talk there yet`, '/stream/bot/connections', 'Let it talk', 'Alerts and events work. Chat commands, timers and chat messages need one more sign-in.');
        else if (channels.some((c) => c.ok)) add('channel', 'ok', `The bot is connected to ${names(channels.filter((c) => c.ok).map((c) => PLATFORM[c.platform] || c.platform))}`, '/stream/bot/connections', null);
    }
    if (commands !== null) {
        const off = names(commandsOff.map((p) => PLATFORM[p] || p));
        if (commands) add('commands', 'ok', `${commands} chat command${commands === 1 ? '' : 's'} switched on`, '/studio/web/commands', null, off ? `On ${off} chat commands are switched off.` : null);
        else if (off) add('commands', 'warn', `Chat commands are switched off on ${off}`, '/studio/web/commands', 'Switch on', 'You chose some, but the bot ignores them until chat commands are on for the channel.');
        else add('commands', 'todo', 'Choose some chat commands', '/studio/web/commands', 'Choose', 'Ready-made ones for uptime, socials, shoutouts and more. Each is off until you switch it on.');
    }
    if (overlays) {
        const last = Math.max(0, ...overlays.map((o) => (o.lastSeenAt ? new Date(o.lastSeenAt).getTime() : 0)));
        if (!overlays.length) add('overlays', 'todo', 'Make your alerts', '/studio/web/alerts', 'Make them', 'What shows on stream for a follow, sub or raid. You get an address to add in OBS.');
        else if (overlays.some((o) => o.online)) add('overlays', 'ok', 'Your overlays are open in OBS', '/stream/bot/overlays', null);
        else add('overlays', 'warn', 'No overlay is open in OBS', '/stream/bot/overlays', 'Show addresses', last ? { seen: new Date(last).toISOString() } : 'They have not been opened in OBS yet.');
    }
    if (destinations.length) {
        const missing = destinations.filter((d) => !d.ready);
        if (missing.length) add('restream', 'warn', `${names(missing.map((d) => d.name))} ${missing.length === 1 ? 'has' : 'have'} no stream key`, '/stream', 'Add it');
        else add('restream', 'ok', `${destinations.length} restream destination${destinations.length === 1 ? '' : 's'} set up`, '/stream', null);
    }
    if (announcedIn !== null && channels.length) {
        if (announcedIn) add('announce', 'ok', `${announcedIn} Discord server${announcedIn === 1 ? '' : 's'} post${announcedIn === 1 ? 's' : ''} when you go live`, '/dashboard', null);
        else add('announce', 'todo', 'No Discord server posts when you go live', '/dashboard', 'Pick a server', 'Add yourself on a server\'s Streamers page.');
    }
    return { setup: !channels.length, ready: items.length > 0 && items.every((i) => i.state === 'ok'), items };
}

const orNull = (p) => p.catch(() => null);
/** Answers because the streamer chose it; !so and !source answer on every channel by themselves. */
const chosen = (c) => c.kind === 'custom' || !onByDefault(c.key) || c.key === HELP_KEY || Object.hasOwn(GAME_FEATURE_BY_COMMAND, c.key);

/** The facts for one person, read from the database. `channels` and `overlays` come from the caller, which already has them. */
export async function readyFacts({ db, userId, channels, overlays }) {
    const rows = async (sql, params) => (await db.query(sql, params))[0];
    const chat = channels.filter((c) => c.platform === 'twitch' || c.platform === 'kick');
    const each = (list, sql) => (list.length ? Promise.all(list.map((c) => rows(sql, [c.platform, String(c.platformUserId)]))).then((r) => r.flat()) : Promise.resolve([]));
    const [destinations, servers, commands] = await Promise.all([
        orNull(rows(`SELECT d.name, d.resolution, (d.dest_stream_key <> '') AS has_key FROM stream_destinations d JOIN stream_keys k ON k.id = d.stream_key_id
                      WHERE k.owner_type = 'discord' AND k.owner_id = ? AND d.enabled = 1 ORDER BY d.priority, d.id`, [String(userId)])),
        orNull(each(channels, `SELECT DISTINCT sub.guild_id FROM streamers s JOIN subscriptions sub ON sub.streamer_id = s.streamer_id
                                WHERE s.platform = ? AND s.platform_user_id = ? AND sub.departed_at IS NULL AND sub.paused = 0`)),
        orNull(Promise.all(chat.map(async (c) => {
            const [bot] = await rows('SELECT id FROM tokes_channels WHERE platform = ? AND channel_id = ?', [c.platform, String(c.platformUserId)]);
            const list = bot ? await commandList(db, bot.id, { showModOnly: true }) : { on: false, commands: [] };
            return { platform: c.platform, on: list.on, names: list.commands.filter(chosen).map((x) => x.name) };
        }))),
    ]);
    return {
        channels, overlays,
        destinations: (destinations || []).map((d) => ({ name: d.name, ready: d.resolution === 'dynamic' || Number(d.has_key) === 1 })),
        announcedIn: servers ? new Set(servers.map((s) => String(s.guild_id))).size : null,
        // A command on two channels counts once.
        commands: chat.length && commands ? new Set(commands.filter((c) => c.on).flatMap((c) => c.names)).size : null,
        commandsOff: (commands || []).filter((c) => !c.on && c.names.length).map((c) => c.platform),
    };
}

export default { readyList, readyFacts };
