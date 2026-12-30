// Fishing minigame engine (VirtualFisher-style). GLOBAL per-user economy:
// coins/fish/gear/records follow a player across every server. Persists to
// fishing_players, fishing_inventory (sellable bucket), fishing_records (permanent
// bestiary), fishing_guild_stats and fishing_tournament* (migrations 139 + 140).
// Pure content lives in core/fishing-data.js.
import pool from '../utils/db.js';
import {
  RARITIES, RODS_BY_ID, BAITS_BY_ID, LOCATIONS_BY_ID, FISH_INDEX, JUNK,
  RODS, BAITS, LOCATIONS, DAILY_QUESTS, COOLDOWN_MS, STARTER_COINS,
  DAILY_REWARD_BASE, fishKey,
  PETS, PETS_BY_ID, AUTOFISHER, WEATHER, SEASONAL,
  SHINY_CHANCE, SHINY_VALUE_MULT, SHINY_SUFFIX,
  XP_PER_RARITY, levelFromXp, xpForLevel, LEVEL_LUCK_PER, LEVEL_LUCK_CAP,
  RARE_PLUS, fishValue, rarityWeights,
  PRESTIGE_REQUIRES, PRESTIGE_COIN_BONUS, PRESTIGE_LUCK_BONUS,
  AQUARIUM, aquariumBonus, TITLES, TITLES_BY_ID,
  TOURNAMENT_FEE_MAX, TOURNAMENT_HOUSE_CUT, TOURNAMENT_SPLIT,
} from './fishing-data.js';
import { getConfig as getFeatureConfig } from './feature-config.js';

/**
 * Milliseconds between casts: the Fishing page's "Seconds between casts" (0-600; COOLDOWN_MS when the
 * server has no value), less the equipped pet's cut, never under 0.8 s. Pure.
 */
export function castCooldownMs(seconds, pet = null) {
  const s = seconds === null || seconds === undefined || seconds === '' ? NaN : Number(seconds);
  const base = Number.isFinite(s) && s >= 0 ? Math.min(s, 600) * 1000 : COOLDOWN_MS;
  return Math.max(800, base - (pet?.cdReduce || 0));
}

function todayStr() { return new Date().toISOString().slice(0, 10); }
function rand(min, max) { return Math.random() * (max - min) + min; }
function randInt(min, max) { return Math.floor(rand(min, max + 1)); }
function jparse(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
}
const dateOnly = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

// ── Shiny-aware key helpers ─────────────────────────────────────────────────
function isShinyKey(k) { return k.endsWith(SHINY_SUFFIX); }
function baseKey(k) { return isShinyKey(k) ? k.slice(0, -SHINY_SUFFIX.length) : k; }
function metaFor(key) {
  return FISH_INDEX[baseKey(key)] || { name: baseKey(key), emoji: '🐟', rarity: 'common', base: 1, minW: 0, maxW: 1 };
}

// ── Weather (rotates hourly, shared, deterministic — no storage) ─────────────
export function getWeather() {
  const hour = Math.floor(Date.now() / 3600000);
  // simple deterministic shuffle so it doesn't march in a fixed order
  const idx = (hour * 2654435761 >>> 0) % WEATHER.length;
  return WEATHER[idx];
}

// ── Player load / create ────────────────────────────────────────────────────
export async function getPlayer(userId) {
  const [rows] = await pool.execute('SELECT * FROM fishing_players WHERE user_id = ?', [userId]);
  if (rows.length) return normalize(rows[0]);
  await pool.execute(
    `INSERT IGNORE INTO fishing_players (user_id, coins, owned_rods, owned_locations, owned_pets)
     VALUES (?, ?, ?, ?, ?)`,
    [userId, STARTER_COINS, JSON.stringify(['wooden']), JSON.stringify(['pond']), JSON.stringify([])]
  );
  const [again] = await pool.execute('SELECT * FROM fishing_players WHERE user_id = ?', [userId]);
  return normalize(again[0]);
}

/**
 * Change a player under the lock of their row: `work(p, db)` gets the player as they are now and the connection to write with.
 * A player is the same person in every server, so two presses can also arrive in two processes; here they are handled one after the
 * other, and nothing is sold, claimed or given away twice. What `work` answers with ok: false is taken back.
 * @param {string[]} also  other players it changes (a gift). All rows are locked in one order, so two people who give each other
 *   something in the same moment do not wait for each other.
 */
