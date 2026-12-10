/*
 * Registers the main bot's guildScoped commands (cannabis, grow, /ban, /modreason) in the servers that use them.
 *
 * These commands are held back from the main bot's global payload by deploy-commands.js, because cannabis
 * content is not eligible for the App Directory. This puts them back per server. The work is
 * deployScopedForGuild (core/guild-scoped-deploy.js), the same function the main bot runs when a server switches
 * Cannabis or Grow in the dashboard: an enabled guild_scoped_commands row gets its listed commands (NULL = every
 * one except cannabis/grow), and cannabis/grow commands only where their dashboard switch is on.
 *
 * It never replaces a server's whole list: it creates, updates and deletes guildScoped names only, so /jellyfin
 * and the per-server shortcuts (core/guild-shortcuts.js) are never touched.
 *
 * Usage: node scripts/deploy-guild-scoped-commands.js [--dry-run] [--guild=ID]
 *   --dry-run   print what would change, write nothing
 *   --guild=ID  only this server (also one without an enabled row: its guildScoped commands are removed)
 */
import 'dotenv/config';
import { REST } from 'discord.js';
import mysql from 'mysql2/promise';
import { deployScopedForGuild, loadScopedCommands, loadOptInSwitches, isMissingAccess } from '../core/guild-scoped-deploy.js';

const dryRun = process.argv.includes('--dry-run');
const onlyGuild = (process.argv.find(a => a.startsWith('--guild=')) || '').slice('--guild='.length) || null;
if (onlyGuild && !/^\d{17,20}$/.test(onlyGuild)) {
    console.error(`--guild=${onlyGuild} is not a server id`);
    process.exit(2);
}

const db = await mysql.createConnection({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    port: process.env.DB_PORT || 3306
});

try {
    const commands = await loadScopedCommands({ log: { warn: (m) => console.error(`  ${m}`) } });
    console.log(`guild-scoped commands: ${commands.scoped.map(c => '/' + c.name).join(' ')}`);

    // command_names (migration 436): the commands this server gets, as a JSON array; NULL = all of them
    // (cannabis/grow excepted: their dashboard switch decides).
    const [rows] = onlyGuild
        ? await db.execute('SELECT * FROM guild_scoped_commands WHERE guild_id = ?', [onlyGuild])
        : await db.execute('SELECT * FROM guild_scoped_commands WHERE enabled = 1');
    const guilds = onlyGuild ? [rows[0] || { guild_id: onlyGuild, enabled: 0, command_names: null, note: '(no row)' }] : rows;
    const switches = await loadOptInSwitches(db, onlyGuild);
    console.log(`servers: ${guilds.length}${dryRun ? '  (DRY RUN)' : ''}\n`);

    const rest = new REST().setToken(process.env.DISCORD_TOKEN);
    const appId = process.env.DISCORD_CLIENT_ID;
    let ok = 0, failed = 0, skipped = 0;

    for (const row of guilds) {
        const guildId = String(row.guild_id);
        const label = `${guildId} ${(row.note || '').slice(0, 34).padEnd(36)}`;
        try {
            const r = await deployScopedForGuild({
                rest, clientId: appId, guildId, dryRun, db, commands,
                row: Number(row.enabled) ? row : null, featuresOn: switches.get(guildId) || new Set(),
            });
            const diff = `add ${r.added.join(',') || '-'}; update ${r.updated.join(',') || '-'}; remove ${r.removed.join(',') || '-'}`;
            const verb = dryRun ? (r.changed ? 'would' : 'unchanged:') : (r.changed ? 'ok ->' : 'unchanged:');
            console.log(`  ${label} ${verb} ${r.changed ? diff : r.names.join(',') || 'none'} (others kept ${r.kept.length}: ${r.kept.join(',') || 'none'})`);
            ok++;
        } catch (err) {
            // 50001 Missing Access: the main bot is not in this server. A custom bot serves it, and that
            // bot's own deploy (core/bot-manager.js) registers its per-server commands; not a failure.
            if (isMissingAccess(err)) {
                console.log(`  ${label} skipped: the main bot is not in this server (a custom bot serves it)`);
                skipped++;
            } else {
                console.error(`  ${label} FAILED ${err.status || ''} ${err.message}`);
                failed++;
            }
        }
    }
    console.log(`\n${ok} ok, ${skipped} skipped, ${failed} failed`);
    if (failed) process.exitCode = 1;
} catch (err) {
    console.error('deploy failed:', err.message);
    process.exitCode = 1;
} finally {
    await db.end();
}
process.exit(process.exitCode || 0);
