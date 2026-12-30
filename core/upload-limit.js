/*
 * How big a file may be that the bot posts on Discord. One place, so the next change of the limit is one line.
 *
 * 20 MiB per file since 3 September 2026 (before: 10), for bots and webhooks too, and more in a boosted server: 50 MB from
 * level 2, 100 MB from level 3. https://docs.discord.com/developers/reference (Uploading Files), the changelog of
 * 3 September 2026 and Discord's Server Boosting FAQ.
 */
const MIB = 1024 * 1024;

/** In a direct message and in a server without boosts. */
export const UPLOAD_LIMIT = 20 * MIB;

/** The largest file in bytes the bot may post in this server ({ premiumTier } is enough). */
export function uploadLimit(guild) {
    const level = Number(guild?.premiumTier) || 0;
    return level >= 3 ? 100 * MIB : level === 2 ? 50 * MIB : UPLOAD_LIMIT;
}

/** "20 MB", for texts. */
export const uploadSize = (guild) => `${uploadLimit(guild) / MIB} MB`;

/** Did Discord refuse the message because its files are too big? */
export const refusedAsTooBig = (err) => err?.code === 40005 || err?.status === 413;