async function changePlayer(userId, work, also = []) {
  const ids = [userId, ...also].map(String);
  for (const id of ids) await getPlayer(id);   // the rows have to be there to be locked
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const players = {};
    for (const id of [...ids].sort()) {
      const [[row]] = await conn.execute('SELECT * FROM fishing_players WHERE user_id = ? FOR UPDATE', [id]);
      players[id] = normalize(row);
    }
    const result = await work(players[ids[0]], conn);
    if (result?.ok === false) await conn.rollback(); else await conn.commit();
    return result;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

function normalize(row) {
  return {
    userId: row.user_id,
    coins: Number(row.coins),
    lifetimeEarned: Number(row.lifetime_earned),
    totalCatches: Number(row.total_catches),
    rod: row.current_rod || 'wooden',
    ownedRods: jparse(row.owned_rods, ['wooden']),
    bait: row.current_bait || null,
    baitUses: Number(row.bait_uses) || 0,
    location: row.current_location || 'pond',
    ownedLocations: jparse(row.owned_locations, ['pond']),
    biggestKey: row.biggest_key,
    biggestWeight: Number(row.biggest_weight) || 0,
    dailyStreak: Number(row.daily_streak) || 0,
    lastDaily: row.last_daily,
    quest: jparse(row.quest_json, null),
    questDate: row.quest_date,
    lastCastAt: Number(row.last_cast_at) || 0,
    xp: Number(row.xp) || 0,
    level: Number(row.level) || 1,
    lockedKeys: jparse(row.locked_keys, []),
    pet: row.current_pet || null,
    ownedPets: jparse(row.owned_pets, []),
    autofisherLevel: Number(row.autofisher_level) || 0,
    autofisherClaimedAt: Number(row.autofisher_claimed_at) || 0,
    shinyCaught: Number(row.shiny_caught) || 0,
    prestige: Number(row.prestige) || 0,
    ownedTitles: jparse(row.owned_titles, []),
    title: row.current_title || null,
    aquariumLevel: Number(row.aquarium_level) || 0,
  };
}

/** Multiplier on everything sold and collected from prestige rank alone (+15% per rank). Pure. */
export function prestigeCoinMult(rank) { return 1 + Math.max(0, rank || 0) * PRESTIGE_COIN_BONUS; }
/** Multiplier on catch luck from prestige rank (+5% per rank). Pure. */
export function prestigeLuckMult(rank) { return 1 + Math.max(0, rank || 0) * PRESTIGE_LUCK_BONUS; }
/**
 * Multiplier applied when selling fish: 1 + pet coin bonus + aquarium bonus +
 * prestige bonus (added together, not compounded). Pure.
 */
export function sellMultiplier(p) {
  const pet = p.pet ? PETS_BY_ID[p.pet] : null;
  return 1 + (pet ? pet.coinBonus : 0) + aquariumBonus(p.aquariumLevel) + Math.max(0, p.prestige || 0) * PRESTIGE_COIN_BONUS;
}

// ── Rarity rolling ──────────────────────────────────────────────────────────
function rollRarity(luck, locationShift, pool_) {
  const weights = rarityWeights(luck, locationShift, new Set(pool_.map(f => f.rarity)));
  const total = weights.reduce((s, [, w]) => s + w, 0);
  let r = Math.random() * total;
  for (const [key, w] of weights) { r -= w; if (r <= 0) return key; }
  return 'common';
}

function pickFishOfRarity(locationPool, locationId, rarity) {
  if (rarity === 'junk') {
    const j = JUNK[randInt(0, JUNK.length - 1)];
    return { ...FISH_INDEX[fishKey('junk', j.id)], baseId: fishKey('junk', j.id) };
  }
  const pool_ = locationPool.filter(f => f.rarity === rarity);
  const list = pool_.length ? pool_ : locationPool.filter(f => f.rarity === 'common');
  const f = list[randInt(0, list.length - 1)];
  return { ...f, baseId: fishKey(locationId, f.id) };
}

const valueFor = fishValue;

// Build the active fish pool for a location, injecting the current month's
// seasonal fish (if any) so events vary play through the year.
function locationPool(location) {
  const month = new Date().getUTCMonth() + 1;
  const seasonal = SEASONAL[month];
  if (!seasonal) return location.fish;
  // register the seasonal fish in the global index so storage/lookups resolve it
  const key = fishKey(location.id, seasonal.id);
  if (!FISH_INDEX[key]) FISH_INDEX[key] = { ...seasonal, location: location.id };
  return [...location.fish, { ...seasonal }];
}

// ── Casting ─────────────────────────────────────────────────────────────────
export async function cast(userId, guildId = null) {
  const fcfg = guildId ? await getFeatureConfig('fishing', guildId).catch(() => null) : null;
  const result = await changePlayer(userId, (p, db) => castLine(p, db, fcfg));
  if (guildId && !result.cooldown) {
    const fish = result.caught.filter(c => c.rarity !== 'junk');
    await bumpGuildStats(guildId, userId, fish.length, 0);
    await updateTournamentEntry(guildId, userId, fish);
  }
  return result;
}

async function castLine(p, db, fcfg) {
  const now = Date.now();
  const pet = p.pet ? PETS_BY_ID[p.pet] : null;
  const cooldown = castCooldownMs(fcfg ? fcfg.cooldown_seconds : null, pet);
  const remaining = p.lastCastAt + cooldown - now;
  if (remaining > 0) return { cooldown: true, remainingMs: remaining };

  const location = LOCATIONS_BY_ID[p.location] || LOCATIONS_BY_ID.pond;
  const rod = RODS_BY_ID[p.rod] || RODS_BY_ID.wooden;
  const weather = getWeather();
  let luck = rod.luck * weather.luck;
  luck *= 1 + Math.min(p.level * LEVEL_LUCK_PER, LEVEL_LUCK_CAP);
  if (pet) luck *= pet.luck;
  luck *= prestigeLuckMult(p.prestige);
  let baitConsumed = false;
  if (p.bait && p.baitUses > 0) {
    const bait = BAITS_BY_ID[p.bait];
    if (bait) { luck *= bait.luck; baitConsumed = true; }
  }

  const fishPool = locationPool(location);
  const count = randInt(1, rod.maxCatch);
  const caught = [];
  for (let i = 0; i < count; i++) {
    const rarity = rollRarity(luck, location.rarityShift || 1, fishPool);
    const fish = pickFishOfRarity(fishPool, location.id, rarity);
    const shiny = rarity !== 'junk' && Math.random() < SHINY_CHANCE;
    const weight = rarity === 'junk' ? 0 : Number(rand(fish.minW, fish.maxW).toFixed(3));
    const key = rarity === 'junk' ? fish.baseId : (shiny ? fish.baseId + SHINY_SUFFIX : fish.baseId);
    const value = valueFor(fish, weight, shiny);
    caught.push({ key, baseKey: fish.baseId, name: fish.name, emoji: fish.emoji, rarity, weight, value, shiny });
  }

  const xpGain = caught.reduce((s, c) => s + (XP_PER_RARITY[c.rarity] || 1), 0);
  await persistCatch(p, db, caught, baitConsumed, xpGain);

  const newXp = p.xp + xpGain;
  const newLevel = levelFromXp(newXp);
  const leveledUp = newLevel > p.level ? newLevel : null;

  // Quests (catch / rare); the server's tally and its contest follow in cast().
  const quest = await applyQuest(p, {
    catch: caught.filter(c => c.rarity !== 'junk').length,
    rare: caught.filter(c => RARE_PLUS.includes(c.rarity)).length,
  }, db);

  return {
    cooldown: false, caught, location, rod, weather,
    bait: baitConsumed ? BAITS_BY_ID[p.bait] : null,
    baitLeft: baitConsumed ? Math.max(0, p.baitUses - 1) : p.baitUses,
    quest, xpGain, level: newLevel, leveledUp,
    shinyHit: caught.some(c => c.shiny),
    player: { ...p, coins: p.coins, xp: newXp, level: newLevel },
  };
}

async function persistCatch(p, db, caught, baitConsumed, xpGain) {
  let biggestKey = p.biggestKey, biggestWeight = p.biggestWeight, newCatches = 0, shinyCount = 0;
  for (const c of caught) {
    if (c.rarity === 'junk') continue;
    newCatches++;
    if (c.shiny) shinyCount++;
    // sellable bucket — value_total adds up each fish's own value, so a sale pays
    // what was caught (it used to price every fish at the species' biggest one, H-857)
    await db.execute(
      `INSERT INTO fishing_inventory (user_id, fish_key, quantity, biggest_weight, value_total)
       VALUES (?, ?, 1, ?, ?)
       ON DUPLICATE KEY UPDATE quantity = quantity + 1,
         biggest_weight = GREATEST(biggest_weight, VALUES(biggest_weight)),
         value_total = value_total + VALUES(value_total)`,
      [p.userId, c.key, c.weight, c.value]
    );
    // permanent bestiary record (survives selling)
    await db.execute(
      `INSERT INTO fishing_records (user_id, fish_key, times_caught, best_weight, last_caught)
       VALUES (?, ?, 1, ?, NOW())
       ON DUPLICATE KEY UPDATE times_caught = times_caught + 1,
         best_weight = GREATEST(best_weight, VALUES(best_weight)), last_caught = NOW()`,
      [p.userId, c.key, c.weight]
    );
    if (c.weight > biggestWeight) { biggestWeight = c.weight; biggestKey = c.key; }
  }
  // The bait goes with its last use. (One statement used to take the use off first and then ask what was left, so the bait went one
  // cast early.)
  const usesLeft = Math.max(0, p.baitUses - (baitConsumed ? 1 : 0));
  await db.execute(
    `UPDATE fishing_players
       SET total_catches = total_catches + ?, bait_uses = ?, current_bait = ?,
           biggest_key = ?, biggest_weight = ?, last_cast_at = ?,
           xp = xp + ?, level = ?, shiny_caught = shiny_caught + ?
     WHERE user_id = ?`,
    [newCatches, usesLeft, usesLeft > 0 ? p.bait : null, biggestKey, biggestWeight, Date.now(),
     xpGain, levelFromXp(p.xp + xpGain), shinyCount, p.userId]
  );
}

// ── Inventory + selling ─────────────────────────────────────────────────────
export async function getInventory(userId, db = pool) {
  const [rows] = await db.execute(
    'SELECT fish_key, quantity, biggest_weight, value_total FROM fishing_inventory WHERE user_id = ? AND quantity > 0',
    [userId]
  );
  return rows.map(r => {
    const shiny = isShinyKey(r.fish_key);
    const meta = metaFor(r.fish_key);
    const qty = Number(r.quantity);
    let total = Number(r.value_total) || 0;
    // Rows from before value_total existed: price each fish at the species' middle weight.
    if (total <= 0) total = valueFor(meta, (meta.minW + meta.maxW) / 2 || 1, shiny) * qty;
    return {
      key: r.fish_key, baseKey: baseKey(r.fish_key), name: meta.name, emoji: meta.emoji,
      rarity: meta.rarity, shiny, quantity: qty, biggestWeight: Number(r.biggest_weight),
      unitValue: Math.round(total / Math.max(1, qty)), totalValue: total,
    };
  }).sort((a, b) => b.totalValue - a.totalValue);
}

// Sell everything (or one species). Locked species are skipped on a bulk sell.
// Pet coin bonus is applied here. Returns { sold, coins, balance, quest }.
export async function sell(userId, fishKeyOrAll = 'all', guildId = null) {
  const result = await changePlayer(userId, async (p, db) => {
    const inv = await getInventory(userId, db);
    const locked = new Set(p.lockedKeys || []);
    let targets;
    if (fishKeyOrAll === 'all') targets = inv.filter(i => !locked.has(i.key) && !locked.has(i.baseKey));
    else targets = inv.filter(i => i.key === fishKeyOrAll || i.baseKey === fishKeyOrAll);
    if (!targets.length) return { sold: 0, coins: 0, balance: p.coins, skippedLocked: fishKeyOrAll === 'all' && inv.length > 0 };

    const bonus = sellMultiplier(p);
    let coins = 0, sold = 0;
    for (const t of targets) {
      coins += Math.round(t.totalValue * bonus);
      sold += t.quantity;
      await db.execute('DELETE FROM fishing_inventory WHERE user_id = ? AND fish_key = ?', [userId, t.key]);
    }
    await db.execute(
      'UPDATE fishing_players SET coins = coins + ?, lifetime_earned = lifetime_earned + ? WHERE user_id = ?',
      [coins, coins, userId]
    );
    const quest = await applyQuest(p, { sell: sold, earn: coins }, db);
    return { sold, coins, balance: p.coins + coins, quest };
  });
  if (guildId && result.sold) await bumpGuildStats(guildId, userId, 0, result.coins);
  return result;
}

// ── Trophy lock / unlock ─────────────────────────────────────────────────────
export async function toggleLock(userId, query, lock) {
  const match = await resolveFishKey(userId, query);
  if (!match) return { ok: false, reason: 'No fish matching that name in your collection.' };
  return changePlayer(userId, async (p, db) => {
    const set = new Set(p.lockedKeys || []);
    if (lock) set.add(match.key); else set.delete(match.key);
    await db.execute('UPDATE fishing_players SET locked_keys = ? WHERE user_id = ?', [JSON.stringify([...set]), userId]);
    return { ok: true, fish: match, locked: lock };
  });
}

// Resolve a free-text fish name to a stored key (prefers the player's records).
async function resolveFishKey(userId, query) {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return null;
  const [rows] = await pool.execute('SELECT fish_key FROM fishing_records WHERE user_id = ?', [userId]);
  const cands = rows.map(r => ({ key: r.fish_key, meta: metaFor(r.fish_key), shiny: isShinyKey(r.fish_key) }));
  // exact, then startsWith, then includes
  return cands.find(c => c.meta.name.toLowerCase() === q)
    || cands.find(c => c.meta.name.toLowerCase().startsWith(q))
    || cands.find(c => c.meta.name.toLowerCase().includes(q))
    || null;
}

// ── Bestiary (permanent records) ─────────────────────────────────────────────
export async function getRecords(userId) {
  const [rows] = await pool.execute(
    'SELECT fish_key, times_caught, best_weight FROM fishing_records WHERE user_id = ?',
    [userId]
  );
  const list = rows.map(r => ({
    key: r.fish_key, baseKey: baseKey(r.fish_key), shiny: isShinyKey(r.fish_key),
    meta: metaFor(r.fish_key), timesCaught: Number(r.times_caught), bestWeight: Number(r.best_weight),
  }));
  // total catchable species = all non-junk fish across locations (shiny not counted toward base completion)
  const totalSpecies = Object.values(FISH_INDEX).filter(f => f.rarity !== 'junk' && f.location !== 'junk').length;
  const caughtSpecies = new Set(list.filter(l => l.meta.rarity !== 'junk').map(l => l.baseKey)).size;
  return { list, totalSpecies, caughtSpecies };
}

// ── Shop: rods / baits / locations / pets ────────────────────────────────────
export async function buyRod(userId, rodId) {
  return changePlayer(userId, async (p, db) => {
    const rod = RODS_BY_ID[rodId];
    if (!rod) return { ok: false, reason: 'No such rod.' };
    if (p.ownedRods.includes(rodId)) return { ok: false, reason: 'You already own that rod.' };
    if (p.coins < rod.price) return { ok: false, reason: `Not enough fishcoins (need ${rod.price.toLocaleString()}).` };
    const owned = [...p.ownedRods, rodId];
    // The balance is checked again in the write: two purchases at once can never take it below zero.
    const [res] = await db.execute('UPDATE fishing_players SET coins = coins - ?, owned_rods = ?, current_rod = ? WHERE user_id = ? AND coins >= ?',
      [rod.price, JSON.stringify(owned), rodId, userId, rod.price]);
    if (!res.affectedRows) return { ok: false, reason: `Not enough fishcoins (need ${rod.price.toLocaleString()}).` };
    return { ok: true, rod, balance: p.coins - rod.price };
  });
}
export async function equipRod(userId, rodId) {
  const p = await getPlayer(userId);
  if (!p.ownedRods.includes(rodId)) return { ok: false, reason: "You don't own that rod." };
  await pool.execute('UPDATE fishing_players SET current_rod = ? WHERE user_id = ?', [rodId, userId]);
  return { ok: true, rod: RODS_BY_ID[rodId] };
}
export async function buyBait(userId, baitId) {
  return changePlayer(userId, async (p, db) => {
    const bait = BAITS_BY_ID[baitId];
    if (!bait) return { ok: false, reason: 'No such bait.' };
    if (p.coins < bait.price) return { ok: false, reason: `Not enough fishcoins (need ${bait.price.toLocaleString()}).` };
    const newUses = (p.bait === baitId ? p.baitUses : 0) + bait.uses;
    // The balance is checked again in the write: two purchases at once can never take it below zero.
    const [res] = await db.execute('UPDATE fishing_players SET coins = coins - ?, current_bait = ?, bait_uses = ? WHERE user_id = ? AND coins >= ?',
      [bait.price, baitId, newUses, userId, bait.price]);
    if (!res.affectedRows) return { ok: false, reason: `Not enough fishcoins (need ${bait.price.toLocaleString()}).` };
    return { ok: true, bait, uses: newUses, balance: p.coins - bait.price };
  });
}
export async function buyLocation(userId, locationId) {
  return changePlayer(userId, async (p, db) => {
    const loc = LOCATIONS_BY_ID[locationId];
    if (!loc) return { ok: false, reason: 'No such location.' };
    if (p.ownedLocations.includes(locationId)) return { ok: false, reason: 'You already unlocked that spot.' };
    if (p.coins < loc.price) return { ok: false, reason: `Not enough fishcoins (need ${loc.price.toLocaleString()}).` };
    const owned = [...p.ownedLocations, locationId];
    // The balance is checked again in the write: two purchases at once can never take it below zero.
    const [res] = await db.execute('UPDATE fishing_players SET coins = coins - ?, owned_locations = ?, current_location = ? WHERE user_id = ? AND coins >= ?',
      [loc.price, JSON.stringify(owned), locationId, userId, loc.price]);
    if (!res.affectedRows) return { ok: false, reason: `Not enough fishcoins (need ${loc.price.toLocaleString()}).` };
    return { ok: true, location: loc, balance: p.coins - loc.price };
  });
}
export async function travel(userId, locationId) {
  const p = await getPlayer(userId);
  if (!p.ownedLocations.includes(locationId)) return { ok: false, reason: "You haven't unlocked that spot — buy it in `/fish shop`." };
  await pool.execute('UPDATE fishing_players SET current_location = ? WHERE user_id = ?', [locationId, userId]);
  return { ok: true, location: LOCATIONS_BY_ID[locationId] };
}
export async function buyPet(userId, petId) {
  return changePlayer(userId, async (p, db) => {
    const pet = PETS_BY_ID[petId];
    if (!pet) return { ok: false, reason: 'No such pet.' };
    if (p.ownedPets.includes(petId)) return { ok: false, reason: 'You already own that pet.' };
    if (p.coins < pet.price) return { ok: false, reason: `Not enough fishcoins (need ${pet.price.toLocaleString()}).` };
    const owned = [...p.ownedPets, petId];
    // The balance is checked again in the write: two purchases at once can never take it below zero.
    const [res] = await db.execute('UPDATE fishing_players SET coins = coins - ?, owned_pets = ?, current_pet = ? WHERE user_id = ? AND coins >= ?',
      [pet.price, JSON.stringify(owned), petId, userId, pet.price]);
    if (!res.affectedRows) return { ok: false, reason: `Not enough fishcoins (need ${pet.price.toLocaleString()}).` };
    return { ok: true, pet, balance: p.coins - pet.price };
  });
}
export async function equipPet(userId, petId) {
  const p = await getPlayer(userId);
  if (petId && !p.ownedPets.includes(petId)) return { ok: false, reason: "You don't own that pet." };
  await pool.execute('UPDATE fishing_players SET current_pet = ? WHERE user_id = ?', [petId || null, userId]);
  return { ok: true, pet: petId ? PETS_BY_ID[petId] : null };
}

// ── Auto-fisher (idle income) ────────────────────────────────────────────────
function autofisherPending(p) {
  if (!p.autofisherLevel) return { coins: 0, hours: 0, capped: false };
  const tier = AUTOFISHER[p.autofisherLevel - 1];
  if (!tier) return { coins: 0, hours: 0, capped: false };
  const start = p.autofisherClaimedAt || Date.now();
  const elapsedH = Math.max(0, (Date.now() - start) / 3600000);
  const hours = Math.min(elapsedH, tier.capHours);
  return { coins: Math.floor(hours * tier.perHour * prestigeCoinMult(p.prestige)), hours, capped: elapsedH >= tier.capHours, tier };
}
export function getAutofisher(p) { return { level: p.autofisherLevel, pending: autofisherPending(p) }; }
export async function buyAutofisher(userId) {
  return changePlayer(userId, async (p, db) => {
    const next = AUTOFISHER[p.autofisherLevel]; // level N → index N is the (N+1)th tier
    if (!next) return { ok: false, reason: 'Your auto-fisher is already max level.' };
    if (p.coins < next.price) return { ok: false, reason: `Not enough fishcoins (need ${next.price.toLocaleString()}).` };
    // collect any pending before upgrading so the timer resets cleanly
    const pend = autofisherPending(p);
    // Guarded like the other purchases: the balance (with what it collects) must still cover it, and only one
    // upgrade from this level can land.
    const [res] = await db.execute(
      'UPDATE fishing_players SET coins = coins - ? + ?, lifetime_earned = lifetime_earned + ?, autofisher_level = ?, autofisher_claimed_at = ? WHERE user_id = ? AND autofisher_level = ? AND coins + ? >= ?',
      [next.price, pend.coins, pend.coins, next.level, Date.now(), userId, p.autofisherLevel, pend.coins, next.price]
    );
    if (!res.affectedRows) return { ok: false, reason: `Not enough fishcoins (need ${next.price.toLocaleString()}).` };
    return { ok: true, tier: next, collected: pend.coins, balance: p.coins - next.price + pend.coins };
  });
}
export async function collectAutofisher(userId) {
  return changePlayer(userId, async (p, db) => {
    if (!p.autofisherLevel) return { ok: false, reason: 'You don\'t own an auto-fisher yet. Buy one in `/fish shop`.' };
    const pend = autofisherPending(p);
    if (pend.coins <= 0) return { ok: false, reason: 'Nothing banked yet — check back later.' };
    await db.execute(
      'UPDATE fishing_players SET coins = coins + ?, lifetime_earned = lifetime_earned + ?, autofisher_claimed_at = ? WHERE user_id = ?',
      [pend.coins, pend.coins, Date.now(), userId]
    );
    return { ok: true, coins: pend.coins, capped: pend.capped, balance: p.coins + pend.coins };
  });
}

// ── Gifting / trading ────────────────────────────────────────────────────────
export async function giftCoins(fromId, toId, amount) {
  if (fromId === toId) return { ok: false, reason: "You can't gift yourself." };
  amount = Math.floor(Number(amount));
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: 'Enter a positive amount.' };
  return changePlayer(fromId, async (from, db) => {
    if (from.coins < amount) return { ok: false, reason: `You only have ${from.coins.toLocaleString()} fishcoins.` };
    await db.execute('UPDATE fishing_players SET coins = coins - ? WHERE user_id = ?', [amount, fromId]);
    await db.execute('UPDATE fishing_players SET coins = coins + ? WHERE user_id = ?', [amount, toId]);
    return { ok: true, amount, balance: from.coins - amount };
  }, [toId]);
}
export async function giftFish(fromId, toId, query, qty = 1) {
  if (fromId === toId) return { ok: false, reason: "You can't gift yourself." };
  qty = Math.max(1, Math.floor(Number(qty) || 1));
  return changePlayer(fromId, async (_from, db) => {
    const match = await resolveInventoryFish(fromId, query, db);
    if (!match) return { ok: false, reason: 'You don\'t have that fish in your bucket.' };
    if (match.quantity < qty) return { ok: false, reason: `You only have ${match.quantity} of those.` };
    const meta = metaFor(match.key);
    // the gifted fish take their share of the bucket's value with them
    const moved = qty >= match.quantity ? match.totalValue : Math.round(match.totalValue * qty / match.quantity);
    await db.execute('UPDATE fishing_inventory SET quantity = quantity - ?, value_total = ? WHERE user_id = ? AND fish_key = ?',
      [qty, Math.max(0, match.totalValue - moved), fromId, match.key]);
    await db.execute('DELETE FROM fishing_inventory WHERE user_id = ? AND fish_key = ? AND quantity <= 0', [fromId, match.key]);
    await db.execute(
      `INSERT INTO fishing_inventory (user_id, fish_key, quantity, biggest_weight, value_total) VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity), biggest_weight = GREATEST(biggest_weight, VALUES(biggest_weight)),
         value_total = value_total + VALUES(value_total)`,
      [toId, match.key, qty, match.biggestWeight, moved]
    );
    // recipient also earns the bestiary record
    await db.execute(
      `INSERT INTO fishing_records (user_id, fish_key, times_caught, best_weight, last_caught) VALUES (?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE times_caught = times_caught + VALUES(times_caught), best_weight = GREATEST(best_weight, VALUES(best_weight)), last_caught = NOW()`,
      [toId, match.key, qty, match.biggestWeight]
    );
    return { ok: true, qty, name: (match.shiny ? '✨ ' : '') + meta.name, emoji: meta.emoji };
  }, [toId]);
}
async function resolveInventoryFish(userId, query, db) {
  const inv = await getInventory(userId, db);
  const q = String(query || '').toLowerCase().trim();
  return inv.find(i => i.name.toLowerCase() === q)
    || inv.find(i => i.name.toLowerCase().startsWith(q))
    || inv.find(i => i.name.toLowerCase().includes(q)) || null;
}

