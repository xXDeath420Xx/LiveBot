/*
 * The key of a private link (the takeover form: /owner/<43 characters>), as it may appear in a log.
 *
 * Knowing the key is the permission, so the key itself is never written anywhere a log reader could copy it
 * from. A short hash names the link well enough to follow one link through the log.
 */
import crypto from 'crypto';

/** "link:1a2b3c4d" for a key. */
export const keyTag = (key) => `link:${crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 8)}`;

const KEY_IN_PATH = /(^|\/)([A-Za-z0-9_-]{43})(?=[/?#]|$)/g;

/** A request path with any link key in it replaced by its short hash. */
export const maskLinkKeys = (path) => String(path ?? '').replace(KEY_IN_PATH, (m, slash, key) => `${slash}${keyTag(key)}`);

export default { keyTag, maskLinkKeys };
