/*
 * Staging only (CF_OFFLINE_MODE=1): guild snapshots for the main bot client, which never logs in there.
 *
 * Reliability phase 3: the synthetic dashboard comparison (scripts/ci/dash-synthetic-compare.mjs) renders the guild
 * pages of BOTH backends on staging, the in-process dashboard and a cf-dashboard instance fed by the staging bot
 * bridge. Without a gateway the offline client has no guilds, so every /manage/:guildId page would only redirect. A
 * fixture (scripts/ci/staging-fixture.mjs writes it from the scrubbed staging database: real guild ids so the saved
 * settings render, synthetic channels/roles/members) gives the offline client guilds in the GUILD_CREATE shape that
 * core/bot-bridge/raw.js already reads, so the bridge serves the same guilds to cf-dashboard.
 *
 * Never loaded outside offline mode, and only from a file that exists: production never has one.
 */
import fs from 'node:fs';
import path from 'node:path';
import { adoptIdentity, hydrateGuild } from './bot-bridge/raw.js';

export const DEFAULT_FIXTURE = 'data/offline-fixture.json';

/** Load the fixture into an offline client. Returns the number of guilds loaded (0 when not applicable). */
export function loadOfflineFixture(client, { env = process.env, cwd = process.cwd(), log = null } = {}) {
    if (env.CF_OFFLINE_MODE !== '1') return 0;
    const file = path.resolve(cwd, env.CF_OFFLINE_FIXTURE || DEFAULT_FIXTURE);
    if (!fs.existsSync(file)) return 0;
    const fx = JSON.parse(fs.readFileSync(file, 'utf8'));
    adoptIdentity(client, { user: fx.user, applicationId: fx.applicationId });
    let n = 0;
    for (const raw of fx.guilds || []) {
        try { hydrateGuild(client, raw); n++; } catch (err) { log?.warn?.(`[OfflineFixture] guild ${raw?.id}: ${err.message}`); }
    }
    log?.info?.(`[OfflineFixture] ${n} guild(s) from ${path.relative(cwd, file)} (staging, offline mode)`);
    return n;
}