// ── Daily reward (streak) ────────────────────────────────────────────────────
export async function claimDaily(userId) {
  return changePlayer(userId, async (p, db) => {
    const today = todayStr();
    const last = dateOnly(p.lastDaily);
    if (last === today) return { ok: false, reason: 'You already claimed your daily today.' };
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const streak = last === yesterday ? p.dailyStreak + 1 : 1;
    const reward = DAILY_REWARD_BASE + Math.min(streak - 1, 30) * 100;
    await db.execute(
      'UPDATE fishing_players SET coins = coins + ?, lifetime_earned = lifetime_earned + ?, daily_streak = ?, last_daily = ? WHERE user_id = ?',
      [reward, reward, streak, today, userId]
    );
    return { ok: true, reward, streak, balance: p.coins + reward };
  });
}

// ── Daily quest ──────────────────────────────────────────────────────────────
function rollQuest() {
  const t = DAILY_QUESTS[randInt(0, DAILY_QUESTS.length - 1)];
  const target = randInt(t.targetMin, t.targetMax);
  return { id: t.id, type: t.type, desc: t.desc.replace('{n}', target.toLocaleString()), target, progress: 0, reward: t.reward, claimed: false };
}
export async function getQuest(userId) {
  return changePlayer(userId, async (p, db) => {
    const today = todayStr();
    if (!p.quest || dateOnly(p.questDate) !== today) {
      const q = rollQuest();
      await db.execute('UPDATE fishing_players SET quest_json = ?, quest_date = ? WHERE user_id = ?', [JSON.stringify(q), today, userId]);
      return q;
    }
    return p.quest;
  });
}
async function applyQuest(p, deltas, db) {
  const today = todayStr();
  let q = (p.quest && dateOnly(p.questDate) === today) ? p.quest : rollQuest();
  if (q.claimed) return q;
  const d = deltas[q.type] || 0;
  if (d <= 0) {
    if (!p.quest || dateOnly(p.questDate) !== today) {
      await db.execute('UPDATE fishing_players SET quest_json = ?, quest_date = ? WHERE user_id = ?', [JSON.stringify(q), today, p.userId]);
    }
    return q;
  }
  q.progress = Math.min(q.target, q.progress + d);
  let paid = 0;
  if (q.progress >= q.target && !q.claimed) { q.claimed = true; paid = q.reward; }
  await db.execute(
    'UPDATE fishing_players SET quest_json = ?, quest_date = ?, coins = coins + ?, lifetime_earned = lifetime_earned + ? WHERE user_id = ?',
    [JSON.stringify(q), today, paid, paid, p.userId]
  );
  if (paid) q.justRewarded = paid;
  return q;
}

