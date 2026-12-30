/**
 * Wave 688: four names of the scam lists, checked one by one on 30 December 2026.
 *
 *   ALLOWED   Real companies the community lists name by mistake: who runs them is certain, and strangers cannot publish under their
 *             name. They go where an approved dispute goes (core/domain-reports.js): the global allow list, link_policy_domains of
 *             server '0', with the reason as its note. The sync reads that list, so a feed that still names them does not bring them
 *             back. An allowed name covers everything below it.
 *   BLOCKED   yotpo.com is a real company too, but shops send mails whose links go through em.yotpo.com, and in December 2026 the order
 *             data of its shops' customers was stolen: mails that quote real orders are to be expected. Its feed has dropped it, so it
 *             would have left our list after 30 days. As a 'manual' row it stays, also when a feed names it again.
 *
 * Both are listed on the Domain reports page of the reviewers and can be taken back there. A server that wants yotpo.com adds it to its
 * own allowed domains. Re-runnable. Apply directly: import { up } and call up(pool).
 */
export const ALLOWED = Object.freeze({
    'nitrokey.com': 'Nitrokey GmbH near Berlin, security keys. On a list since 2022 between fake Nitro names, by mistake. Checked 2026-12-30.',
    'lifeatspotify.com': 'The careers site of Spotify, registered to Spotify AB. No reason for its listing was found. Checked 2026-12-30.',
    'asurion.com': 'Asurion, Nashville, phone and device insurance. No reason for its listing was found. Checked 2026-12-30.',
});
export const BLOCKED = Object.freeze(['yotpo.com']);

export async function up(pool) {
    for (const [domain, note] of Object.entries(ALLOWED)) {
        await pool.execute(
            `INSERT INTO link_policy_domains (guild_id, domain, kind, note) VALUES ('0', ?, 'allow', ?)
             ON DUPLICATE KEY UPDATE kind = 'allow', note = VALUES(note)`, [domain, note]);
        await pool.execute('DELETE FROM phishing_domains WHERE domain IN (?, ?)', [domain, `www.${domain}`]);
    }
    for (const domain of BLOCKED) {
        await pool.execute(
            `INSERT INTO phishing_domains (domain, source, last_seen_at) VALUES (?, 'manual', NOW())
             ON DUPLICATE KEY UPDATE source = 'manual', last_seen_at = NOW()`, [domain]);
    }
}

/** The feeds decide again: at the next sync they bring back what they still name, and what they do not name leaves after 30 days. */
export async function down(pool) {
    for (const [domain, note] of Object.entries(ALLOWED)) {
        await pool.execute("DELETE FROM link_policy_domains WHERE guild_id = '0' AND domain = ? AND note = ?", [domain, note]);
    }
    for (const domain of BLOCKED) {
        await pool.execute("UPDATE phishing_domains SET source = 'phishing-database' WHERE domain = ? AND source = 'manual'", [domain]);
    }
}

export default { up, down };
