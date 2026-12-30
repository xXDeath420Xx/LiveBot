/**
 * Rickroll filter
 *
 * Deletes links to Rick Astley's "Never Gonna Give You Up" in servers that switched "Remove rickrolls" on (the Link filter
 * page, link_policy_config.rickroll_enabled; it works with the link filter itself on or off). Matches only the known video ids
 * across every form of a YouTube link (watch?v=, youtu.be/, /embed/, /shorts/, /v/, /live/), so no other link is affected.
 * The settings are only read when a message has one of those videos.
 */
import logger from '../utils/logger.js';
import { displayNameFor } from '../utils/display-name.js';
import { effectiveContent } from '../utils/message-effective-content.js';
import { removesRickrolls } from '../core/link-filter.js';
import { isIgnoredChannel, protectionHold } from '../core/protection-exempt.js';

// Known Rick Astley "Never Gonna Give You Up" / rickroll YouTube video IDs.
// Add IDs here to catch additional reuploads.
const RICKROLL_IDS = new Set([
  'dQw4w9WgXcQ', // Rick Astley - Never Gonna Give You Up (Official Video)
  'oHg5SJYRHA0', // RickRoll'D (the original 2007 rickroll)
  'LLFhKaqnWwk', // Never Gonna Give You Up (Official Animated Video)
]);

// Extract candidate 11-char YouTube video IDs from message content, covering
// every common URL form. We only ACT when an extracted id is a known rickroll,
// so the loose watch?v= form can't cause false positives on other links.
const YT_ID_PATTERNS = [
  /youtu\.be\/([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/gi,
  /youtube\.com\/(?:embed|shorts|v|live)\/([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/gi,
  /youtube\.com\/watch\?(?:[^\s#]*&)?v=([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/gi,
];

function findRickrollId(content) {
  if (!content || !/youtu/i.test(content)) return null; // fast path: no regex on normal messages
  for (const re of YT_ID_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(content)) !== null) {
      if (RICKROLL_IDS.has(m[1])) return m[1];
    }
  }
  return null;
}

export default {
  name: 'messageCreate',
  /**
   * New messages; events/messageUpdate.js calls it for edited ones.
   * @param {{ before?: string }} [opts]  before: an edited message's text before the edit; a link that was there already stays
   * @returns {Promise<boolean>} true when the message was removed
   */
  async execute(message, { before = '' } = {}) {
    if (message.author?.bot || !message.guild || message.system) return false;

    const id = findRickrollId(effectiveContent(message));
    if (!id || findRickrollId(before) || !await removesRickrolls(message.guild.id)) return false;
    // Channels and categories on the protection ignore list (core/protection-exempt.js).
    if (await isIgnoredChannel(message.channel)) return false;
    // Unified allowlist / global pause (core/protection-exempt.js logs the skip).
    if (await protectionHold(message.member ?? { guild: message.guild, id: message.author.id, user: message.author }, 'delete', 'Rickroll filter')) return false;

    try {
      await message.delete();
    } catch (err) {
      logger.warn(`[RickrollFilter] Failed to delete rickroll in guild ${message.guild.id}: ${err.message}`);
      return false;
    }
    logger.info(`[RickrollFilter] Deleted rickroll (${id}) from ${message.author.tag} in guild ${message.guild.id} #${message.channel.id}`);
    const who = displayNameFor(message.member || message.author, message.guild);
    const notice = await message.channel.send({ content: `🚫 Nice try, ${who} — no rickrolls here.`, allowedMentions: { parse: [] } }).catch(() => null);
    if (notice) setTimeout(() => notice.delete().catch(() => {}), 6000).unref?.();
    return true;
  },
};