// ── Leaderboards ─────────────────────────────────────────────────────────────
export async function getLeaderboard(by = 'coins', limit = 10) {
  const order = by === 'catches' ? 'total_catches DESC'
    : by === 'prestige' ? 'prestige DESC, lifetime_earned DESC'
    : 'coins DESC';
  const [rows] = await pool.execute(
    `SELECT user_id, coins, total_catches, lifetime_earned, prestige, current_title FROM fishing_players ORDER BY ${order} LIMIT ?`, [limit]);
  return rows.map(r => ({
    userId: r.user_id, coins: Number(r.coins), catches: Number(r.total_catches), lifetimeEarned: Number(r.lifetime_earned),
    prestige: Number(r.prestige) || 0, title: r.current_title && TITLES_BY_ID[r.current_title] ? TITLES_BY_ID[r.current_title].name : null,
  }));
}
export async function getGuildLeaderboard(guildId, by = 'earned', limit = 10) {
  const col = by === 'catches' ? 'catches' : 'earned';
  const [rows] = await pool.execute(
    `SELECT user_id, catches, earned FROM fishing_guild_stats WHERE guild_id = ? ORDER BY ${col} DESC LIMIT ?`, [guildId, limit]);
  return rows.map(r => ({ userId: r.user_id, catches: Number(r.catches), earned: Number(r.earned) }));
}
async function bumpGuildStats(guildId, userId, catches, earned) {
  await pool.execute(
    `INSERT INTO fishing_guild_stats (guild_id, user_id, catches, earned) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE catches = catches + VALUES(catches), earned = earned + VALUES(earned)`,
    [guildId, userId, catches, earned]
  );
}

