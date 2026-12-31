/*
 * The accounts a person has linked to their Discord account: /settings/accounts (dashboard/routes/linked-accounts.js).
 *
 * This only reads the tables the features keep, and links nothing itself: every account is linked where it always was, on
 * `page` or with `command`. Unlinking goes to the feature's own address (`unlinkAt`) when the site has one; the others are
 * in UNLINK below and do what their command does. An account with neither says how (`unlinkBy`).
 *
 * linkedAccounts(userId) -> { accounts: [{ key, name, use, stops, page, command, unlinkAt, canUnlink, unlinkBy, linked }], channels }
 *   linked    null, or { as, since, note, bad, href, again }: who it is, when, what the person should know about it, and what the
 *             button to `page` says (none without it)
 *   channels  the Twitch, Kick and YouTube channels of their stream bot and Restream: [{ platform, name, where, manage }]
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { accountOfMember, canSignIn, forgetAccount, PAGE } from './destiny/signin.js';

/** How a Twitch link came about, best first. The rest are guesses from a name. */
const SIGNED = ['oauth', 'admin', 'confirmed', 'presence'];
const PLATFORM = { twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube', tiktok: 'TikTok', facebook: 'Facebook' };

const first = async (db, sql, userId) => (await db.execute(sql, [userId]))[0][0] || null;

const ACCOUNTS = [
    {
        key: 'twitch', name: 'Twitch', page: '/link/twitch', unlinkAt: { method: 'POST', url: '/link/twitch/unlink' },
        use: 'Roles for being a moderator or VIP on a Twitch channel, Stream XP, and your own numbers and rewards.',
        stops: 'Servers no longer give you Twitch roles or Stream XP.',
        async read(db, userId) {
            const own = await first(db, 'SELECT twitch_username, verified_at FROM twitch_oauth_accounts WHERE discord_user_id = ?', userId);
            if (own) return { as: own.twitch_username, since: own.verified_at, again: 'Change' };
            const [rows] = await db.execute('SELECT twitch_username, link_source FROM community_twitch_links WHERE discord_user_id = ? ORDER BY last_checked DESC LIMIT 20', [userId]);
            const row = rows.find((r) => SIGNED.includes(r.link_source)) || rows[0];
            if (!row) return null;
            return SIGNED.includes(row.link_source) ? { as: row.twitch_username, since: null, again: 'Change' }
                : { as: row.twitch_username, since: null, guess: true, again: 'Link your account', note: 'You did not link this yourself: it was matched by name. Link your account to make it certain, or remove it.' };
        },
    },
    {
        key: 'discord-links', name: 'Links in Discord', page: '/auth/discord/linked-role/start',
        use: 'Lets a server give a role for a Twitch fact, such as being a partner, through "Links" on the role.',
        stops: 'Discord takes back the roles you got this way.',
        async read(db, userId) {
            const r = await first(db, 'SELECT connected_at FROM user_linked_role_tokens WHERE discord_user_id = ?', userId);
            return r && { as: null, since: r.connected_at };
        },
    },
    {
        key: 'steam', name: 'Steam', command: '/steam link',
        use: 'Counts your games in the Steam library of your servers, for game nights and "who has this".',
        stops: 'Your games no longer count in any server, and our copy of your game list is deleted.',
        async read(db, userId) {
            const r = await first(db, 'SELECT steam_id64, linked_at, game_count, sync_status FROM steam_links WHERE discord_user_id = ?', userId);
            if (!r) return null;
            return {
                as: null, since: r.linked_at, href: `https://steamcommunity.com/profiles/${r.steam_id64}`,
                ...(r.sync_status === 'private' ? { bad: true, note: 'Your game list is private on Steam, so nothing is counted.' } : { note: `${Number(r.game_count) || 0} games` }),
            };
        },
    },
    {
        key: 'destiny', name: 'Bungie', get page() { return canSignIn() ? PAGE : null; }, command: '/destiny link',
        use: 'Shows your Destiny 2 career in the servers you choose, puts you on their leaderboards, and lets them give you the role of their clan.',
        stops: 'Every server forgets your Bungie account and your numbers. Roles your clan gave you are taken back.',
        async read(db, userId) {
            const own = await accountOfMember(userId, db);
            const [rows] = await db.execute("SELECT bungie_name, linked_at, problem FROM destiny_links WHERE user_id = ? ORDER BY linked_at", [userId]);
            if (!own && !rows.length) return null;
            const where = rows.length ? `Shown in ${rows.length} server${rows.length === 1 ? '' : 's'}.` : 'Not shown in any server.';
            if (own && rows.some((r) => r.problem === 'moved')) return { as: own.who.name, since: own.since, bad: true, again: 'Sign in again', note: 'Bungie no longer knows this account, probably because cross save was changed. Sign in with Bungie again.' };
            if (own) return { as: own.who.name, since: own.since, again: 'Manage', note: where };
            return { as: [...new Set(rows.map((r) => r.bungie_name))].join(', '), since: rows[0].linked_at, again: 'Confirm it', note: `${where} You typed it: nobody checked that it is yours.` };
        },
    },
    {
        key: 'spotify', name: 'Spotify', command: '/spotify link',
        use: 'Plays Spotify through your own account in voice channels. Needs Spotify Premium.',
        stops: 'The sign-in we keep for it is deleted.',
        async read(db, userId) {
            const r = await first(db, 'SELECT spotify_user, linked_at FROM spotify_links WHERE user_id = ?', userId);
            return r && { as: r.spotify_user, since: r.linked_at };
        },
    },
    {
        // Offered only to people who have it: the command is in the list only while Last.fm answers us.
        key: 'lastfm', name: 'Last.fm', onlyLinked: true, command: '/music lastfm link',
        use: 'Your listening history and charts.', stops: 'The music commands no longer know your Last.fm name.',
        async read(db, userId) {
            const r = await first(db, 'SELECT lastfm_username, linked_at FROM lastfm_accounts WHERE discord_id = ?', userId);
            return r && { as: r.lastfm_username, since: r.linked_at };
        },
    },
    {
        key: 'throne', name: 'Throne', command: '/creator throne link',
        use: 'Your wishlist in the Throne commands and in your stream bot\'s alerts.',
        stops: 'The Throne commands and your stream bot no longer know which wishlist is yours.',
        async read(db, userId) {
            const r = await first(db, 'SELECT throne_username, linked_at FROM throne_user_links WHERE user_id = ?', userId);
            return r && { as: r.throne_username, since: r.linked_at, href: `https://throne.com/${encodeURIComponent(r.throne_username)}` };
        },
    },
    {
        key: 'buymeacoffee', name: 'Buy Me a Coffee', page: '/buymeacoffee', unlinkAt: { method: 'DELETE', url: '/api/me/buymeacoffee/link' },
        use: 'Posts your new supporters in the servers you choose.',
        stops: 'New supporters are no longer posted, and the key you gave us is deleted.',
        async read(db, userId) {
            const r = await first(db, 'SELECT linked_at, key_rejected_at FROM bmc_user_links WHERE user_id = ?', userId);
            return r && { as: null, since: r.linked_at, ...(r.key_rejected_at ? { bad: true, again: 'Link again', note: 'Buy Me a Coffee no longer accepts the key you gave us. Link it again with a new one.' } : {}) };
        },
    },
];

/** Unlinking for accounts whose only way out was a command. Each does what that command does. */
const UNLINK = {
    async steam(db, userId) {
        const { unlinkEverywhere, refreshPanels } = await import('./steam-library-manager.js');
        refreshPanels(await unlinkEverywhere(userId), 2000);
    },
    // A player that is still running is stopped by the bot when it is idle (core/spotify-connect-manager.js).
    spotify: (db, userId) => db.execute('DELETE FROM spotify_links WHERE user_id = ?', [userId]),
    lastfm: (db, userId) => db.execute('DELETE FROM lastfm_accounts WHERE discord_id = ?', [userId]),
    destiny: (db, userId) => forgetAccount(userId, db),
    throne: (db, userId) => db.execute('DELETE FROM throne_user_links WHERE user_id = ?', [userId]),
    async 'discord-links'(db, userId, { roles = () => import('./discord-linked-roles.js') } = {}) {
        // Tell Discord that nothing is true any more, so that it takes the roles back; then forget the sign-in.
        const row = await first(db, 'SELECT access_token_enc FROM user_linked_role_tokens WHERE discord_user_id = ?', userId);
        if (row) {
            try {
                const { default: encryption } = await import('../utils/encryption.js');   // only here: the page itself needs no key
                const { pushMetadata, _schema } = await roles();
                await pushMetadata(encryption.decrypt(JSON.parse(row.access_token_enc)), Object.fromEntries(_schema.map((f) => [f.key, false])));
            } catch (err) { logger.warn('[LinkedAccounts] Discord was not told that a link ended', { error: err.message }); }
        }
        await db.execute('DELETE FROM user_linked_role_tokens WHERE discord_user_id = ?', [userId]);
    },
};

async function read(db, account, userId) {
    try { return { linked: await account.read(db, userId) }; } catch (err) {
        logger.warn('[LinkedAccounts] could not read an account', { account: account.key, error: err.message });
        return { linked: null, failed: true };
    }
}

async function channelsOf(db, userId) {
    const rows = async (sql) => { try { return (await db.execute(sql, [userId]))[0]; } catch (err) { logger.warn('[LinkedAccounts] could not read the channels', { error: err.message }); return []; } };
    const [bot, restream] = await Promise.all([
        rows('SELECT c.platform, c.display_name, c.login FROM stream_bot_channels c JOIN stream_bot_profiles p ON p.id = c.profile_id WHERE p.owner_discord_id = ? ORDER BY c.id'),
        rows('SELECT platform, platform_username FROM stream_platform_accounts WHERE owner_discord_id = ? ORDER BY id'),
    ]);
    const label = (p) => PLATFORM[p] || p;
    return [
        ...bot.map((c) => ({ platform: label(c.platform), name: c.display_name || c.login, where: 'Stream bot', manage: '/stream/bot/connections' })),
        ...restream.map((c) => ({ platform: label(c.platform), name: c.platform_username, where: 'Restream', manage: '/stream' })),
    ];
}

export async function linkedAccounts(userId, { db = pool } = {}) {
    const id = String(userId);
    const [states, channels] = await Promise.all([Promise.all(ACCOUNTS.map((a) => read(db, a, id))), channelsOf(db, id)]);
    const accounts = ACCOUNTS.map((a, i) => ({
        key: a.key, name: a.name, use: a.use, stops: a.stops || null, page: a.page || null, command: a.command || null,
        unlinkAt: a.unlinkAt || null, canUnlink: Boolean(a.unlinkAt || UNLINK[a.key]), unlinkBy: a.unlinkBy || null, onlyLinked: Boolean(a.onlyLinked), ...states[i],
    })).filter((a) => a.linked || !a.onlyLinked);
    return { accounts, channels };
}

/** Unlink one of a person's own accounts. False when this module does not do it for that account. */
export async function unlinkAccount(userId, key, { db = pool, ...deps } = {}) {
    if (!Object.hasOwn(UNLINK, String(key))) return false;
    await UNLINK[key](db, String(userId), deps);
    return true;
}
