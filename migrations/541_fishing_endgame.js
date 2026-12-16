/**
 * Migration 541: /fish endgame — rebalance, prestige, titles, aquarium upgrades, tournament entry fees.
 *
 * fishing_players  + prestige, owned_titles, current_title, aquarium_level, economy_version
 * fishing_inventory + value_total: the summed value of the fish in that row, so a sale pays for each fish's own
 *                     weight (it priced every fish of a species at the biggest one ever caught, H-857). Rows already
 *                     there are filled in at the species' middle weight (their own weights were never stored), so a
 *                     later catch adds to a real total instead of to 0.
 * fishing_tournaments + entry_fee, pot (fees paid in)
 * fishing_tournament_entries + paid_fee
 *
 * Balances: fish now sell for a small fraction of what they did (H-856: about 80% of fish were Mythical with the
 * best gear, and Mythicals were worth up to ×120 on top of their base price). Every balance earned under the old
 * values is converted once: the first 2,000 fishcoins are kept and the rest is divided by 100 (convertLegacyCoins
 * in core/fishing-data.js), so small balances are untouched and the order of the leaderboard stays the same. The
 * same rule is applied to lifetime_earned and to fishing_guild_stats.earned. Gear, level, bestiary and records
 * are not changed.
 *
 * Idempotent: rows converted are marked economy_version = 2 and the column's default becomes 2, so new players
 * are never converted and a second run converts nothing. The guild tallies are converted only in the run that
 * adds economy_version.
 */
import { FISH_INDEX, SEASONAL, SHINY_SUFFIX, fishValue } from '../core/fishing-data.js';

const TABLES = new Set(['fishing_players', 'fishing_inventory', 'fishing_tournaments', 'fishing_tournament_entries', 'fishing_guild_stats']);

async function tableExists(db, table) {
  if (!TABLES.has(table)) throw new Error(`Refusing to inspect unknown table: ${table}`);
  const [rows] = await db.execute(
    'SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', [table]);
  return Number(rows[0].n) > 0;
}
async function columnExists(db, table, column) {
  const [rows] = await db.execute(
    'SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
    [table, column]);
  return Number(rows[0].n) > 0;
}
async function addCol(db, table, column, ddl) {
  if (!TABLES.has(table)) throw new Error(`Refusing to alter unknown table: ${table}`);
  if (!(await columnExists(db, table, column))) await db.execute(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

// The species of a bucket key ('cosmos:galaxydragon', '...#s' for shiny); seasonal fish are not in FISH_INDEX
// until their month's pool is built, so they are looked up in SEASONAL.
function metaForKey(key) {
  const base = key.endsWith(SHINY_SUFFIX) ? key.slice(0, -SHINY_SUFFIX.length) : key;
  if (FISH_INDEX[base]) return FISH_INDEX[base];
  const id = base.split(':')[1];
  return Object.values(SEASONAL).find(f => f.id === id) || null;
}

// SQL form of convertLegacyCoins(): keep the first 2,000, divide the rest by 100.
const convert = (col) => `IF(${col} <= 2000, ${col}, 2000 + FLOOR((${col} - 2000) / 100))`;

export async function up(db) {
  if (!(await tableExists(db, 'fishing_players'))) return;

  const firstRun = !(await columnExists(db, 'fishing_players', 'economy_version'));
  await addCol(db, 'fishing_players', 'prestige', 'prestige INT NOT NULL DEFAULT 0');
  await addCol(db, 'fishing_players', 'owned_titles', 'owned_titles JSON NULL');
  await addCol(db, 'fishing_players', 'current_title', 'current_title VARCHAR(32) NULL');
  await addCol(db, 'fishing_players', 'aquarium_level', 'aquarium_level INT NOT NULL DEFAULT 0');
  await addCol(db, 'fishing_players', 'economy_version', 'economy_version INT NOT NULL DEFAULT 1');

  await db.execute(
    `UPDATE fishing_players SET coins = ${convert('coins')}, lifetime_earned = ${convert('lifetime_earned')}, economy_version = 2
      WHERE economy_version < 2`);
  await db.execute('ALTER TABLE fishing_players ALTER COLUMN economy_version SET DEFAULT 2');

  if (firstRun && (await tableExists(db, 'fishing_guild_stats'))) {
    await db.execute(`UPDATE fishing_guild_stats SET earned = ${convert('earned')}`);
  }

  if (await tableExists(db, 'fishing_inventory')) {
    await addCol(db, 'fishing_inventory', 'value_total', 'value_total BIGINT NOT NULL DEFAULT 0');
    const [rows] = await db.execute('SELECT user_id, fish_key, quantity FROM fishing_inventory WHERE value_total = 0 AND quantity > 0');
    for (const r of rows) {
      const meta = metaForKey(r.fish_key);
      if (!meta) continue;
      const unit = fishValue(meta, (meta.minW + meta.maxW) / 2 || 1, r.fish_key.endsWith(SHINY_SUFFIX));
      await db.execute('UPDATE fishing_inventory SET value_total = ? WHERE user_id = ? AND fish_key = ? AND value_total = 0',
        [unit * Number(r.quantity), r.user_id, r.fish_key]);
    }
  }
  if (await tableExists(db, 'fishing_tournaments')) {
    await addCol(db, 'fishing_tournaments', 'entry_fee', 'entry_fee BIGINT NOT NULL DEFAULT 0');
    await addCol(db, 'fishing_tournaments', 'pot', 'pot BIGINT NOT NULL DEFAULT 0');
  }
  if (await tableExists(db, 'fishing_tournament_entries')) {
    await addCol(db, 'fishing_tournament_entries', 'paid_fee', 'paid_fee BIGINT NOT NULL DEFAULT 0');
  }
}

// down() drops the new columns. The balance conversion cannot be undone (dividing threw the remainder away).
export async function down(db) {
  const drops = [
    ['fishing_players', ['prestige', 'owned_titles', 'current_title', 'aquarium_level', 'economy_version']],
    ['fishing_inventory', ['value_total']],
    ['fishing_tournaments', ['entry_fee', 'pot']],
    ['fishing_tournament_entries', ['paid_fee']],
  ];
  for (const [table, cols] of drops) {
    if (!(await tableExists(db, table))) continue;
    for (const c of cols) if (await columnExists(db, table, c)) await db.execute(`ALTER TABLE ${table} DROP COLUMN ${c}`);
  }
}

export default { up, down };
