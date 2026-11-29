/**
 * Apply the "Time zone roles" preset (core/timezone-roles.js) to one guild from the command line, through the
 * same applyTimezonePreset the dashboard's "Add time zone roles" button calls. Idempotent: a second run reuses
 * the roles and edits the panel in place.
 *
 *   node scripts/apply-timezone-roles.mjs <guildId> <channelId> [--dry-run]
 *   node scripts/apply-timezone-roles.mjs <guildId> --resync     (the dashboard's Re-sync: stored list, roles back under the bot)
 *
 * The acting bot comes from guild_bot_mapping (utils/bot-resolver.js). It logs in with the Guilds intent only,
 * for a few seconds, alongside the running bot; it sends one message at most (the panel, on first install).
 * --dry-run lists which roles would be created or reused and changes nothing.
 */
import dotenv from 'dotenv';
dotenv.config();
import { Client, GatewayIntentBits } from 'discord.js';
import pool from '../utils/db.js';
import { resolveBotForGuild } from '../utils/bot-resolver.js';
import { applyTimezonePreset, DEFAULT_ZONES, dbStore } from '../core/timezone-roles.js';

const [guildId, channelId] = process.argv.slice(2).filter(a => !a.startsWith('--'));
const dryRun = process.argv.includes('--dry-run');
const resync = process.argv.includes('--resync');
if (!/^\d{15,25}$/.test(guildId || '') || (channelId && !/^\d{15,25}$/.test(channelId))) {
    console.error('usage: node scripts/apply-timezone-roles.mjs <guildId> <channelId> [--dry-run]');
    process.exit(2);
}

const bot = await resolveBotForGuild(guildId, { db: pool });
const client = new Client({ intents: [GatewayIntentBits.Guilds] });
let code = 0;
try {
    await client.login(bot.token);
    await new Promise(resolve => (client.isReady() ? resolve() : client.once('clientReady', resolve)));
    const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId);
    console.log(`Acting bot: ${client.user.tag} in ${guild.name}`);

    if (dryRun) {
        await guild.roles.fetch();
        const known = new Map((await dbStore().getZones(guildId)).map(z => [z.zone, z.role_id]));
        const names = new Map([...guild.roles.cache.values()].map(r => [r.name.toLowerCase(), r]));
        for (const z of DEFAULT_ZONES) {
            const role = (known.get(z.zone) && guild.roles.cache.get(known.get(z.zone))) || names.get(z.label.toLowerCase());
            console.log(`${role ? 'reuse ' : 'create'}  ${z.label}  (${z.zone})${role ? `  role ${role.id}` : ''}`);
        }
        const preset = await dbStore().getPreset(guildId);
        console.log(preset ? `Installed already: panel ${preset.panel_id}` : 'Not installed yet.');
    } else {
        const stored = resync ? await dbStore().getZones(guildId) : [];
        if (resync && !stored.length) throw new Error('the preset is not installed in this guild');
        const result = await applyTimezonePreset({
            guild, channelId, botClient: client,
            ...(resync ? { zones: stored.map(z => ({ label: z.label, zone: z.zone })), placeAll: true } : {}),
        });
        console.log(JSON.stringify(result, null, 2));
        if (!result.ok) code = 1;
    }
} catch (err) {
    console.error(`Failed: ${err.message}`);
    code = 1;
} finally {
    await client.destroy();
    await pool.end();
}
process.exit(code);
