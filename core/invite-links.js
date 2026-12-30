/*
 * What counts as a Discord invite link, and whose it is: one check for the invite filter (events/inviteLinkFilter.js) and
 * the AutoMod rule "Invite links" (core/automod.js), on new and on edited messages. Each used to have a list of its
 * own: the rule missed discord.com/invite, and neither knew an invite to the server it was posted in.
 */
import { cachedInvite } from './invite-cache.js';
import { resolveInvite } from './link-intel.js';

const INVITE_RE = /(discord\.gg|discord(?:app)?\.com\/invite|discord\.(?:io|me|li)|invite\.gg)\/(?:invite\/)?([a-z0-9_-]+)/gi;

/** The invites in a text. `real`: a code Discord knows; false for a page on a listing site (discord.me, invite.gg). */
export function inviteLinks(text) {
    return [...String(text || '').matchAll(INVITE_RE)].map(([, site, code]) => ({ code, real: /^discord(?:\.gg|(?:app)?\.com)/i.test(site) }));
}

/** Does this invite lead to the server it was posted in? Asks Discord (cached) when the server's own list does not say. */
async function isOwn(guild, { code, real }) {
    if (!real) return false;
    if (guild.vanityURLCode && guild.vanityURLCode.toLowerCase() === code.toLowerCase()) return true;
    if (cachedInvite(guild.id, code)) return true;
    return (await resolveInvite(guild.client, code))?.guildId === guild.id;
}

/**
 * Is there an invite to another server in a text? Invites to this server itself are fine.
 * @param {string} [before]  an edited message's text before the edit: what it had already is not looked at again
 */
export async function hasForeignInvite(guild, text, before = '') {
    const had = new Set(inviteLinks(before).map((i) => i.code));
    for (const invite of inviteLinks(text)) if (!had.has(invite.code) && !await isOwn(guild, invite)) return true;
    return false;
}
