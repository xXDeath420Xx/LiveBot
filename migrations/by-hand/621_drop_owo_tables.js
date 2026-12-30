/**
 * 621, BY HAND: drops the 44 tables of the first OwO game (owo_*). The critters game (critter_*, migration 463)
 * replaced it; only /privacy still knows some of these tables (core/privacy-tables.js, core/privacy-map.js), and it
 * skips a table that is gone. The owner said yes to dropping them after a backup (29 December 2026).
 *
 *   cd /home/death/CertiFriedUtility
 *   F=backups/owo-archive/owo-tables-$(date +%Y%m%d).sql.gz
 *   node migrations/by-hand/621_drop_owo_tables.js --write-backup=$F     makes the backup, then checks everything
 *   node migrations/by-hand/621_drop_owo_tables.js --backup=$F           only checks everything
 *   node migrations/by-hand/621_drop_owo_tables.js --backup=$F --drop    checks everything, then drops
 *
 * No deploy runs it. What it checks, when it refuses and how to put the tables back: drop-tables.js.
 */
import { dropper, runByHand } from './drop-tables.js';

export { dumpedRows } from './drop-tables.js';
export const NAME = '621_drop_owo_tables.js';
export const TABLES = Object.freeze([
    'owo_animal', 'owo_animal_count', 'owo_animals', 'owo_animals_rank', 'owo_autohunt', 'owo_backgrounds',
    'owo_battle_settings', 'owo_boss_damage', 'owo_config', 'owo_cooldowns', 'owo_cowoncy', 'owo_cowoncy_limit',
    'owo_cowoncydrop', 'owo_crate', 'owo_gem', 'owo_guild_boss', 'owo_lootbox', 'owo_lottery', 'owo_lottery_round',
    'owo_luck', 'owo_marriage', 'owo_pet_team', 'owo_pet_team_active', 'owo_pet_team_animal', 'owo_points_guild',
    'owo_points_member', 'owo_points_user', 'owo_propose', 'owo_quest', 'owo_rep', 'owo_shards', 'owo_transaction',
    'owo_user_backgrounds', 'owo_user_battle', 'owo_user_gem', 'owo_user_pray', 'owo_user_profile', 'owo_user_ring',
    'owo_user_weapon', 'owo_user_weapon_kills', 'owo_user_weapon_passive', 'owo_weapon', 'owo_weapon_passive', 'owo_zoo',
]);
const what = dropper({ name: NAME, tables: TABLES });
export const { checkBeforeDrop, dropTables, writeBackup } = what;
runByHand(import.meta.url, what);
