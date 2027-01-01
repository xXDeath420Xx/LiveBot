import axios from 'axios';
import logger from '../logger.js';

let accessToken = null;
let tokenExpiresAt = 0;
let tokenRequest = null; // callers arriving while a token is being fetched share that request

async function getAccessToken() {
    if (accessToken && Date.now() < tokenExpiresAt) {
        return accessToken;
    }
    if (tokenRequest) return tokenRequest;
    tokenRequest = fetchAppToken().finally(() => { tokenRequest = null; });
    return tokenRequest;
}

/** Drop the cached app token so the next call fetches a new one (feed self-heal, core/feeds/self-heal.js). */
function forgetAppToken() {
    accessToken = null;
    tokenExpiresAt = 0;
}

async function fetchAppToken() {

    try {
        const response = await axios.post(
            `https://id.twitch.tv/oauth2/token?client_id=${process.env.TWITCH_CLIENT_ID}&client_secret=${process.env.TWITCH_CLIENT_SECRET}&grant_type=client_credentials`
        );
        accessToken = response.data.access_token;
        tokenExpiresAt = Date.now() + (response.data.expires_in * 1000) - (5 * 60 * 1000); // Refresh 5 mins before expiry
        logger.info('Successfully refreshed Twitch API token.', { category: 'twitch' });
        return accessToken;
    } catch (error) {
        const errorData = axios.isAxiosError(error) ? (error.response?.data || error.message) : 'Unknown error';
        logger.error('Failed to get Twitch API token:', { error: errorData, category: 'twitch' });
        throw new Error('Could not get Twitch API token.');
    }
}

/**
 * Validate Twitch username format
 * @param {string} username - Username to validate
 * @returns {boolean} True if valid
 */
function isValidTwitchUsername(username) {
    if (!username || typeof username !== 'string') return false;
    // Trim and check: Twitch usernames are 4-25 chars, alphanumeric + underscore only
    const trimmed = username.trim();
    if (trimmed.length < 4 || trimmed.length > 25) return false;
    return /^[a-zA-Z0-9_]+$/.test(trimmed);
}

/** The parts of a Helix stream the bot uses. */
function streamDetails(stream) {
    return {
        title: stream.title,
        game_name: stream.game_name,
        viewer_count: stream.viewer_count,
        // Format thumbnail URL by replacing template variables
        thumbnail_url: stream.thumbnail_url && stream.thumbnail_url.replace('{width}', '1920').replace('{height}', '1080'),
        started_at: stream.started_at,
        // Matched by the go-live title keyword filter (core/stream-alert-filters.js).
        tags: Array.isArray(stream.tags) ? stream.tags : []
    };
}

/**
 * Who of these channels is live, asked 100 at a time (GET /helix/streams takes up to 100 user ids or logins).
 * → Map of lower-case login -> the stream's details, or null when the channel is offline.
 * A login that is NOT in the map got no answer (refused with 429, timed out, Twitch down). That is "not known": whoever reads
 * this must not take it for "offline".
 * @param {Array<{ username: string, platform_user_id?: string }>} channels  asked by id where there is one (a login can change)
 */
async function liveStreams(channels) {
    const answers = new Map();
    const hasId = (c) => /^[0-9]+$/.test(String(c.platform_user_id || ''));
    const questions = [];
    const ask = (param, list, valueOf) => {
        for (let i = 0; i < list.length; i += 100) questions.push({ param, valueOf, batch: list.slice(i, i + 100) });
    };
    ask('user_id', channels.filter(hasId), (c) => String(c.platform_user_id));
    ask('user_login', channels.filter((c) => !hasId(c) && isValidTwitchUsername(c.username)), (c) => c.username.trim().toLowerCase());

    if (!questions.length) return answers;
    const token = await getAccessToken().catch(() => null); // says so in the log itself
    if (!token) return answers;
    for (const { param, valueOf, batch } of questions) {
        try {
            const response = await axios.get(
                `https://api.twitch.tv/helix/streams?first=100&${batch.map((c) => `${param}=${encodeURIComponent(valueOf(c))}`).join('&')}`,
                {
                    headers: {
                        'Client-ID': process.env.TWITCH_CLIENT_ID,
                        'Authorization': `Bearer ${token}`
                    },
                    timeout: 15_000
                }
            );
            if (!Array.isArray(response.data?.data)) throw new Error('answer without a list of streams');
            const live = new Map(response.data.data.map((s) => [String(param === 'user_id' ? s.user_id : s.user_login).toLowerCase(), s]));
            for (const c of batch) {
                const stream = live.get(valueOf(c));
                answers.set(c.username.toLowerCase(), stream ? streamDetails(stream) : null);
            }
        } catch (error) {
            const errorData = axios.isAxiosError(error) ? (error.response?.data || error.message) : error.message;
            logger.warn(`[Twitch] No answer on who of ${batch.length} channel(s) is live; they stay as they are until the next check`, { error: errorData, category: 'twitch' });
            if (error.response?.status === 429) break; // refused for asking too much: the other questions wait too
        }
    }
    return answers;
}

