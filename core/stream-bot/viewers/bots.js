/*
 * Which accounts of a channel are bots. One answer for every place that shows or rewards viewers: the leaderboards (Twitch extension
 * panel, OBS overlay, !top, the Viewers page), top supporters, end credits, chat giveaways, and whoever would get points, an own
 * currency or watch time.
 *
 *   botSet(more?)                           → { list, has(login), always(login) }   the bots everybody knows, plus `more`
 *   createViewerBots({ db, prefix, store }) → { of(profileId) → the same, forget(profileId), heard(profileId, login) }
 *
 * A channel's bots are, together:
 *   - the known chat bots: utils/twitch-chat-bots.js (the list the Twitch analytics use), the defaults of "Not counted", and the bots
 *     the chat relay skips. By name only: a name that merely ends in "bot" can be a person here
 *   - CertiFried's own accounts, and the bot account the streamer linked (stream_bot_bot_accounts)
 *   - what the streamer wrote under Viewers, Settings, "Not counted"
 *   - accounts on the public list of view bots (twitch_known_bot_checks) that only ever sat there. Somebody on that list who talks,
 *     subscribes, cheers, gifts, tips or raids, who is a moderator or VIP here, whom the streamer linked to another account, or whose
 *     name is also a Kick or YouTube viewer here may be a person: they count. always() leaves these accounts out, so what they do is
 *     still recorded, their watch time too, and heard() makes them count at once, not only at the next read
 *
 * Their points stay in the database; they are only not shown, and no new ones are given (store.js). Read at most once a minute per
 * channel. What cannot be read is left out, never an error. Tested in tests/stream-bot-viewer-bots.test.js.
 */
import { TWITCH_CHAT_BOTS } from '../../../utils/twitch-chat-bots.js';
import { DEFAULT_IGNORE, withDefaults } from './settings.js';
import { KNOWN_BOTS } from '../relay/settings.js';

const KEEP_MS = 60_000;
const SILENT_MAX = 500;
const HEARD_MS = 10 * 60_000;   // by then the database knows it too
const clean = (login) => String(login ?? '').trim().replace(/^@/, '').toLowerCase();
const ours = () => [process.env.TWITCH_BOT_USERNAME, process.env.TWITCH_USERNAME, process.env.KICK_BOT_USERNAME];

export function botSet(more = [], silent = []) {
    const always = new Set([...TWITCH_CHAT_BOTS, ...DEFAULT_IGNORE, ...KNOWN_BOTS, ...ours(), ...more].map(clean).filter(Boolean));
    const all = new Set([...always, ...silent.map(clean).filter(Boolean)]);
    return { list: [...all], has: (login) => all.has(clean(login)), always: (login) => always.has(clean(login)) };
}

export function createViewerBots({ db, prefix = 'stream_bot_', store = null, now = () => Date.now() } = {}) {
    const kept = new Map();   // profileId -> { at, value: Promise }
    const spoke = new Map();  // 'profileId:login' -> when somebody on the silent list did something
    const names = async (sql, params) => { try { return (await db.query(sql, params))[0].map((r) => r.login); } catch { return []; } };

    async function read(pid) {
        const [profile, own, silent] = await Promise.all([
            Promise.resolve(store?.getProfile?.(pid)).catch(() => null),
            names(`SELECT bot_login AS login FROM \`${prefix}bot_accounts\` WHERE profile_id = ?`, [pid]),
            names(`SELECT v.login FROM \`${prefix}viewers\` v JOIN twitch_known_bot_checks k ON k.user_id = v.platform_user_id COLLATE utf8mb4_unicode_ci
                   WHERE v.profile_id = ? AND v.platform = 'twitch' AND v.messages = 0 AND v.login IS NOT NULL AND k.listed = 1
                     AND v.subs = 0 AND v.gifts = 0 AND v.bits = 0 AND v.tips = 0 AND v.raids = 0 AND v.person_id IS NULL
                     AND COALESCE(v.roles, '') NOT LIKE '%moderator%' AND COALESCE(v.roles, '') NOT LIKE '%vip%'
                     AND NOT EXISTS (SELECT 1 FROM \`${prefix}viewers\` o WHERE o.profile_id = v.profile_id AND o.login = v.login AND o.platform <> 'twitch')
                   ORDER BY v.watch_minutes DESC, v.points DESC, v.id LIMIT ${SILENT_MAX}`, [pid]),
        ]);
        return botSet([...own, ...withDefaults(profile?.settings?.viewers).ignore], silent.filter((l) => !(now() - spoke.get(`${pid}:${clean(l)}`) < HEARD_MS)));
    }
    function of(profileId) {
        const pid = Number(profileId), hit = kept.get(pid);
        if (hit && now() - hit.at < KEEP_MS) return hit.value;
        if (kept.size > 2000) kept.clear();
        const value = read(pid);
        kept.set(pid, { at: now(), value });
        return value;
    }
    return {
        of,
        forget(profileId) { kept.delete(Number(profileId)); },
        /** This account did something only a person does: when it was a silent one of the list, it counts from this moment. */
        async heard(profileId, login) {
            const bot = await of(profileId);
            if (!bot.has(login) || bot.always(login)) return;
            if (spoke.size > 5000) spoke.clear();
            spoke.set(`${Number(profileId)}:${clean(login)}`, now());
            kept.delete(Number(profileId));
        },
    };
}

export default { botSet, createViewerBots };
