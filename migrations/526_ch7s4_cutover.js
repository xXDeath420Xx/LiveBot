/**
 * 526 — CH7S4 "Fortnite Infinite" cutover (2026-12-07).
 * The Override module (828c9446) was reactivated & expanded by Epic (v21 = 162
 * variants / 27 families) and is now the in-game collection, replacing Treasure
 * Hunters (05b7e211). Mirror the 2026-11-01 cutover in reverse:
 *   1) add treasure_json (longtext) if missing
 *   2) snapshot each accounts current state_json (Treasure Hunters) into
 *      treasure_json BEFORE re-sync rebuilds state_json from the new active module
 *   3) point the persisted catalog version at the live Override version (21);
 *      the fetcher probe is forward-only and never walks back.
 * Re-runnable.
 */
export async function up(pool) {
  const [cols] = await pool.execute(
    "SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name=?",
    ["epic_sprite_accounts", "treasure_json"],
  );
  if (!cols.length) {
    await pool.execute("ALTER TABLE epic_sprite_accounts ADD COLUMN treasure_json LONGTEXT NULL");
  }
  await pool.execute("UPDATE epic_sprite_accounts SET treasure_json = state_json WHERE treasure_json IS NULL AND state_json IS NOT NULL");
  await pool.execute("INSERT INTO epic_sprite_meta (k,v) VALUES (?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)", ["catalog_version", "21"]);
}