/** Is this channel live? Throws when Twitch did not answer, so nobody takes that for "offline" or keeps it in a cache. */
async function isStreamerLive(twitchUsername) {
    // Validate username before making API call
    if (!isValidTwitchUsername(twitchUsername)) {
        logger.warn(`Invalid Twitch username format: "${twitchUsername}" - skipping API call`, { category: 'twitch' });
        return false;
    }
    const username = twitchUsername.trim().toLowerCase();
    const answers = await liveStreams([{ username }]);
    if (!answers.has(username)) throw new Error(`Twitch did not answer whether ${username} is live`);
    return !!answers.get(username);
}

/** The live stream's details; null when the channel is offline or Twitch did not answer. */
async function getStreamDetails(twitchUsername) {
    // Validate username before making API call
    if (!isValidTwitchUsername(twitchUsername)) {
        logger.warn(`Invalid Twitch username format for stream details: "${twitchUsername}" - skipping API call`, { category: 'twitch' });
        return null;
    }
    const username = twitchUsername.trim().toLowerCase();
    return (await liveStreams([{ username }])).get(username) || null;
}

async function getTwitchUser(identifier) {
    if (!identifier || typeof identifier !== 'string' || identifier.trim().length === 0) {
        logger.warn(`Invalid Twitch identifier: "${identifier}" - skipping API call`, { category: 'twitch' });
        return null;
    }

    const token = await getAccessToken();
    if (!token) return null;

    const trimmed = identifier.trim();
    const isUserId = /^[0-9]+$/.test(trimmed);
    const param = isUserId ? 'id' : 'login';

    // Validate username format if not a user ID
    if (!isUserId && !isValidTwitchUsername(trimmed)) {
        logger.warn(`Invalid Twitch username format: "${trimmed}" - skipping API call`, { category: 'twitch' });
        return null;
    }

    try {
        const response = await axios.get(
            `https://api.twitch.tv/helix/users?${param}=${encodeURIComponent(trimmed.toLowerCase())}`,
            {
                headers: {
                    'Client-ID': process.env.TWITCH_CLIENT_ID,
                    'Authorization': `Bearer ${token}`
                }
            }
        );
        return response.data.data?.[0] || null;
    } catch (error) {
        const errorData = axios.isAxiosError(error) ? (error.response?.data || error.message) : 'Unknown error';
        logger.error(`[Twitch User Check Error] for "${identifier}":`, { error: errorData, category: 'twitch' });
        return null;
    }
}

async function getTwitchTeamMembers(teamName) {
    const token = await getAccessToken();
    if (!token) return null;

    try {
        const response = await axios.get(
            `https://api.twitch.tv/helix/teams?name=${teamName.toLowerCase()}`,
            {
                headers: {
                    'Client-ID': process.env.TWITCH_CLIENT_ID,
                    'Authorization': `Bearer ${token}`
                }
            }
        );
        return response.data.data?.[0]?.users || null;
    } catch (error) {
        const errorData = axios.isAxiosError(error) ? (error.response?.data || error.message) : 'Unknown error';
        logger.error(`[Twitch Team Check Error] for "${teamName}":`, { error: errorData, category: 'twitch' });
        return null;
    }
}

/**
 * @param {string[]} usernames
 * @param {{ failed?: string[] }} [opts]  failed: a list the caller gives; it gets the names Twitch gave no answer for, so
 *        "no such channel" and "no answer" can be told apart (core/streamer-add.js). Without it the two look the same.
 */
async function getTwitchUsers(usernames, { failed = null } = {}) {
    const token = await getAccessToken();
    if (!token) failed?.push(...usernames);
    if (!token || usernames.length === 0) return [];

    // Twitch API allows up to 100 users per request
    const maxPerRequest = 100;
    const chunks = [];
    for (let i = 0; i < usernames.length; i += maxPerRequest) {
        chunks.push(usernames.slice(i, i + maxPerRequest));
    }

    const allUsers = [];
    for (const chunk of chunks) {
        const loginParams = chunk.map(u => `login=${encodeURIComponent(u.toLowerCase())}`).join('&');
        try {
            const response = await axios.get(
                `https://api.twitch.tv/helix/users?${loginParams}`,
                {
                    headers: {
                        'Client-ID': process.env.TWITCH_CLIENT_ID,
                        'Authorization': `Bearer ${token}`
                    },
                    timeout: 15_000
                }
            );
            if (response.data.data) {
                allUsers.push(...response.data.data);
            }
        } catch (error) {
            const errorData = axios.isAxiosError(error) ? (error.response?.data || error.message) : 'Unknown error';
            logger.error(`[Twitch Batch User Check Error]:`, { error: errorData, category: 'twitch' });
            failed?.push(...chunk);
        }
    }
    return allUsers;
}

