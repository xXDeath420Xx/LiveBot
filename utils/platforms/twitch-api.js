import axios from 'axios';
import logger from '../logger.js';

import { getAccessToken as sharedAppToken } from './twitch.js';

/**
 * Twitch app access token. Shared with utils/platforms/twitch.js since 2026-11-18: both modules used to
 * fetch and cache their own token. One token, one refresh.
 * @returns {Promise<string>} Access token
 */
async function getAccessToken() {
  return sharedAppToken();
}

/**
 * Validate Twitch username format
 * @param {string} username - Username to validate
 * @returns {boolean} True if valid
 */
function isValidTwitchUsername(username) {
  if (!username || typeof username !== 'string') return false;
  const trimmed = username.trim();
  if (trimmed.length < 4 || trimmed.length > 25) return false;
  return /^[a-zA-Z0-9_]+$/.test(trimmed);
}

/**
 * Validate Twitch user ID format (numeric only)
 * @param {string} userId - User ID to validate
 * @returns {boolean} True if valid
 */
function isValidTwitchUserId(userId) {
  if (!userId || typeof userId !== 'string') return false;
  const trimmed = userId.trim();
  return /^[0-9]+$/.test(trimmed) && trimmed.length > 0;
}

/**
 * Check if a Twitch streamer is currently live
 * @param {string} twitchUsername - Twitch username
 * @returns {Promise<boolean>} True if live, false otherwise
 */
async function isStreamerLive(twitchUsername) {
  if (!isValidTwitchUsername(twitchUsername)) {
    logger.warn(`Invalid Twitch username format: "${twitchUsername}" - skipping API call`, { category: 'twitch' });
    return false;
  }

  try {
    const token = await getAccessToken();
    const response = await axios.get(
      `https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(twitchUsername.trim().toLowerCase())}`,
      {
        headers: {
          'Client-ID': process.env.TWITCH_CLIENT_ID,
          'Authorization': `Bearer ${token}`
        }
      }
    );
    return response.data.data.length > 0;
  } catch (error) {
    const errorData = axios.isAxiosError(error) ? (error.response?.data || error.message) : 'Unknown error';
    logger.error(`Error checking if streamer ${twitchUsername} is live:`, { error: errorData, category: 'twitch' });
    return false;
  }
}

/**
 * Get stream details for a Twitch streamer
 * @param {string} twitchUsername - Twitch username
 * @returns {Promise<Object|null>} Stream data or null if offline/error
 */
async function getStreamDetails(twitchUsername) {
  if (!isValidTwitchUsername(twitchUsername)) {
    logger.warn(`Invalid Twitch username format for stream details: "${twitchUsername}" - skipping API call`, { category: 'twitch' });
    return null;
  }

  try {
    const token = await getAccessToken();
    const response = await axios.get(
      `https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(twitchUsername.trim().toLowerCase())}`,
      {
        headers: {
          'Client-ID': process.env.TWITCH_CLIENT_ID,
          'Authorization': `Bearer ${token}`
        }
      }
    );
    return response.data.data[0] || null;
  } catch (error) {
    const errorData = axios.isAxiosError(error) ? (error.response?.data || error.message) : 'Unknown error';
    logger.error(`Error getting stream details for ${twitchUsername}:`, { error: errorData, category: 'twitch' });
    return null;
  }
}

/**
 * Ask Twitch for a broadcaster's schedule: { response, none }. `none` is Twitch's 404 for somebody who has not set one up
 * (or has nothing left on it), which is most accounts: a normal answer and not an error, so it is not logged as one.
 */
async function askSchedule(twitchUserId) {
  // Validate broadcaster_id is a numeric user ID, not a username
  if (!isValidTwitchUserId(twitchUserId)) {
    logger.warn(`Invalid Twitch user ID for schedule: "${twitchUserId}" - broadcaster_id must be numeric`, { category: 'twitch' });
    return { response: null, none: false };
  }

  try {
    const token = await getAccessToken();
    const response = await axios.get(
      `https://api.twitch.tv/helix/schedule?broadcaster_id=${encodeURIComponent(twitchUserId.trim())}`,
      {
        headers: {
          'Client-ID': process.env.TWITCH_CLIENT_ID,
          'Authorization': `Bearer ${token}`
        }
      }
    );
    return { response, none: false };
  } catch (error) {
    const errorData = axios.isAxiosError(error) ? (error.response?.data || error.message) : 'Unknown error';
    const status = axios.isAxiosError(error) ? error.response?.status : null;
    const msg = String(errorData?.message || '');
    if (status === 404 && /(schedule|segments) w(as|ere) not found/i.test(msg)) {
      logger.debug(`No Twitch schedule configured for ${twitchUserId}`, { category: 'twitch' });
      return { response: null, none: true };
    }

    logger.error(`Error getting stream schedule for ${twitchUserId}:`, { error: errorData, category: 'twitch' });
    return { response: null, none: false };
  }
}

