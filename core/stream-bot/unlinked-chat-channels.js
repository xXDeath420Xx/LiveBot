/*
 * Channels unlinked from the stream bot whose chat bot row was kept (Task 6b, coordinator ruling 2026-12-10).
 *
 * Unlinking a channel switches the chat bot row the stream bot made for it off and keeps it, with its commands
 * (services/certifried-bot/chat-channels.js pauseProvisionedChatChannel). The channel is then no longer in the profile's
 * channel list, so /privacy would not find that row any more. The profile remembers it instead, in its settings under
 * `unlinkedChatChannels` ([{ platform, channelId }], newest last, at most 50), and core/stream-bot/privacy.js reads the list
 * with the linked channels: /privacy export and delete and the stream bot data delete still reach the row. Linking the channel
 * again takes it off the list. The list is part of the profile's settings, so it goes when the profile is deleted.
 *
 *   unlinkedChatChannels(profile) → [{ platform, channelId }]                       cleaned (Twitch / Kick, numeric ids)
 *   rememberUnlinkedChatChannel(store, profileId, { platform, channelId }) → bool   deduped, capped; never throws
 *   forgetUnlinkedChatChannel(store, profileId, { platform, channelId }) → bool     true when it was on the list; never throws
 *   unlinkChatChannel({ store, profileId, platform, channelId, pause, log }) → { paused, remembered }
 *     the unlink route's step: pause() (chat-channels.js pauseProvisionedChatChannel) switches a kept row off; the channel is
 *     remembered when a row was kept, and also when pause() threw (a row may be there; /privacy must still reach it). Never throws.
 *
 * Tested in tests/twitch-chat-channel-privacy.test.js (throwaway MariaDB) and tests/twitch-chat-channel-source.test.js.
 */
export const UNLINKED_KEY = 'unlinkedChatChannels';
export const UNLINKED_CAP = 50;

const clean = (e) => {
    const platform = String(e?.platform || '');
    const channelId = String(e?.channelId ?? '');
    return (platform === 'twitch' || platform === 'kick') && /^\d{1,20}$/.test(channelId) ? { platform, channelId } : null;
};
const same = (a, b) => a.platform === b.platform && a.channelId === b.channelId;

export function unlinkedChatChannels(profile) {
    const raw = profile?.settings?.[UNLINKED_KEY];
    const out = [];
    for (const e of Array.isArray(raw) ? raw : []) {
        const c = clean(e);
        if (c && !out.some((x) => same(x, c))) out.push(c);
    }
    return out;
}

export async function rememberUnlinkedChatChannel(store, profileId, entry, { log = null } = {}) {
    try {
        const c = clean(entry);
        if (!c || !profileId) return false;
        const list = unlinkedChatChannels(await store.getProfile(profileId)).filter((x) => !same(x, c));
        list.push(c);
        await store.setSettingsKey(profileId, UNLINKED_KEY, list.slice(-UNLINKED_CAP));
        return true;
    } catch (err) {
        log?.warn?.('[StreamBot] could not remember an unlinked chat bot channel', { profileId, error: err?.message });
        return false;
    }
}

export async function forgetUnlinkedChatChannel(store, profileId, entry, { log = null } = {}) {
    try {
        const c = clean(entry);
        if (!c || !profileId) return false;
        const list = unlinkedChatChannels(await store.getProfile(profileId));
        if (!list.some((x) => same(x, c))) return false;
        const left = list.filter((x) => !same(x, c));
        await store.setSettingsKey(profileId, UNLINKED_KEY, left.length ? left : null);
        return true;
    } catch (err) {
        log?.warn?.('[StreamBot] could not forget an unlinked chat bot channel', { profileId, error: err?.message });
        return false;
    }
}

export async function unlinkChatChannel({ store, profileId, platform, channelId, pause, log = null } = {}) {
    let paused = false;
    let failed = false;
    try { paused = !!(await pause())?.paused; } catch (err) {
        failed = true;
        log?.warn?.('[StreamBot] chat bot channel switch-off failed', { profileId, error: err?.message });
    }
    const remembered = paused || failed ? await rememberUnlinkedChatChannel(store, profileId, { platform, channelId }, { log }) : false;
    return { paused, remembered };
}

export default { UNLINKED_KEY, UNLINKED_CAP, unlinkedChatChannels, rememberUnlinkedChatChannel, forgetUnlinkedChatChannel, unlinkChatChannel };
