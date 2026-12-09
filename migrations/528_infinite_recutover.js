/**
 * 528 — Fortnite Infinite re-cutover (2026-12-08).
 * The 2026-12-07 cutover (migration 526) pointed the tracker at module 828c9446,
 * but that is the S4 Override module — NOT the live in-game "Fortnite Infinite
 * Season 1" collection (launched ~Dec 5). A fresh mitmproxy capture proved the
 * live book is module 9cdd0076 (the 10 new families, v18) plus a curated unvaulted
 * subset (Water/Ghost/Peely) from the legacy Garden module 70329e8f. SPRITE_MODULE
 * now = 9cdd0076; UNVAULTED_MODULE merges the Garden subset (see core/epic-sprites.js).
 *
 * This migration:
 *   1) ensures override_json exists (archive column for the Override collection);
 *   2) snapshots each account current state_json (= S4 Override) into override_json
 *      BEFORE the sweep re-bakes state_json from the Infinite modules — guarded on the
 *      persisted catalog_version still being the Override value (21), so a re-run (or a
 *      run after the sweep) cannot overwrite the Override archive with Infinite data;
 *   3) resets the persisted catalog version 21 -> 18 (9cdd0076 live version; the
 *      fetcher probe is forward-only, so a stale 21 would HTTP-500 forever).
 * Re-runnable.
 */
export async function up(pool) {
  const [cols] = await pool.execute(
    "SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name=?",
    ["epic_sprite_accounts", "override_json"],
  );
  if (!cols.length) {
    await pool.execute("ALTER TABLE epic_sprite_accounts ADD COLUMN override_json LONGTEXT NULL");
  }
  const [metaRows] = await pool.execute("SELECT v FROM epic_sprite_meta WHERE k=?", ["catalog_version"]);
  if (metaRows.length && String(metaRows[0].v) === "21") {
    await pool.execute("UPDATE epic_sprite_accounts SET override_json = state_json WHERE state_json IS NOT NULL");
  }
  await pool.execute("INSERT INTO epic_sprite_meta (k,v) VALUES (?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)", ["catalog_version", "18"]);
}
