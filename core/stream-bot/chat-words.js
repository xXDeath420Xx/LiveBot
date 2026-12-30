/*
 * What else answers a word in chat. A line such as "!add" can be a command of the chat bot, start automations and be read out by
 * text to speech, all at once; when one of them is saved or switched on, its page says which others answer the same word.
 *
 *   alsoAnswers({ db, store, profile }, mine) → sentences, at most 5, [] when nothing does or it could not be read (it is a hint)
 *     mine: { automation }                       a chat automation (its id leaves itself out)
 *           { command: { platform, names } }     a command of the chat bot. Other commands of the same channel are not named: only
 *                                                one of them answers a word (command-registry.js getCommand)
 *           { tts }                              text to speech settings (tts/settings.js)
 * Tested in tests/stream-bot-chat-words.test.js.
 */
import { triggerMatches } from './conditions.js';
import { ttsPlusOf } from './tts/settings.js';
import { commandChannelsForProfile } from '../../services/certifried-bot/command-edit.js';
import { getAvailableCommands } from '../../services/certifried-bot/command-registry.js';

const NAME = { twitch: 'Twitch', kick: 'Kick' };
const PLATFORMS = ['twitch', 'kick', 'youtube'];
const first = (line) => line.replace(/^!/, '').split(/\s/)[0].toLowerCase();
const parse = (v) => { try { return typeof v === 'string' ? JSON.parse(v) : v || {}; } catch { return {}; } };

/** Each: { who, words: what to try, answers(platform, line) }. A pattern's words are every word in it; only a line it matches counts. */
const automation = (a) => ({ who: `the automation "${a.name}"`, words: String(a.trigger_config?.match?.text || '').match(/[\p{L}\p{N}_+-]{1,40}/gu) || [],
    answers: (platform, line) => triggerMatches({ trigger_type: 'chat', trigger_config: a.trigger_config }, { type: 'chat', platform, message: line }) });
const named = (who, names, platform = null) => { const set = new Set(names.map((n) => String(n).toLowerCase()));
    return { who, words: [...set], answers: (p, line) => (!platform || p === platform) && line.startsWith('!') && set.has(first(line)) }; };
const command = (c, ch) => named(`${c.isCustom ? 'your command' : c.isReward ? 'the reward command' : 'the ready-made command'} !${c.key} on ${NAME[ch.platform]}`, [c.key, ...(c.aliases || [])], ch.platform);
const speech = (s) => named('text to speech', s.enabled ? [...(s.sources.chat.on || s.sources.youtube.on ? [s.sources.chat.command] : []), ...(s.viewerVoice.on ? [s.viewerVoice.command] : []), s.modCommand] : []);
const MODERATION = ['lockdown', 'sweep', 'ping', 'timeout'].map((w) => named('the moderation command', [w]));

async function commands(db, profileId) {
    const out = [];
    for (const ch of await commandChannelsForProfile(db, profileId)) {
        const [[row]] = await db.query('SELECT features_enabled, command_prefix FROM tokes_channels WHERE id = ?', [ch.id]);
        const feats = parse(row?.features_enabled);
        if (feats.commands === true && (row.command_prefix || '!') === '!') out.push(...(await getAvailableCommands(ch.id, { feats })).map((c) => command(c, ch)));
    }
    return out;
}

function shared(mine, others) {
    const out = new Set();
    for (const o of others) {
        const lines = [...mine.words, ...o.words].flatMap((w) => [`!${w}`, w]);
        const hit = lines.find((line) => PLATFORMS.some((p) => mine.answers(p, line) && o.answers(p, line)));
        if (hit) out.add(`${hit} is also answered by ${o.who}.`);
    }
    return [...out].slice(0, 5);
}

export async function alsoAnswers({ db, store, profile }, mine) {
    try {
        if (mine.automation && mine.automation.trigger_type !== 'chat') return [];
        const automations = (await store.enabledAutomationsFor(profile.id, 'chat')).filter((a) => a.id !== mine.automation?.id).map(automation);
        if (mine.command) return shared(named('', mine.command.names, mine.command.platform), [...automations, speech(ttsPlusOf(profile)), ...MODERATION]);
        const bot = await commands(db, profile.id);
        if (mine.tts) return shared(speech(mine.tts), [...automations, ...bot, ...MODERATION]);
        return shared(automation(mine.automation), [...automations, ...bot, speech(ttsPlusOf(profile)), ...MODERATION]);
    } catch { return []; }
}

export default { alsoAnswers };
