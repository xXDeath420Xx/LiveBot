/**
 * 694, BY HAND: what older versions of the music player left behind.
 *   music_user_metrics, music_song_metrics   who heard which song how often. Counted after every song until this clean-up and
 *                                            never shown or read; the play log (music_play_log, migration 256) is what the
 *                                            pages use
 *   music_config.is_enabled                  the switch before `enabled`
 *   music_config.voice_channel_ids           a list nothing has asked
 *   music_config.default_volume              replaced by start_volume (migration 582)
 *   music_config.dj_enabled                  the AI DJ's switch is ai_dj_config.enabled (migration 442)
 *
 *   cd /home/death/CertiFriedUtility
 *   F=backups/old-music/old-music-$(date +%Y%m%d).sql.gz
 *   node migrations/by-hand/694_drop_old_music.js --write-backup=$F --known-change=music_user_metrics,music_song_metrics
 *   node migrations/by-hand/694_drop_old_music.js --backup=$F --known-change=music_user_metrics,music_song_metrics --drop
 *
 * Only after the code that came with this file has been live for a day. --known-change, because the last count before that is a
 * change the database still remembers. Until the drop the two tables stay in the lists for /privacy, backups and /legal/data.
 * No deploy runs it. What it checks, when it refuses and how to put things back: drop-tables.js.
 */
import { dropper, runByHand } from './drop-tables.js';

export const NAME = '694_drop_old_music.js';
/** The first one points at the second. */
export const TABLES = Object.freeze(['music_user_metrics', 'music_song_metrics']);
export const COLUMNS = Object.freeze({ music_config: Object.freeze(['is_enabled', 'voice_channel_ids', 'default_volume', 'dj_enabled']) });
const what = dropper({ name: NAME, tables: TABLES, columns: COLUMNS });
export const { checkBeforeDrop, dropTables, writeBackup } = what;
runByHand(import.meta.url, what);