// ── Tournaments ──────────────────────────────────────────────────────────────
export async function getActiveTournament(guildId) {
  const [rows] = await pool.execute(
    "SELECT * FROM fishing_tournaments WHERE guild_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1", [guildId]);
  return rows[0] || null;
}
export async function startTournament(guildId, channelId, startedBy, { type = 'biggest', minutes = 60, prize = 10000, entryFee = 0 } = {}) {
  const existing = await getActiveTournament(guildId);
  if (existing) return { ok: false, reason: 'A tournament is already running in this server.' };
  minutes = Math.min(1440, Math.max(5, Math.floor(minutes)));
  prize = Math.min(5000000, Math.max(0, Math.floor(prize)));
  entryFee = Math.min(TOURNAMENT_FEE_MAX, Math.max(0, Math.floor(Number(entryFee) || 0)));
  const ends = new Date(Date.now() + minutes * 60000);
  const [res] = await pool.execute(
    `INSERT INTO fishing_tournaments (guild_id, channel_id, type, prize, entry_fee, started_by, ends_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [guildId, channelId, type, prize, entryFee, startedBy, ends.toISOString().slice(0, 19).replace('T', ' ')]
  );
  return { ok: true, id: res.insertId, type, minutes, prize, entryFee, endsAt: ends };
}

/**
 * Pay the entry fee for this server's running tournament. Only tournaments with a
 * fee need this; in a free one every catch counts without joining.
 */
export async function joinTournament(guildId, userId) {
  const t = await getActiveTournament(guildId);
  if (!t) return { ok: false, reason: 'No tournament is running in this server.' };
  const fee = Number(t.entry_fee) || 0;
  if (fee <= 0) return { ok: false, reason: 'This tournament is free — every `/fish catch` here already counts.' };
  const p = await getPlayer(userId);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [have] = await conn.execute(
      'SELECT paid_fee FROM fishing_tournament_entries WHERE tournament_id = ? AND user_id = ? FOR UPDATE', [t.id, userId]);
    if (have.length && Number(have[0].paid_fee) > 0) {
      await conn.rollback();
      return { ok: false, reason: "You've already joined this tournament." };
    }
    const [debit] = await conn.execute(
      'UPDATE fishing_players SET coins = coins - ? WHERE user_id = ? AND coins >= ?', [fee, userId, fee]);
    if (!debit.affectedRows) {
      await conn.rollback();
      return { ok: false, reason: `The entry fee is ${fee.toLocaleString()} fishcoins — you have ${p.coins.toLocaleString()}.` };
    }
    await conn.execute(
      `INSERT INTO fishing_tournament_entries (tournament_id, user_id, score, catches, paid_fee) VALUES (?, ?, 0, 0, ?)
       ON DUPLICATE KEY UPDATE paid_fee = VALUES(paid_fee)`, [t.id, userId, fee]);
    await conn.execute('UPDATE fishing_tournaments SET pot = pot + ? WHERE id = ?', [fee, t.id]);
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
  return { ok: true, fee, tournament: t, balance: p.coins - fee };
}

/**
 * How a finished tournament's pot is shared: prize + fees less the house cut, split
 * 60/25/15 over the top three who scored (re-weighted when fewer than three did).
 * Returns [{userId, amount}]. Pure.
 */
export function tournamentPayouts(prize, fees, standings) {
  const pot = Math.max(0, Math.floor(Number(prize) || 0)) + Math.floor(Math.max(0, Number(fees) || 0) * (1 - TOURNAMENT_HOUSE_CUT));
  const placed = (standings || []).filter(s => Number(s.score) > 0).slice(0, TOURNAMENT_SPLIT.length);
  if (!placed.length || pot <= 0) return [];
  const shares = TOURNAMENT_SPLIT.slice(0, placed.length);
  const sum = shares.reduce((a, b) => a + b, 0);
  const out = placed.map((s, i) => ({ userId: s.userId, amount: Math.floor(pot * shares[i] / sum) }));
  out[0].amount += pot - out.reduce((a, o) => a + o.amount, 0); // rounding remainder to first place
  return out;
}

async function updateTournamentEntry(guildId, userId, caughtNonJunk) {
  if (!caughtNonJunk.length) return;
  const t = await getActiveTournament(guildId);
  if (!t) return;
  const addCatches = caughtNonJunk.length;
  let maxW = 0, bestKey = null;
  for (const c of caughtNonJunk) if (c.weight > maxW) { maxW = c.weight; bestKey = c.key; }
  if (Number(t.entry_fee) > 0) {
    // Fee tournaments: only players who joined (paid) are scored.
    if (t.type === 'most') {
      await pool.execute(
        `UPDATE fishing_tournament_entries SET score = catches + ?, catches = catches + ?
          WHERE tournament_id = ? AND user_id = ? AND paid_fee > 0`, [addCatches, addCatches, t.id, userId]);
    } else {
      await pool.execute(
        `UPDATE fishing_tournament_entries SET catches = catches + ?,
            best_key = IF(? > score, ?, best_key), score = GREATEST(score, ?)
          WHERE tournament_id = ? AND user_id = ? AND paid_fee > 0`, [addCatches, maxW, bestKey, maxW, t.id, userId]);
    }
    return;
  }
  if (t.type === 'most') {
    await pool.execute(
      `INSERT INTO fishing_tournament_entries (tournament_id, user_id, score, catches, best_key) VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE catches = catches + VALUES(catches), score = catches + VALUES(catches)`,
      [t.id, userId, addCatches, addCatches, bestKey]
    );
  } else {
    await pool.execute(
      `INSERT INTO fishing_tournament_entries (tournament_id, user_id, score, catches, best_key) VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE catches = catches + VALUES(catches),
         best_key = IF(VALUES(score) > score, VALUES(best_key), best_key),
         score = GREATEST(score, VALUES(score))`,
      [t.id, userId, maxW, addCatches, bestKey]
    );
  }
}
export async function getTournamentStandings(tournamentId, limit = 10) {
  const [rows] = await pool.execute(
    'SELECT user_id, score, catches, best_key FROM fishing_tournament_entries WHERE tournament_id = ? ORDER BY score DESC LIMIT ?',
    [tournamentId, limit]);
  return rows.map(r => ({ userId: r.user_id, score: Number(r.score), catches: Number(r.catches), bestKey: r.best_key, bestMeta: r.best_key ? metaFor(r.best_key) : null }));
}
/** This server's contests, the running one first, with how many take part. */
export async function listTournaments(guildId, limit = 10) {
  const [rows] = await pool.execute(
    `SELECT t.*, UNIX_TIMESTAMP(t.ends_at) * 1000 AS ends_ms,
            (SELECT COUNT(*) FROM fishing_tournament_entries e WHERE e.tournament_id = t.id) AS players
       FROM fishing_tournaments t WHERE t.guild_id = ? ORDER BY (t.status = 'active') DESC, t.id DESC
      LIMIT ${Math.max(1, Math.min(100, Number(limit) || 10))}`, [guildId]);
  return rows;
}

const OVER = 'That contest is over.';

/** Change the prize of a running contest and when it ends (`endsAt`, milliseconds; from now to a day ahead). */
export async function changeTournament(guildId, id, { prize, endsAt }) {
  if (!(endsAt > Date.now() && endsAt <= Date.now() + 1440 * 60000)) return { ok: false, reason: 'It can end any time from now to 24 hours ahead.' };
  const [upd] = await pool.execute(
    "UPDATE fishing_tournaments SET prize = ?, ends_at = FROM_UNIXTIME(?) WHERE id = ? AND guild_id = ? AND status = 'active' AND ends_at > NOW()",
    [Math.min(5000000, Math.max(0, Math.floor(Number(prize) || 0))), Math.floor(endsAt / 1000), id, guildId]);
  return upd.affectedRows ? { ok: true } : { ok: false, reason: OVER };
}

/** End a running contest now. The next sweep (jobs/fishing-tournament-scheduler.js, every minute) pays and posts the results as usual. */
export async function stopTournament(guildId, id) {
  const [upd] = await pool.execute(
    "UPDATE fishing_tournaments SET ends_at = NOW() WHERE id = ? AND guild_id = ? AND status = 'active' AND ends_at > NOW()", [id, guildId]);
  return upd.affectedRows ? { ok: true } : { ok: false, reason: OVER };
}

/** Take a contest that is over off the list, with its scores. */
export async function removeTournament(guildId, id) {
  const [del] = await pool.execute("DELETE FROM fishing_tournaments WHERE id = ? AND guild_id = ? AND status = 'ended'", [id, guildId]);
  if (del.affectedRows) await pool.execute('DELETE FROM fishing_tournament_entries WHERE tournament_id = ?', [id]);
  return del.affectedRows > 0;
}

// Called by the scheduler: finalize tournaments past ends_at, pay the winner.
export async function endDueTournaments() {
  const [due] = await pool.execute(
    "SELECT * FROM fishing_tournaments WHERE status = 'active' AND ends_at <= NOW()");
  const results = [];
  for (const t of due) {
    // Claim the row first so two sweeps can never pay the same tournament twice.
    const [claim] = await pool.execute("UPDATE fishing_tournaments SET status = 'ended' WHERE id = ? AND status = 'active'", [t.id]);
    if (!claim.affectedRows) continue;
    const standings = await getTournamentStandings(t.id, 3);
    const fees = Number(t.pot) || 0;
    let payouts = tournamentPayouts(t.prize, fees, standings);
    let refunded = false;
    if (!payouts.length && fees > 0) {
      // nobody caught anything: hand every entry fee back
      const [paid] = await pool.execute(
        'SELECT user_id, paid_fee FROM fishing_tournament_entries WHERE tournament_id = ? AND paid_fee > 0', [t.id]);
      for (const r of paid) {
        await pool.execute('UPDATE fishing_players SET coins = coins + ? WHERE user_id = ?', [Number(r.paid_fee), r.user_id]);
      }
      refunded = paid.length > 0;
    }
    for (const pay of payouts) {
      await getPlayer(pay.userId);
      await pool.execute('UPDATE fishing_players SET coins = coins + ?, lifetime_earned = lifetime_earned + ? WHERE user_id = ?',
        [pay.amount, pay.amount, pay.userId]);
    }
    const winner = payouts.length ? standings[0] : null;
    await pool.execute('UPDATE fishing_tournaments SET winner_id = ? WHERE id = ?', [winner?.userId || null, t.id]);
    results.push({ tournament: t, standings, winner, payouts, refunded });
  }
  return results;
}

// ── Prestige ─────────────────────────────────────────────────────────────────
/** What prestige needs and whether this player has it. */
export function prestigeStatus(p) {
  const rod = RODS_BY_ID[PRESTIGE_REQUIRES.rod];
  const loc = LOCATIONS_BY_ID[PRESTIGE_REQUIRES.location];
  const hasRod = p.ownedRods.includes(rod.id);
  const hasLoc = p.ownedLocations.includes(loc.id);
  return {
    rank: p.prestige, nextRank: p.prestige + 1, rod, location: loc, hasRod, hasLoc, ready: hasRod && hasLoc,
    coinMult: prestigeCoinMult(p.prestige + 1), luckMult: prestigeLuckMult(p.prestige + 1),
  };
}

/**
 * Prestige: rank +1; fishcoins, rods, bait, spots, pets, the auto-fisher and the whole
 * bucket go back to the start. Level, XP, bestiary, aquarium, titles, shinies, records
 * and the daily streak stay. Only runs when the requirements are met.
 */
export async function prestige(userId) {
  const p = await getPlayer(userId);
  const st = prestigeStatus(p);
  if (!st.ready) return { ok: false, reason: `You need the ${st.rod.emoji} **${st.rod.name}** and the ${st.location.emoji} **${st.location.name}** to prestige.` };
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [res] = await conn.execute(
      `UPDATE fishing_players
          SET prestige = prestige + 1, coins = ?,
              owned_rods = ?, current_rod = 'wooden', current_bait = NULL, bait_uses = 0,
              owned_locations = ?, current_location = 'pond', owned_pets = ?, current_pet = NULL,
              autofisher_level = 0, autofisher_claimed_at = 0
        WHERE user_id = ? AND prestige = ?`,
      [STARTER_COINS, JSON.stringify(['wooden']), JSON.stringify(['pond']), JSON.stringify([]), userId, p.prestige]);
    if (!res.affectedRows) {
      await conn.rollback();
      return { ok: false, reason: 'Your prestige changed while this was open — try again.' };
    }
    await conn.execute('DELETE FROM fishing_inventory WHERE user_id = ?', [userId]);
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
  return { ok: true, rank: p.prestige + 1, coinMult: st.coinMult, luckMult: st.luckMult };
}

// ── Titles ───────────────────────────────────────────────────────────────────
/** Ids of the earned (not bought) titles this player has unlocked. */
export async function titleUnlocks(p) {
  const out = new Set();
  if (p.shinyCaught > 0) out.add('shiny');
  if (p.prestige >= 1) out.add('reborn');
  if (p.prestige >= 5) out.add('ascended');
  if (p.prestige >= 10) out.add('eternal');
  const { list, totalSpecies, caughtSpecies } = await getRecords(p.userId);
  if (list.some(r => r.meta.rarity === 'primordial')) out.add('primordial');
  if (totalSpecies > 0 && caughtSpecies >= totalSpecies) out.add('complete');
  return out;
}
/** Every title with whether this player owns it (bought or earned) and which is worn. */
export async function getTitles(userId) {
  const p = await getPlayer(userId);
  const earned = await titleUnlocks(p);
  const bought = new Set(p.ownedTitles || []);
  return {
    player: p,
    titles: TITLES.map(t => ({ ...t, owned: bought.has(t.id) || earned.has(t.id), worn: p.title === t.id })),
  };
}
export async function buyTitle(userId, titleId) {
  const t = TITLES_BY_ID[titleId];
  if (!t) return { ok: false, reason: 'No such title.' };
  if (!t.price) return { ok: false, reason: `**${t.name}** can't be bought — ${t.earn.toLowerCase()} to unlock it.` };
  return changePlayer(userId, async (p, db) => {
    if ((p.ownedTitles || []).includes(t.id)) return { ok: false, reason: 'You already own that title.' };
    if (p.coins < t.price) return { ok: false, reason: `Not enough fishcoins (need ${t.price.toLocaleString()}).` };
    const owned = [...(p.ownedTitles || []), t.id];
    const [res] = await db.execute(
      'UPDATE fishing_players SET coins = coins - ?, owned_titles = ?, current_title = ? WHERE user_id = ? AND coins >= ?',
      [t.price, JSON.stringify(owned), t.id, userId, t.price]);
    if (!res.affectedRows) return { ok: false, reason: `Not enough fishcoins (need ${t.price.toLocaleString()}).` };
    return { ok: true, title: t, balance: p.coins - t.price };
  });
}
export async function equipTitle(userId, titleId) {
  if (!titleId) {
    await pool.execute('UPDATE fishing_players SET current_title = NULL WHERE user_id = ?', [userId]);
    return { ok: true, title: null };
  }
  const t = TITLES_BY_ID[titleId];
  if (!t) return { ok: false, reason: 'No such title.' };
  const { titles } = await getTitles(userId);
  if (!titles.find(x => x.id === t.id)?.owned) {
    return { ok: false, reason: t.price ? `You don't own **${t.name}** — buy it with \`/fish title buy\`.` : `**${t.name}** is locked — ${t.earn.toLowerCase()}.` };
  }
  await pool.execute('UPDATE fishing_players SET current_title = ? WHERE user_id = ?', [t.id, userId]);
  return { ok: true, title: t };
}

// ── Aquarium upgrades ────────────────────────────────────────────────────────
export async function buyAquarium(userId) {
  return changePlayer(userId, async (p, db) => {
    const next = AQUARIUM[p.aquariumLevel];
    if (!next) return { ok: false, reason: 'Your aquarium is already fully upgraded.' };
    const [res] = await db.execute(
      'UPDATE fishing_players SET coins = coins - ?, aquarium_level = ? WHERE user_id = ? AND aquarium_level = ? AND coins >= ?',
      [next.price, next.level, userId, p.aquariumLevel, next.price]);
    if (!res.affectedRows) return { ok: false, reason: `Not enough fishcoins (need ${next.price.toLocaleString()}).` };
    return { ok: true, tier: next, balance: p.coins - next.price };
  });
}

// helpers exposed for autocomplete (fish-name suggestions from records/bucket)
export async function suggestFishNames(userId, prefix, fromBucket = false) {
  const q = String(prefix || '').toLowerCase();
  const table = fromBucket ? 'fishing_inventory' : 'fishing_records';
  const [rows] = await pool.execute(`SELECT DISTINCT fish_key FROM ${table} WHERE user_id = ?${fromBucket ? ' AND quantity > 0' : ''} LIMIT 60`, [userId]);
  const names = rows.map(r => ({ key: r.fish_key, name: (isShinyKey(r.fish_key) ? '✨ ' : '') + metaFor(r.fish_key).name }));
  return names.filter(x => x.name.toLowerCase().includes(q)).slice(0, 25);
}

export {
  RARITIES, RODS, BAITS, LOCATIONS, PETS, AUTOFISHER, WEATHER, SEASONAL,
  RODS_BY_ID, BAITS_BY_ID, LOCATIONS_BY_ID, PETS_BY_ID, FISH_INDEX,
  COOLDOWN_MS, fishKey, levelFromXp, xpForLevel,
  RARITY_ORDER, TITLES, TITLES_BY_ID, AQUARIUM, aquariumSlots, aquariumBonus,
  PRESTIGE_EMOJI, PRESTIGE_COIN_BONUS, PRESTIGE_LUCK_BONUS,
} from './fishing-data.js';