/**
 * Get the most recent archive VOD for a Twitch user.
 * @param {string} twitchUsername - Twitch username
 * @returns {Promise<{ url: string, title: string } | null>}
 */
async function getLatestVod(twitchUsername) {
    if (!twitchUsername || typeof twitchUsername !== 'string') return null;

    try {
        const user = await getTwitchUser(twitchUsername);
        if (!user) return null;

        const token = await getAccessToken();
        const response = await axios.get(
            `https://api.twitch.tv/helix/videos?user_id=${user.id}&first=1&type=archive`,
            {
                headers: {
                    'Client-ID': process.env.TWITCH_CLIENT_ID,
                    'Authorization': `Bearer ${token}`
                }
            }
        );

        const vod = response.data.data?.[0];
        if (!vod) return null;

        return { url: vod.url, title: vod.title };
    } catch (error) {
        const errorData = axios.isAxiosError(error) ? (error.response?.data || error.message) : 'Unknown error';
        logger.error(`[Twitch VOD] Error fetching latest VOD for ${twitchUsername}:`, { error: errorData, category: 'twitch' });
        return null;
    }
}

async function getFollowerCount(twitchUsername) {
    if (!twitchUsername || typeof twitchUsername !== 'string') return null;

    try {
        const user = await getTwitchUser(twitchUsername);
        if (!user) return null;

        const token = await getAccessToken();
        const response = await axios.get(
            `https://api.twitch.tv/helix/channels/followers?broadcaster_id=${user.id}`,
            {
                headers: {
                    'Client-ID': process.env.TWITCH_CLIENT_ID,
                    'Authorization': `Bearer ${token}`
                }
            }
        );

        return response.data.total ?? null;
    } catch (error) {
        const errorData = axios.isAxiosError(error) ? (error.response?.data || error.message) : 'Unknown error';
        logger.error(`[Twitch Followers] Error fetching follower count for ${twitchUsername}:`, { error: errorData, category: 'twitch' });
        return null;
    }
}

async function getApiStatus() {
    try {
        await getAccessToken();
        return true;
    } catch (error) {
        return false;
    }
}

/**
 * Get all VIPs for a channel using broadcaster's OAuth token.
 */
async function getChannelVIPs(broadcasterId, accessToken) {
    const vips = [];
    let cursor = null;
    do {
        const params = new URLSearchParams({ broadcaster_id: broadcasterId, first: '100' });
        if (cursor) params.set('after', cursor);
        const response = await axios.get(`https://api.twitch.tv/helix/channels/vips?${params}`, {
            headers: { 'Client-ID': process.env.TWITCH_CLIENT_ID, 'Authorization': `Bearer ${accessToken}` }
        });
        vips.push(...(response.data.data || []));
        cursor = response.data.pagination?.cursor || null;
    } while (cursor);
    return vips;
}

/**
 * Get all Moderators for a channel using broadcaster's OAuth token.
 */
async function getChannelModerators(broadcasterId, accessToken) {
    const mods = [];
    let cursor = null;
    do {
        const params = new URLSearchParams({ broadcaster_id: broadcasterId, first: '100' });
        if (cursor) params.set('after', cursor);
        const response = await axios.get(`https://api.twitch.tv/helix/moderation/moderators?${params}`, {
            headers: { 'Client-ID': process.env.TWITCH_CLIENT_ID, 'Authorization': `Bearer ${accessToken}` }
        });
        mods.push(...(response.data.data || []));
        cursor = response.data.pagination?.cursor || null;
    } while (cursor);
    return mods;
}

/**
 * Remove a VIP from a channel using broadcaster's OAuth token.
 */
async function removeChannelVIP(broadcasterId, userId, broadcasterAccessToken) {
    await axios.delete(`https://api.twitch.tv/helix/channels/vips?broadcaster_id=${broadcasterId}&user_id=${userId}`, {
        headers: { 'Client-ID': process.env.TWITCH_CLIENT_ID, 'Authorization': `Bearer ${broadcasterAccessToken}` }
    });
}

/**
 * Refresh a broadcaster's OAuth token.
 */
async function refreshBroadcasterToken(refreshToken) {
    const response = await axios.post('https://id.twitch.tv/oauth2/token', null, {
        params: {
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: process.env.TWITCH_CLIENT_ID,
            client_secret: process.env.TWITCH_CLIENT_SECRET
        }
    });
    return response.data;
}

export {
    liveStreams,
    isStreamerLive,
    getStreamDetails,
    getAccessToken,
    getTwitchUser,
    getTwitchUsers,
    getTwitchTeamMembers,
    getLatestVod,
    getFollowerCount,
    getApiStatus,
    getChannelVIPs,
    getChannelModerators,
    removeChannelVIP,
    refreshBroadcasterToken,
    forgetAppToken
};
