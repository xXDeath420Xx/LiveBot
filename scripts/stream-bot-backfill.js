#!/usr/bin/env node
/*
 * Copy a stream bot profile's history from before its channels were linked into the event log (core/stream-bot/backfill.js).
 * Writes straight to the database: no automation, alert, overlay, feed or chat. Safe to run again (natural dedupe keys).
 *
 *   node scripts/stream-bot-backfill.js --profile 2 --dry-run   what would be added, per channel and type
 *   add --no-helix to skip the Twitch follower list (Helix /channels/followers, 90 days)
 *   node scripts/stream-bot-backfill.js --profile 2             add it
 *   node scripts/stream-bot-backfill.js --profile 2 --remove    delete every backfilled row of the profile (dedupe_key 'bf:...')
 *
 * Linking a channel runs the same backfill for that channel on its own (core/stream-bot/index.js wraps store.linkChannel).
 */
import pool from '../utils/db.js';
import encryption from '../utils/encryption.js';
import { createStore } from '../core/stream-bot/store.js';
import { createBackfill, createHelixFollowers } from '../core/stream-bot/backfill.js';
import { createGrantAuth } from '../core/stream-bot/twitch-auth.js';

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const value = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };

async function main() {
    const profileId = Number(value('--profile'));
    if (!Number.isInteger(profileId) || profileId <= 0) { console.error('usage: --profile <id> [--dry-run | --remove]'); return 2; }
    const store = createStore({ db: pool, encryption });
    const profile = await store.getProfile(profileId);
    if (!profile) { console.error(`no stream bot profile ${profileId}`); return 1; }
    // --no-helix: only the stored tables (no Twitch call for follower dates)
    const followers = flag('--no-helix') ? null : createHelixFollowers({ auth: createGrantAuth({ store }) });
    const bf = createBackfill({ db: pool, store, logger: null, followers });
    if (flag('--remove')) {
        console.log(JSON.stringify({ profileId, removed: await bf.remove(profileId) }));
        return 0;
    }
    const out = await bf.forProfile(profileId, { dryRun: flag('--dry-run') });
    for (const r of out) console.log(JSON.stringify(r));
    return 0;
}

main().then((code) => pool.end().catch(() => {}).then(() => process.exit(code)), (err) => {
    console.error(err?.stack || err?.message || String(err));
    pool.end().catch(() => {}).then(() => process.exit(1));
});