/**
 * Get stream schedule for a Twitch broadcaster
 * @param {string} twitchUserId - Twitch user ID (must be numeric)
 * @returns {Promise<Object|null>} Schedule response, or null if there is none or on an error
 */
async function getStreamSchedule(twitchUserId) {
  return (await askSchedule(twitchUserId)).response;
}

/**
 * A broadcaster's planned streams, and whether Twitch answered at all: { answered, segments, more }. An empty list means
 * "nothing planned" only when answered is true. more: the list goes on, Twitch gives the next 20.
 */
async function getPlannedStreams(twitchUserId) {
  const { response, none } = await askSchedule(twitchUserId);
  return { answered: none || !!response, segments: response?.data?.data?.segments || [], more: !!response?.data?.pagination?.cursor };
}

/**
 * Get Twitch user by username or user ID
 * @param {string} identifier - Username or user ID
 * @returns {Promise<Object|null>} User data or null if not found
 */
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

/**
 * Get Twitch team members by team name
 * @param {string} teamName - Team name
 * @returns {Promise<Array|null>} Array of team members or null if error
 */
async function getTwitchTeamMembers(teamName) {
  if (!teamName || typeof teamName !== 'string' || teamName.trim().length === 0) {
    logger.warn(`Invalid Twitch team name: "${teamName}" - skipping API call`, { category: 'twitch' });
    return null;
  }

  const token = await getAccessToken();
  if (!token) return null;

  try {
    const response = await axios.get(
      `https://api.twitch.tv/helix/teams?name=${encodeURIComponent(teamName.trim().toLowerCase())}`,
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
 * Get multiple Twitch users by username, or by numeric id.
 *
 * Id lookups are what make rename detection possible: the id is stable, so resolving by it tells
 * you the account's CURRENT login and therefore whether the name you stored has changed.
 *
 * @param {string[]} usernames - usernames, or numeric ids when paramType is 'id'
 * @param {'login'|'id'} [paramType='login']
 * @returns {Promise<Array>} Array of user data
 */
async function getTwitchUsers(usernames, paramType = 'login') {
  const token = await getAccessToken();
  if (!token || usernames.length === 0) return [];

  // Twitch API allows up to 100 users per request
  const maxPerRequest = 100;
  const chunks = [];
  for (let i = 0; i < usernames.length; i += maxPerRequest) {
    chunks.push(usernames.slice(i, i + maxPerRequest));
  }

  const allUsers = [];
  for (const chunk of chunks) {
    const loginParams = chunk
      .map(u => `${paramType}=${encodeURIComponent(paramType === 'id' ? String(u) : String(u).toLowerCase())}`)
      .join('&');
    try {
      const response = await axios.get(
        `https://api.twitch.tv/helix/users?${loginParams}`,
        {
          headers: {
            'Client-ID': process.env.TWITCH_CLIENT_ID,
            'Authorization': `Bearer ${token}`
          }
        }
      );
      if (response.data.data) {
        allUsers.push(...response.data.data);
      }
    } catch (error) {
      const errorData = axios.isAxiosError(error) ? (error.response?.data || error.message) : 'Unknown error';
      logger.error(`[Twitch Batch User Check Error]:`, { error: errorData, category: 'twitch' });
    }
  }
  return allUsers;
}

/**
 * Check if Twitch API is accessible
 * @returns {Promise<boolean>} True if API is accessible
 */
async function getApiStatus() {
  try {
    await getAccessToken();
    return true;
  } catch (error) {
    return false;
  }
}

export {
  isStreamerLive,
  getStreamDetails,
  getAccessToken,
  getStreamSchedule,
  getPlannedStreams,
  getTwitchUser,
  getTwitchUsers,
  getTwitchTeamMembers,
  getApiStatus
};
