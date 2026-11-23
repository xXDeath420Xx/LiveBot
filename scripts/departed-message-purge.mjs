#!/usr/bin/env node
/*
 * Dry run of the departed-server message purge (core/departed-message-purge.js) from outside the bot process:
 *   node scripts/departed-message-purge.mjs --dry-run [--json]
 *
 * Presence comes from Discord: GET /users/@me/guilds for the main bot (DISCORD_TOKEN), the audit bot
 * (AUDIT_BOT_TOKEN, when set) and every custom_bots row (enabled or not). Tokens are decrypted in memory and never
 * printed. A bot whose list cannot be read counts as not running, so its servers are held back. Deleting is never
 * done from here: the real pass runs inside the bot process (jobs/streamer-departure-sweeper.js), which re-checks
 * presence just before each delete.
 */
import 'dotenv/config';

const args = new Set(process.argv.slice(2));
if (!args.has('--dry-run')) {
    console.error('Usage: node scripts/departed-message-purge.mjs --dry-run [--json]\n(The purge itself runs in the bot process, daily at 04:40 and once per boot.)');
    process.exit(2);
}

const { default: pool } = await import('../utils/db.js');
const { default: encryption } = await import('../utils/encryption.js');
const { purgeDepartedGuildMessages, DEPARTED_PURGE_GRACE_MS } = await import('../core/departed-message-purge.js');

async function guildIdsFor(token) {
    const ids = [];
    let after = '0';
    for (let page = 0; page < 50; page++) {
        const res = await fetch(`https://discord.com/api/v10/users/@me/guilds?limit=200&after=${after}`, { headers: { Authorization: `Bot ${token}` } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const list = await res.json();
        for (const g of list) ids.push(String(g.id));
        if (list.length < 200) break;
        after = list[list.length - 1].id;
    }
    return ids;
}

const readyBotIds = new Set();
const presentGuildIds = new Set();
const failures = [];
async function addBot(key, token) {
    if (!token) return;
    try {
        for (const id of await guildIdsFor(token)) presentGuildIds.add(id);
        readyBotIds.add(key);
    } catch (e) {
        failures.push(`${key}: ${e.message}`);
    }
}

await addBot('default', process.env.DISCORD_TOKEN);
if (process.env.AUDIT_BOT_TOKEN) await addBot('audit', process.env.AUDIT_BOT_TOKEN);
const [bots] = await pool.query('SELECT bot_id, bot_token FROM custom_bots');
for (const b of bots) {
    let token = null;
    try { token = encryption.decrypt(typeof b.bot_token === 'string' ? JSON.parse(b.bot_token) : b.bot_token); } catch { failures.push(`${b.bot_id}: token could not be decrypted`); continue; }
    await addBot(String(b.bot_id), token);
}

if (!readyBotIds.has('default')) {
    console.error(`The main bot's server list could not be read (${failures.join('; ')}); no plan.`);
    process.exit(1);
}

const stats = await purgeDepartedGuildMessages({ dryRun: true, presence: { readyBotIds, presentGuildIds, mainBotId: 'default' } });
// Servers left less than the grace period ago: not candidates yet; shown with the day they become eligible.
const [waitingRows] = await pool.query(
    `SELECT g.guild_id, g.guild_name, g.left_at, COUNT(m.id) AS messages
       FROM guilds g JOIN message_logs m ON m.guild_id = g.guild_id
      WHERE g.left_at IS NOT NULL AND g.left_at >= ? GROUP BY g.guild_id, g.guild_name, g.left_at`,
    [new Date(Date.now() - DEPARTED_PURGE_GRACE_MS)]);
const waiting = waitingRows.map((r) => ({
    guildId: String(r.guild_id), name: r.guild_name, leftAt: r.left_at, messages: Number(r.messages),
    eligibleFrom: new Date(new Date(r.left_at).getTime() + DEPARTED_PURGE_GRACE_MS).toISOString(),
    stillServed: presentGuildIds.has(String(r.guild_id)),
}));
const out = {
    servedServers: presentGuildIds.size, botsListed: readyBotIds.size, botListFailures: failures,
    departedWithStoredMessages: stats.candidates, wouldPurge: stats.eligible,
    totals: { messages: stats.messages, revisions: stats.revisions, attachments: stats.attachments, cachedFiles: stats.cachedFiles },
    plan: stats.plan, held: stats.held, waiting,
};
if (args.has('--json')) console.log(JSON.stringify(out, null, 1));
else {
    console.log(`Departed-server message purge — DRY RUN (nothing deleted)`);
    console.log(`Served servers: ${out.servedServers} from ${out.botsListed} bot(s)${failures.length ? `; ${failures.length} bot list(s) unreadable (their servers are held back)` : ''}`);
    console.log(`Departed servers with stored messages (left 7+ days ago): ${out.departedWithStoredMessages}; would purge: ${out.wouldPurge}`);
    for (const r of out.plan) console.log(`  ${r.guildId}  ${String(r.name || '').slice(0, 40).padEnd(40)}  left ${r.leftAt ? new Date(r.leftAt).toISOString().slice(0, 10) : '?'}  messages ${r.messages}  versions ${r.revisions}  attachments ${r.attachments}  cached files ${r.cachedFiles}`);
    for (const h of out.held) console.log(`  held ${h.guildId}: ${h.why}`);
    for (const w of out.waiting) console.log(`  waiting ${w.guildId}  ${String(w.name || '').slice(0, 40)}  left ${new Date(w.leftAt).toISOString().slice(0, 10)}  messages ${w.messages}  eligible from ${w.eligibleFrom.slice(0, 10)}${w.stillServed ? '  (a bot of ours is in it: will not be purged)' : ''}`);
    console.log(`Totals: ${out.totals.messages} messages, ${out.totals.revisions} versions, ${out.totals.attachments} attachment rows, ${out.totals.cachedFiles} cached files`);
}
await pool.end?.().catch(() => {});
process.exit(0);
