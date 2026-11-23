#!/usr/bin/env node
/*
 * scripts/ci/staging-fixture.mjs [--out data/offline-fixture.json] [--guilds 6]   (run in the STAGING checkout)
 *
 * Writes the offline fixture core/offline-fixture.js loads on staging (CF_OFFLINE_MODE=1): guild snapshots in the
 * GUILD_CREATE shape for the main bot client that never logs in there, so the synthetic dashboard comparison
 * (scripts/ci/dash-synthetic-compare.mjs) renders real guild pages on both backends. Reliability phase 3.
 *
 * Guild ids and names come from the scrubbed staging database (so each guild's saved settings render); channels,
 * roles and members are synthetic, with ids derived from the guild id. The configured announcement channel and live
 * role keep their ids so the pickers show a selection. The guild owner is BOT_OWNER_ID: the comparison's test session
 * signs in as that user. Refuses to run against anything but staging (CF_STAGING=1 in the environment or .env).
 */
import fs from 'node:fs';
import path from 'node:path';
import 'dotenv/config';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const out = path.resolve(opt('--out', 'data/offline-fixture.json'));
const want = Math.max(1, Number(opt('--guilds', 6)));

if (process.env.CF_STAGING !== '1' && !/staging/.test(process.cwd())) {
    console.error('staging-fixture: refusing outside the staging checkout (CF_STAGING=1)');
    process.exit(2);
}
const ownerId = process.env.BOT_OWNER_ID || '365905620060340224';
const appId = process.env.DISCORD_CLIENT_ID || '1000000000000000001';

const { default: mysql } = await import('mysql2/promise');
const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, jsonStrings: true,
});

// the main bot's busiest guilds (most stream subscriptions) and the two busiest custom-bot guilds
const [mainRows] = await db.query(`
    SELECT g.guild_id, g.guild_name, g.announcement_channel_id, g.live_role_id, COUNT(s.subscription_id) AS subs
      FROM guilds g LEFT JOIN subscriptions s ON s.guild_id = g.guild_id
     WHERE g.guild_id NOT IN (SELECT guild_id FROM guild_bot_mapping)
     GROUP BY g.guild_id ORDER BY subs DESC, g.guild_id LIMIT ?`, [Math.max(1, want - 2)]);
const [customRows] = await db.query(`
    SELECT g.guild_id, g.guild_name, g.announcement_channel_id, g.live_role_id, COUNT(s.subscription_id) AS subs, m.bot_id
      FROM guilds g JOIN guild_bot_mapping m ON m.guild_id = g.guild_id LEFT JOIN subscriptions s ON s.guild_id = g.guild_id
     GROUP BY g.guild_id ORDER BY subs DESC, g.guild_id LIMIT 2`);
await db.end();

const sf = (base, k) => String(BigInt(base) + BigInt(k));
const isSnowflake = (v) => /^\d{17,20}$/.test(String(v || ''));
const now = new Date().toISOString();
const botUser = { id: appId, username: 'CertiFried (staging)', discriminator: '0', avatar: null, bot: true };
const ownerUser = { id: ownerId, username: 'staging-synthetic', global_name: 'Synthetic test session', discriminator: '0', avatar: null, bot: false };

function guildPayload(r) {
    const gid = String(r.guild_id);
    const cat = sf(gid, 101);
    const text = [
        { id: sf(gid, 102), name: 'general' },
        { id: isSnowflake(r.announcement_channel_id) ? String(r.announcement_channel_id) : sf(gid, 103), name: 'announcements' },
        { id: sf(gid, 104), name: 'live-now' }, { id: sf(gid, 105), name: 'mod-log' }, { id: sf(gid, 106), name: 'welcome' },
        { id: sf(gid, 107), name: 'clips' },
    ];
    const channels = [
        { id: cat, type: 4, name: 'Text', guild_id: gid, position: 0, parent_id: null, permission_overwrites: [] },
        ...text.map((c, i) => ({ id: c.id, type: 0, name: c.name, guild_id: gid, position: i + 1, parent_id: cat, permission_overwrites: [], nsfw: false, rate_limit_per_user: 0 })),
        { id: sf(gid, 120), type: 2, name: 'Lounge', guild_id: gid, position: 10, parent_id: null, bitrate: 64000, user_limit: 0, permission_overwrites: [] },
        { id: sf(gid, 121), type: 2, name: 'Music', guild_id: gid, position: 11, parent_id: null, bitrate: 96000, user_limit: 0, permission_overwrites: [] },
    ];
    const adminRole = sf(gid, 201);
    const roles = [
        { id: gid, name: '@everyone', color: 0, hoist: false, position: 0, permissions: '1071698660929', managed: false, mentionable: false, flags: 0 },
        { id: adminRole, name: 'CertiFried', color: 0x5865f2, hoist: false, position: 5, permissions: '8', managed: true, mentionable: false, flags: 0, tags: { bot_id: appId } },
        { id: isSnowflake(r.live_role_id) ? String(r.live_role_id) : sf(gid, 202), name: 'Live', color: 0x9146ff, hoist: true, position: 4, permissions: '0', managed: false, mentionable: true, flags: 0 },
        { id: sf(gid, 203), name: 'Moderator', color: 0x2ecc71, hoist: true, position: 3, permissions: '1099511627775', managed: false, mentionable: false, flags: 0 },
        { id: sf(gid, 204), name: 'Member', color: 0, hoist: false, position: 1, permissions: '104324673', managed: false, mentionable: false, flags: 0 },
    ];
    return {
        id: gid, name: r.guild_name || `Guild ${gid.slice(-4)}`, icon: null, owner_id: ownerId, afk_timeout: 300,
        verification_level: 1, default_message_notifications: 1, explicit_content_filter: 0, mfa_level: 0, nsfw_level: 0,
        system_channel_id: text[4].id, system_channel_flags: 0, preferred_locale: 'en-US', premium_tier: 0,
        premium_subscription_count: 0, features: [], member_count: 42, large: false, joined_at: now, unavailable: false,
        roles, emojis: [], stickers: [], channels, threads: [],
        me: { user: botUser, nick: null, roles: [adminRole], joined_at: now },
        owner: { user: ownerUser, nick: null, roles: [], joined_at: now },
    };
}

const guilds = [...mainRows, ...customRows].map(guildPayload);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ generatedAt: now, user: botUser, applicationId: appId, sessionUser: ownerUser, guilds, customBotGuilds: customRows.map((r) => ({ guildId: String(r.guild_id), botId: String(r.bot_id) })) }, null, 1));
console.log(`staging-fixture: ${guilds.length} guild(s) (${mainRows.length} main-bot, ${customRows.length} custom-bot) -> ${out}`);
