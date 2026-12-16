/*
 * Fills the Digimon Card Game columns of digimon_data (card_dp, card_level, card_color, card_keywords,
 * card_inherited, card_dps, card_match) from digimoncard.io, so battles use real card DP and keywords.
 *
 *   cd ~/CertiFriedUtility && set -a && source .env && set +a && node scripts/import-digimon-cards.mjs
 *
 * One request: /api-public/search?type=Digimon returns every Digimon card with its DP and effect text
 * (the API allows 15 requests per 10 seconds, so this is nowhere near it). Safe to re-run.
 *
 * Names: our data uses the Japanese names (digi-api), the cards the English ones. cardKeyFor in
 * core/digimon-logic.js picks the card name: English name first, then our own, then both without a bracketed
 * variant ("Agumon (Black)" → Agumon's cards). Anything left keeps NULL and battles use the card game's usual DP
 * for its level (LEVEL_DP in core/digimon-logic.js).
 *
 *   --dry-run   print what would change (and save nothing)
 */
import pool from '../utils/db.js';
import { normaliseName, summariseCards, cardKeyFor, cardFitsStage } from '../core/digimon-logic.js';

const URL = 'https://digimoncard.io/api-public/search?type=Digimon&series=Digimon%20Card%20Game';
const UA = 'CertiFriedMultitool/1.0 (Discord bot; https://certifriedmultitool.com)';

const DRY = process.argv.includes('--dry-run');

const res = await fetch(URL, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(60000) });
if (!res.ok) { console.log(`digimoncard.io answered HTTP ${res.status}`); process.exit(1); }
const cards = await res.json();
console.log(`${cards.length} Digimon cards`);

const byName = new Map();
for (const c of cards) {
    const k = normaliseName(c.name);
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(c);
}

const [ours] = await pool.query('SELECT id, name, level, card_dp, card_match FROM digimon_data');
const summaries = new Map();
const summary = k => { if (!summaries.has(k)) summaries.set(k, summariseCards(byName.get(k))); return summaries.get(k); };
const found = { exact: 0, alias: 0, base: 0, none: 0 };
const changes = [];
for (const d of ours) {
    // By base name, cards of another level are another form (Argomon's Ultimate cards for a Baby Algomon).
    const pick = cardKeyFor(d.name, k => byName.has(k), k => cardFitsStage(summary(k).level, d.level));
    found[pick?.how ?? 'none']++;
    // Printings differ; summariseCards takes the common DP, level and colour and the keywords most printings share.
    const c = pick ? summary(pick.key) : null;
    if ((c?.dp ?? null) !== d.card_dp || (pick?.how ?? null) !== d.card_match)
        changes.push(`${d.name}: ${d.card_dp ?? '-'} (${d.card_match ?? 'no card'}) -> ${c?.dp ?? '-'} (${pick ? `${pick.how} ${pick.key}` : 'no card'})`);
    if (DRY) continue;
    if (!c) {
        await pool.execute(`UPDATE digimon_data SET card_dp = NULL, card_level = NULL, card_color = NULL, card_keywords = NULL,
                            card_inherited = NULL, card_dps = NULL, card_match = NULL WHERE id = ?`, [d.id]);
        continue;
    }
    await pool.execute(
        `UPDATE digimon_data SET card_dp = ?, card_level = ?, card_color = ?, card_keywords = ?, card_inherited = ?, card_dps = ?, card_match = ?
          WHERE id = ?`,
        [c.dp, c.level, c.color, JSON.stringify(c.keywords), JSON.stringify(c.inherited), JSON.stringify(c.dps), pick.how, d.id]);
}
console.log(`${changes.length} Digimon ${DRY ? 'would change' : 'changed'}:\n  ${changes.join('\n  ')}`);
console.log(`matched: ${found.exact} by name, ${found.alias} by alias, ${found.base} by base form; ${found.none} without a card`);
process.exit(0);
