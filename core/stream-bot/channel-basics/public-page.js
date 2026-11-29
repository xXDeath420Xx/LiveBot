/*
 * Wave A: the public channel page (/stream/bot/page/<key>), read-only, no sign-in. Off until the streamer switches it on in
 * Studio Web (Commands); the address is a random key (like the tip page), and "New address" replaces it.
 *
 * It shows only what the streamer chose: the channel names, an "about" line, the chat commands each channel answers (the
 * channel bot's built-ins that are on, renamed names, aliases and cooldowns, and the streamer's own commands; mods-only ones and
 * any the streamer hid are left out), the next streams on the Twitch schedule, the tip links page when that is public, and how
 * loyalty points are earned when loyalty is on. No viewer data, no chat, no tokens. YouTube never earns points, and the page
 * says so when a YouTube channel is linked.
 * Wave H (the Wave G leftover): with loyalty on, the point games the streamer switched on (Studio Web, Points games and economy)
 * are listed with their chat word, plus point drops and the free season pass when those are on (economyGames, pure).
 *
 *   profileByPageKey(db, key, prefix)             → profile row (settings parsed) | null   (only while publicPage.public)
 *   pageUrlFor(store, platform, channelId, base)  → the page address for a channel whose profile has it on | null
 *   commandList(db, channelRowId, { hidden, showModOnly }) → [{ name, aliases[], description, cooldown, modOnly, kind }]
 *   buildPublicView({ profile, channels, commands, schedule, base })  what the page renders (pure)
 * Tested in tests/wave-a-basics.test.js (no sign-in, nothing private on the page).
 */
import { DEFAULT_KEYS, defaultByKey } from './defaults.js';
import { GAME_SPECS, GAME_KEYS, economyOf } from '../economy/settings.js';

const KEY = /^[A-Za-z0-9_-]{16}$/;
const parse = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v) || {}; } catch { return {}; } };
const HIDDEN_BUILTINS = new Set(['cfx', 'cfxdaily', 'cfxmarket', 'cfxleaderboard', 'cfxsell']);

export async function profileByPageKey(db, key, prefix = 'stream_bot_') {
    if (!KEY.test(String(key || ''))) return null;
    const [rows] = await db.query(`SELECT * FROM \`${prefix}profiles\` WHERE enabled = 1 AND JSON_UNQUOTE(JSON_EXTRACT(settings, '$.publicPage.key')) = ? LIMIT 1`, [String(key)]);
    const p = rows[0];
    if (!p) return null;
    const settings = parse(p.settings);
    if (settings.publicPage?.public !== true || settings.publicPage.key !== String(key)) return null;
    return { id: Number(p.id), displayName: p.display_name || null, settings };
}

export async function pageUrlFor(store, platform, channelId, base) {
    const [p] = await store.profilesForChannel(platform, String(channelId));
    if (!p) return null;
    const prof = await store.getProfile(p.profileId);
    const pp = prof?.settings?.publicPage;
    return pp?.public === true && KEY.test(String(pp.key || '')) ? `${base}/stream/bot/page/${pp.key}` : null;
}

