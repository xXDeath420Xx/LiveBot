/**
 * Wave 575 — GIFs waiting for a link decision (audit of 29 December 2026, MOD-11). Discord's own GIF picker sends
 * klipy.com links since autumn 2026. The link filter did not know the site and queued every GIF as an unknown link: 248
 * of the 249 entries waiting on the Link filter page, with the one real question buried under them. The site is a GIF
 * site now (core/link-policy.js MEDIA_HOSTS), so its waiting entries are settled as allowed. Nothing was ever removed
 * for them, and no server's own list of sites changes.
 *
 * Safe to run twice: a settled entry is not waiting any more. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query("UPDATE link_policy_decisions SET decision = 'approved', decided_at = NOW() WHERE decision = 'pending' AND domain = ?", ['klipy.com']);
}

/** Which entries were waiting is not kept, and nothing depends on it. */
export async function down() {}

export default { up, down };
