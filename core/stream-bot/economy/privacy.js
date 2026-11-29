/*
 * Stream bot Wave G data in /privacy (migration 510), called from core/stream-bot/privacy.js.
 *
 *   economyExport(db, { profileId, accounts, prefix }) → { tables: { name: rows[] } }
 *       as the streamer: their viewers' inventories, tier grants and season XP; as a viewer (their Twitch / Kick accounts): their
 *       held bets, inventory, tiers and season XP in every streamer's channel
 * Deleting: every Wave G row belongs to a viewer record (stream_bot_viewers, FK cascade), so deleting a viewer's records deletes
 * them too; a streamer's own rows go with their profile (FK cascade). Nothing here throws when migration 510 has not run.
 */
import { createEconomyStore } from './store.js';

export async function economyExport(db, { profileId = null, accounts = [], prefix = 'stream_bot_' } = {}) {
    const tables = {};
    try {
        const s = createEconomyStore({ db, prefix });
        if (!(await s.available())) return { tables };
        if (profileId) {
            const p = await s.exportProfile(profileId);
            if (p.inventory.length) tables[`${prefix}inventory`] = p.inventory;
            if (p.tiers.length) tables[`${prefix}tier_grants`] = p.tiers;
            if (p.pass.length) tables[`${prefix}pass_progress`] = p.pass;
        }
        if (accounts.length) {
            const a = await s.exportAccounts(accounts);
            if (a.holds.length) tables[`${prefix}point_holds_yours`] = a.holds;
            if (a.inventory.length) tables[`${prefix}inventory_yours`] = a.inventory;
            if (a.tiers.length) tables[`${prefix}tier_grants_yours`] = a.tiers;
            if (a.pass.length) tables[`${prefix}pass_progress_yours`] = a.pass;
        }
    } catch { /* not created yet */ }
    return { tables };
}

export default { economyExport };