/** The commands a channel answers, as the public page and !commands show them. */
export async function commandList(db, channelRowId, { hidden = [], showModOnly = false } = {}) {
    const hide = new Set((hidden || []).map((h) => String(h).toLowerCase()));
    const [[ch]] = await db.query('SELECT features_enabled, command_prefix FROM tokes_channels WHERE id = ?', [channelRowId]);
    if (!ch) return { on: false, prefix: '!', commands: [] };
    const feats = parse(ch.features_enabled);
    const prefix = ch.command_prefix || '!';
    const [globals] = await db.query('SELECT command_key, default_aliases, description, cooldown_default, mod_only, broadcaster_only FROM tokes_global_command_config WHERE is_enabled = 1 ORDER BY command_key');
    const [over] = await db.query('SELECT * FROM tokes_channel_commands WHERE channel_id = ?', [channelRowId]);
    const [custom] = await db.query('SELECT command_name, cooldown, mod_only, broadcaster_only FROM tokes_custom_commands WHERE channel_id = ? AND is_enabled = 1 ORDER BY command_name', [channelRowId]);
    const byKey = new Map(over.map((o) => [o.command_key, o]));
    const out = [];
    for (const g of globals) {
        if (HIDDEN_BUILTINS.has(g.command_key)) continue;
        const o = byKey.get(g.command_key);
        const on = DEFAULT_KEYS.has(g.command_key) ? Number(o?.is_enabled) === 1 : !(o && Number(o.is_enabled) === 0);
        if (!on) continue;
        const modOnly = o ? Number(o.mod_only) === 1 : Number(g.mod_only) === 1;
        if (Number(g.broadcaster_only) === 1 || (modOnly && !showModOnly)) continue;
        const name = String(o?.custom_name || g.command_key).toLowerCase();
        if (hide.has(name) || hide.has(g.command_key)) continue;
        const aliases = parse(o?.custom_aliases ?? g.default_aliases);
        out.push({ name, key: g.command_key, aliases: Array.isArray(aliases) ? aliases.map(String).slice(0, 10) : [], description: defaultByKey(g.command_key)?.description || g.description || '',
            cooldown: Number(o?.cooldown_override ?? g.cooldown_default) || 0, modOnly, kind: 'built-in' });
    }
    for (const c of custom) {
        const name = String(c.command_name).toLowerCase();
        const modOnly = Number(c.mod_only) === 1;
        if (Number(c.broadcaster_only) === 1 || (modOnly && !showModOnly) || hide.has(name)) continue;
        out.push({ name, key: null, aliases: [], description: '', cooldown: Number(c.cooldown) || 0, modOnly, kind: 'custom' });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return { on: feats.commands === true, prefix, commands: out };
}

const str = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);

/** The Wave G point games that are on, for the public page: { games: [{ label, word }], drops, pass } | null when none is on. */
export function economyGames(settings = {}) {
    if (!settings?.economy) return null;
    const e = economyOf(settings.economy);
    const games = GAME_KEYS.filter((k) => e.games[k]?.enabled).map((k) => ({ label: GAME_SPECS[k].label, word: GAME_SPECS[k].word }));
    const drops = e.drops.enabled ? { claimers: e.drops.claimers } : null;
    const pass = e.pass.enabled ? { name: str(e.pass.name, 40) || 'Season pass' } : null;
    return games.length || drops || pass ? { games, drops, pass } : null;
}

export function buildPublicView({ profile, channels = [], commandSets = [], schedule = null, points = null, base = '' }) {
    const s = profile.settings || {};
    const pp = s.publicPage || {};
    const tips = s.tipLinks?.public === true && KEY.test(String(s.tipLinks.key || '')) ? `${base}/stream/bot/tips/${s.tipLinks.key}` : null;
    const links = channels.filter((c) => ['twitch', 'kick', 'youtube'].includes(c.platform)).map((c) => ({
        platform: c.platform, name: str(c.display_name || c.login || '', 40),
        url: c.platform === 'twitch' && c.login ? `https://twitch.tv/${encodeURIComponent(c.login)}` : c.platform === 'kick' && c.login ? `https://kick.com/${encodeURIComponent(c.login)}` : null,
    }));
    return {
        name: str(profile.displayName || links[0]?.name || 'This streamer', 60),
        about: str(pp.about, 400),
        channels: links,
        commandSets: commandSets.filter((x) => x.on && x.commands.length).map((x) => ({ platform: x.platform, channel: str(x.channel, 40), prefix: x.prefix || '!', commands: x.commands })),
        schedule: pp.showSchedule !== false && schedule ? schedule.slice(0, 10) : [],
        tipsUrl: pp.showTips !== false ? tips : null,
        points: pp.showPoints !== false ? points : null,
        economy: pp.showPoints !== false && points ? economyGames(s) : null,
        youtubeLinked: links.some((l) => l.platform === 'youtube'),
    };
}

export default { profileByPageKey, pageUrlFor, commandList, buildPublicView, economyGames };
