/*
 * Server tune-up, the weekly re-scan (2026-12-28). Off until a server switches it on (dashboard → Server tune-up).
 * Once a week it scans again and, when something NEW turned up since the last scan (a channel gone quiet, a role that
 * gained Administrator, AutoMod rules removed), posts one message listing it: in the channel the server picked, else
 * the server log (system.tuneUpFound). It never changes anything; the admin applies from the dashboard.
 *
 * Settings live in guild_feature_config (feature 'tune_up', no migration): { weekly, channelId, lastKeys, lastScanAt }.
 */
import { EmbedBuilder } from 'discord.js';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { shouldIgnoreGuild } from '../../utils/custom-bot-check.js';
import { logFeatureEvent } from '../feature-log.js';
import { defaultActionColor } from '../log-actions.js';
import { scan } from './tune-up-model.js';
import { findingKeys, newFindings } from './tune-up-logic.js';

export const FEATURE_KEY = 'tune_up';
export const DEFAULTS = Object.freeze({ weekly: false, channelId: null, lastKeys: [], lastScanAt: null });
const WEEK_MS = 7 * 24 * 3600 * 1000;
const TICK_MS = 6 * 3600 * 1000;
const FIRST_RUN_MS = 30 * 60 * 1000;
const GAP_MS = 2000;

const parse = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return {}; } };

export function settingsFrom(stored) {
    const s = { ...DEFAULTS, ...parse(stored) };
    return { weekly: s.weekly === true, channelId: /^\d{17,20}$/.test(String(s.channelId || '')) ? String(s.channelId) : null,
        lastKeys: Array.isArray(s.lastKeys) ? s.lastKeys.map(String).slice(0, 2000) : [], lastScanAt: s.lastScanAt || null };
}

export async function getSettings(guildId, db = pool) {
    const [rows] = await db.execute('SELECT config FROM guild_feature_config WHERE guild_id = ? AND feature_key = ?', [String(guildId), FEATURE_KEY]);
    return settingsFrom(rows[0]?.config);
}

export async function saveSettings(guildId, settings, by = null, db = pool) {
    const clean = settingsFrom(settings);
    await db.execute(
        `INSERT INTO guild_feature_config (guild_id, feature_key, config, updated_by) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE config = VALUES(config), updated_by = VALUES(updated_by)`,
        [String(guildId), FEATURE_KEY, JSON.stringify(clean), by ? String(by) : null]);
    return clean;
}

/** Is a weekly scan due? */
export const isDue = (s, now = Date.now()) => s.weekly && (!s.lastScanAt || now - Date.parse(s.lastScanAt) >= WEEK_MS);

export function reportEmbed(guild, fresh, total, url) {
    const lines = fresh.slice(0, 15).map(f => `• **${f.title}**${f.evidence?.[0] ? `: ${f.evidence[0]}` : ''}`);
    if (fresh.length > 15) lines.push(`…and ${fresh.length - 15} more`);
    return new EmbedBuilder()
        .setTitle(`Server tune-up: ${fresh.length} new suggestion${fresh.length === 1 ? '' : 's'}`)
        .setDescription(`${lines.join('\n')}\n\nNothing was changed. Review and apply them on the dashboard${url ? `: ${url}` : '.'}`.slice(0, 4000))
        .setColor(defaultActionColor(guild.id, 'system.tuneUpFound'))
        .setFooter({ text: `${total} suggestion${total === 1 ? '' : 's'} in all · weekly re-scan, switch it off on the tune-up page` });
}

/** Scan one server and report what is new. Returns { posted, fresh }. */
export async function checkGuild(guild, { db = pool, scanFn = scan, now = Date.now() } = {}) {
    const s = await getSettings(guild.id, db);
    if (!s.weekly) return { posted: false, fresh: [] };
    const result = await scanFn(guild, { db });
    const fresh = newFindings(result.findings, s.lastKeys);
    await saveSettings(guild.id, { ...s, lastKeys: findingKeys(result.findings), lastScanAt: new Date(now).toISOString() }, null, db);
    if (!fresh.length) return { posted: false, fresh };
    const site = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/$/, '');
    const url = `${site}/manage/${guild.id}?page=tune-up`;
    const channel = s.channelId ? guild.channels.cache.get(s.channelId) : null;
    if (channel?.isTextBased?.() && channel.permissionsFor(guild.members.me)?.has(['ViewChannel', 'SendMessages', 'EmbedLinks'])) {
        await channel.send({ embeds: [reportEmbed(guild, fresh, result.findings.length, url)], allowedMentions: { parse: [] } });
        return { posted: true, fresh };
    }
    void logFeatureEvent(() => guild, 'system.tuneUpFound', () => ({
        title: `Server tune-up: ${fresh.length} new suggestion${fresh.length === 1 ? '' : 's'}`,
        description: `${fresh.slice(0, 15).map(f => `• ${f.title}`).join('\n')}\n\nNothing was changed. Review them on the dashboard.`,
        url,
    }));
    return { posted: true, fresh };
}

export async function runForClient(client, { db = pool } = {}) {
    let rows;
    try { [rows] = await db.query('SELECT guild_id, config FROM guild_feature_config WHERE feature_key = ?', [FEATURE_KEY]); }
    catch (err) { logger.warn(`[TuneUp] weekly re-scan could not read settings: ${err.message}`); return 0; }
    let checked = 0;
    for (const row of rows) {
        const guild = client.guilds.cache.get(String(row.guild_id));
        if (!guild || !isDue(settingsFrom(row.config))) continue;
        try {
            if (client.isDefaultBot && await shouldIgnoreGuild(guild.id)) continue;
            await checkGuild(guild, { db });
            checked++;
        } catch (err) {
            logger.warn(`[TuneUp] weekly re-scan failed for ${guild.id}: ${err.message}`);
        }
        await new Promise(r => setTimeout(r, GAP_MS).unref?.());
    }
    if (checked) logger.info(`[TuneUp] weekly re-scan: ${checked} server(s) for bot ${client.user?.id ?? '?'}`);
    return checked;
}

/** Start the re-scan loop for one bot client (index.js initializeManagers). Returns a stop function. */
export function startTuneUpWatch(client) {
    if (process.env.CF_OFFLINE_MODE === '1') return () => {};
    let timer = null;
    let running = false;
    const run = async () => {
        if (running || !client.isReady?.()) return;
        running = true;
        try { await runForClient(client); } finally { running = false; }
    };
    const first = setTimeout(() => { run(); timer = setInterval(run, TICK_MS); timer.unref?.(); }, FIRST_RUN_MS);
    first.unref?.();
    return () => { clearTimeout(first); if (timer) clearInterval(timer); };
}

export default { getSettings, saveSettings, settingsFrom, isDue, checkGuild, runForClient, startTuneUpWatch, reportEmbed };
