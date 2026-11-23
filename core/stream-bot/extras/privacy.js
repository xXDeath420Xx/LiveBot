/*
 * Stream bot wave 3 data in /privacy (migration 483), called from core/stream-bot/privacy.js.
 *
 *   extrasExport(db, { accounts, prefix }) → { tables: { name: rows[] } }   a viewer's extra currency balances in every channel
 *   extrasDelete(db, { accounts, prefix }) → { table: count }
 * A streamer's own balances table goes with their profile (FK cascade); a viewer's rows also go when their viewer record is
 * deleted (FK cascade on stream_bot_viewers). Nothing here throws when migration 483 has not run.
 */
import { createCurrencyStore } from './currency-store.js';

export async function extrasExport(db, { accounts = [], prefix = 'stream_bot_' } = {}) {
    const tables = {};
    try {
        const cs = createCurrencyStore({ db, prefix });
        if (!accounts.length || !(await cs.available())) return { tables };
        const rows = await cs.exportAccounts(accounts);
        if (rows.length) tables[`${prefix}currency_balances_about_you`] = rows;
    } catch { /* not created yet */ }
    return { tables };
}

export async function extrasDelete(db, { accounts = [], prefix = 'stream_bot_' } = {}) {
    const counts = {};
    try {
        const cs = createCurrencyStore({ db, prefix });
        if (!accounts.length || !(await cs.available())) return counts;
        const n = await cs.deleteAccounts(accounts);
        if (n) counts[`${prefix}currency_balances`] = n;
    } catch { /* not created yet */ }
    return counts;
}

export default { extrasExport, extrasDelete };
