/*
 * Reward commands (2026-12-10, owner-approved): one chat command per Twitch channel point reward, made automatically from the
 * streamer's rewards. !jazz answers how many times the viewer redeemed "Jazz" and the channel total; !jazz @name answers for
 * someone else. Counts follow core/twitch-redemption-counts.js (365 days, refunds not counted, viewer id with login fallback),
 * the same rules as !redeems.
 *
 * Settings (no migration): tokes_channels.features_enabled.reward_commands = { on, off: [rewardId], names: { rewardId: name } }.
 * Per Twitch channel row, like every other channel bot switch, and the channel bot already parses features_enabled on every
 * chat line, so the switch costs no extra query. Off for every channel until the streamer switches it on (Studio Web, Commands).
 *
 * Reward list: the stream bot's allRewards (GET /channel_points/custom_rewards on the Stream bot grant, channel:manage:redemptions,
 * already granted), kept in memory per broadcaster (refreshed on page load, and every 30 minutes for channels with the switch on).
 * twitch_custom_rewards (EventSub add / update / remove) is only the fallback when the grant cannot be used: it often holds only
 * part of a channel's rewards. Deleted rewards drop out of the list, so their commands disappear; names are keyed by reward id,
 * so a renamed reward keeps a name the streamer set.
 *
 * Names: derived from the title (letters and digits only, lower case, at most 25), or the streamer's own (a-z 0-9 _, 1-25). A name
 * any other command of the channel uses (built-ins, ready-made, the streamer's own commands, chat editing words) stays with that
 * command; between rewards, a name the streamer typed wins over a derived one, then the earlier reward in Twitch's list.
 *
 *   deriveCommandName(title), cleanRewardTitle(title), NAME_RE
 *   rewardSettings(feats), cleanRewardSettings(raw)
 *   takenNames({ globals, overrides, custom }), buildRewardCommands({ rewards, settings, taken })
 *   rememberRewards / rememberedRewards / refreshRewards       the in-memory Helix list
 *   rewardCommandsFor({ db, channel, feats, rewards?, refresh? }) the channel's list (bot dispatch and the page)
 *   rewardReply(...), makeRewardCommandHandler({ forViewer, rewardTotal })
 *   createRewardCommandSync({ db, store, twitch, onChange })   the 30-minute refresh for channels with the switch on
 *
 * Tested in tests/reward-commands.test.js with fakes (no chat, no Twitch, no database).
 */
import { DEFAULT_KEYS } from './defaults.js';

export const NAME_RE = /^[a-z0-9_]{1,25}$/;
const REWARD_ID = /^[A-Za-z0-9-]{1,64}$/;
const LOGIN = /^[a-zA-Z0-9_]{1,25}$/;
// The chat editing words (services/certifried-bot/command-edit.js EDIT_WORDS; listed here so core does not import the bot).
export const EDIT_WORDS = Object.freeze(['addcmd', 'editcmd', 'delcmd', 'cmd']);
export const REWARD_COOLDOWN = 10;
export const MAX_AGE_MS = 35 * 60 * 1000;   // a Helix list older than this is refreshed in the background
const parse = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v) || {}; } catch { return {}; } };

/** "🍊: Koolaid Man" → "koolaidman": accents folded, everything but a-z and 0-9 dropped, at most 25. '' for emoji-only titles. */
export function deriveCommandName(title) {
    return String(title ?? '').normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 25);
}

/** The title as Twitch shows it, without control or bidi-override characters (emoji stay), at most 100 characters. */
export function cleanRewardTitle(title) {
    return String(title ?? '').replace(/[\p{Cc}‎‏‪-‮⁦-⁩]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
}

export function cleanRewardSettings(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const off = [...new Set((Array.isArray(r.off) ? r.off : []).map(String).filter((id) => REWARD_ID.test(id)))].slice(0, 200);
    const names = {};
    for (const [id, n] of Object.entries(r.names && typeof r.names === 'object' ? r.names : {}).slice(0, 200)) {
        const name = String(n ?? '').toLowerCase();
        if (REWARD_ID.test(id) && NAME_RE.test(name)) names[id] = name;
    }
    return { on: r.on === true, off, names };
}
/** The channel's reward command settings from its parsed features_enabled. */
export const rewardSettings = (feats) => cleanRewardSettings(parse(feats)?.reward_commands);

/** Every name a regular command of the channel answers to: name → who has it ("the ready-made command !uptime"). */
export function takenNames({ globals = [], overrides = [], custom = [] } = {}) {
    const taken = new Map();
    const put = (name, label) => { const n = String(name ?? '').toLowerCase().replace(/^!/, ''); if (n && !taken.has(n)) taken.set(n, label); };
    const kind = (key) => (DEFAULT_KEYS.has(key) ? 'the ready-made command' : 'the built-in command');
    for (const g of globals) {
        put(g.command_key, `${kind(g.command_key)} !${g.command_key}`);
        for (const a of (Array.isArray(parse(g.default_aliases)) ? parse(g.default_aliases) : [])) put(a, `${kind(g.command_key)} !${g.command_key}`);
    }
    for (const o of overrides) {
        if (o.custom_name) put(o.custom_name, `${kind(o.command_key)} !${String(o.custom_name).toLowerCase()}`);
        const al = parse(o.custom_aliases);
        for (const a of (Array.isArray(al) ? al : [])) put(a, `${kind(o.command_key)} !${o.custom_name || o.command_key}`);
    }
    for (const c of custom) put(c.command_name, `your command !${String(c.command_name).toLowerCase()}${Number(c.is_enabled) === 0 ? ' (switched off)' : ''}`);
    for (const w of EDIT_WORDS) put(w, `the chat editing command !${w}`);
    return taken;
}

/**
 * rewards: [{ id, title }] in Twitch's order. Returns { list, byName } where list has one entry per reward:
 *   { id, title, derived, name, custom, enabled, status: 'ok' | 'off' | 'empty' | 'taken', takenBy }
 * byName maps each working command name to its entry, taken is the regular commands' names (as given).
 */
export function buildRewardCommands({ rewards = [], settings = {}, taken = new Map() } = {}) {
    const s = cleanRewardSettings(settings);
    const off = new Set(s.off);
    const claimed = new Map(taken);
    const byName = new Map();
    const list = rewards.filter((r) => r && REWARD_ID.test(String(r.id))).map((r) => {
        const id = String(r.id), title = cleanRewardTitle(r.title), derived = deriveCommandName(r.title);
        const custom = s.names[id] || null;
        return { id, title, derived, name: custom || derived, custom: !!custom, enabled: !off.has(id), status: null, takenBy: null };
    });
    const claim = (e) => {
        if (!e.enabled) { e.status = 'off'; return; }
        if (!e.name) { e.status = 'empty'; return; }
        if (claimed.has(e.name)) { e.status = 'taken'; e.takenBy = claimed.get(e.name); return; }
        claimed.set(e.name, `the reward "${e.title}"`);
        byName.set(e.name, e);
        e.status = 'ok';
    };
    for (const e of list) if (e.custom) claim(e);    // a name the streamer typed first
    for (const e of list) if (!e.custom) claim(e);
    return { list, byName, taken };
}

// ── the reward list from Twitch, in memory per broadcaster ──
const remembered = new Map();   // broadcasterId -> { at, rewards: [{ id, title }] }
export function rememberRewards(broadcasterId, rewards, at = Date.now()) {
    remembered.set(String(broadcasterId), { at, rewards: (rewards || []).map((r) => ({ id: String(r.id), title: String(r.title ?? '') })) });
}
export function rememberedRewards(broadcasterId) { return remembered.get(String(broadcasterId)) || null; }
export function forgetRewards(broadcasterId) { if (broadcasterId == null) remembered.clear(); else remembered.delete(String(broadcasterId)); }

/**
 * Read every custom reward of the channel through the stream bot (control/platform.js allRewards on the Stream bot grant) and
 * remember it. The grant must be the channel's own account. A list fetched in the last `minAgeMs` is reused unless force.
 * Returns { ok: true, rewards, fresh } or { ok: false, message }.
 */
export async function refreshRewards({ store, twitch, profileId, broadcasterId, force = false, minAgeMs = 60_000, now = Date.now() } = {}) {
    const bid = String(broadcasterId);
    const had = rememberedRewards(bid);
    if (!force && had && now - had.at < minAgeMs) return { ok: true, rewards: had.rewards, fresh: false };
    if (!twitch?.allRewards || !profileId) return { ok: false, message: 'CertiFried is still starting. The list below may be missing some rewards.' };
    try {
        const g = await store.getTwitchGrant(profileId);
        if (!g) return { ok: false, message: 'Connect Twitch for the stream bot on Connections to list all of your rewards.' };
        if (g.status !== 'active') return { ok: false, message: 'Reconnect Twitch on Connections: Twitch stopped accepting the old sign-in.' };
        if (String(g.twitch_user_id) !== bid) return { ok: false, message: 'The stream bot\'s Twitch grant is for another account. Reconnect Twitch as this channel.' };
        const rewards = (await twitch.allRewards(profileId)).map((r) => ({ id: String(r.id), title: String(r.title ?? '') }));
        rememberRewards(bid, rewards, now);
        return { ok: true, rewards, fresh: true };
    } catch (err) {
        if (err?.code === 'missing_scope') return { ok: false, message: 'Reconnect Twitch on Connections (Re-approve) so CertiFried can list your rewards.' };
        return { ok: false, message: `Twitch did not list the rewards just now: ${String(err?.message || 'no answer').slice(0, 160)}` };
    }
}

/**
 * The channel's reward commands, or null when it is not a Twitch channel or the switch is off.
 * channel: { id (tokes row), platform, channel_id }. rewards: a list already read (the page); otherwise the remembered Helix list,
 * else twitch_custom_rewards. refresh(): called (not awaited) when the remembered list is missing or old.
 */
export async function rewardCommandsFor({ db, channel, feats, rewards = null, refresh = null, force = false, now = Date.now() } = {}) {
    if (!channel || channel.platform !== 'twitch') return null;
    const settings = rewardSettings(feats);
    if (!settings.on && !force) return null;
    const bid = String(channel.channel_id);
    let list = rewards;
    let source = rewards ? 'twitch' : null;
    if (!list) {
        const had = rememberedRewards(bid);
        if (had) { list = had.rewards; source = 'twitch'; }
        if ((!had || now - had.at > MAX_AGE_MS) && typeof refresh === 'function') Promise.resolve().then(refresh).catch(() => {});
    }
    if (!list) {
        const [rows] = await db.execute('SELECT reward_id, title FROM twitch_custom_rewards WHERE broadcaster_id = ? ORDER BY created_at, reward_id', [bid]);
        list = rows.map((r) => ({ id: String(r.reward_id), title: r.title ?? '' }));
        source = 'saved';
    }
    const [globals] = await db.execute('SELECT command_key, default_aliases FROM tokes_global_command_config WHERE is_enabled = 1');
    const [overrides] = await db.execute('SELECT command_key, custom_name, custom_aliases FROM tokes_channel_commands WHERE channel_id = ?', [channel.id]);
    const [custom] = await db.execute('SELECT command_name, is_enabled FROM tokes_custom_commands WHERE channel_id = ?', [channel.id]);
    return { ...buildRewardCommands({ rewards: list, settings, taken: takenNames({ globals, overrides, custom }) }), settings, source };
}

/** The command a typed name reaches, as getCommand returns it, or null. */
export function rewardCommandFrom(built, cmdLower, handler) {
    const e = built?.byName?.get(String(cmdLower || '').toLowerCase());
    if (!e) return null;
    return { key: `reward:${e.id}`, handler, response: null, cooldown: REWARD_COOLDOWN, modOnly: false, broadcasterOnly: false, isCustom: false,
        isReward: true, reward: { id: e.id, title: e.title, name: e.name }, options: null };
}

const cleanName = (s) => String(s ?? '').replace(/^[@/.\s]+/, '').trim();

/** "Pip has redeemed Jazz 12 times (340 in total)." / "… once …" / "Pip has not redeemed Jazz yet (340 in total)." */
export function rewardReply({ name, title, count, total }) {
    const n = Number(count) || 0;
    const t = `(${Number(total) || 0} in total)`;
    const who = cleanName(name) || 'You';
    return (n ? `${who} has redeemed ${title} ${n === 1 ? 'once' : `${n} times`} ${t}.` : `${who} has not redeemed ${title} yet ${t}.`).slice(0, 500);
}

/**
 * The chat handler (command-handler ctx; ctx.commandConfig.reward from rewardCommandFrom).
 * deps.forViewer(broadcasterId, { userId, login }, { rewardId, days, limit }) and deps.rewardTotal(broadcasterId, rewardId, { days })
 * are core/twitch-redemption-counts.js.
 */
export function makeRewardCommandHandler(deps) {
    return async function rewardCommand(ctx) {
        const reward = ctx.commandConfig?.reward;
        if (!reward || ctx.platform !== 'twitch') return undefined;
        const bid = String(ctx.channelId);
        const typed = String(ctx.args?.[0] || '').trim().replace(/^@+/, '').replace(/^[/.]+/, '');
        const self = String(ctx.username || '').replace(/^@/, '');
        let who, name;
        if (typed && LOGIN.test(typed) && typed.toLowerCase() !== self.toLowerCase()) {
            who = { userId: null, login: typed.toLowerCase() };
            name = typed;
        } else {
            who = { userId: ctx.userId ? String(ctx.userId) : null, login: LOGIN.test(self) ? self.toLowerCase() : null };
            name = ctx.username;
        }
        try {
            const [rows, total] = await Promise.all([
                deps.forViewer(bid, who, { rewardId: reward.id, days: 365, limit: 1 }),
                deps.rewardTotal(bid, reward.id, { days: 365 }),
            ]);
            return ctx.reply(rewardReply({ name, title: reward.title, count: rows?.[0]?.count, total }));
        } catch {
            return ctx.reply('CertiFried could not read the redemptions just now. Try again in a minute.');
        }
    };
}

/**
 * Every 30 minutes: refresh the Helix list of each Twitch channel with the switch on (the first run a minute after start).
 * onChange(channelRowId) is told when a list changed, so the channel bot drops its 2-minute cache.
 */
export function createRewardCommandSync({ db, store, twitch, onChange = null, logger = null, everyMs = 30 * 60 * 1000, firstMs = 60_000 } = {}) {
    let timer = null, first = null, running = false;
    const sig = (l) => (l || []).map((r) => `${r.id}=${r.title}`).join('\n');
    async function runOnce() {
        if (running || !twitch?.allRewards) return 0;
        running = true;
        let n = 0;
        try {
            const [rows] = await db.execute("SELECT id, channel_id, features_enabled FROM tokes_channels WHERE platform = 'twitch' AND is_enabled = 1 AND features_enabled LIKE '%reward_commands%'");
            for (const row of rows) {
                if (!rewardSettings(row.features_enabled).on) continue;
                try {
                    const [p] = await store.profilesForChannel('twitch', String(row.channel_id));
                    if (!p?.profileId) continue;
                    const before = sig(rememberedRewards(row.channel_id)?.rewards);
                    const r = await refreshRewards({ store, twitch, profileId: p.profileId, broadcasterId: row.channel_id, force: true });
                    if (r.ok) { n++; if (sig(r.rewards) !== before) onChange?.(Number(row.id)); }
                } catch (err) { logger?.warn?.(`[RewardCommands] refresh failed: ${err?.message}`, { channelRow: row.id }); }
            }
        } catch (err) {
            logger?.warn?.(`[RewardCommands] sync failed: ${err?.message}`);
        } finally { running = false; }
        return n;
    }
    return {
        runOnce,
        start() {
            if (timer) return;
            first = setTimeout(() => { runOnce().catch(() => {}); }, firstMs);
            timer = setInterval(() => { runOnce().catch(() => {}); }, everyMs);
            first.unref?.(); timer.unref?.();
        },
        stop() { clearTimeout(first); clearInterval(timer); timer = null; first = null; },
    };
}

export default { deriveCommandName, cleanRewardTitle, cleanRewardSettings, rewardSettings, takenNames, buildRewardCommands, rewardCommandsFor, rewardCommandFrom,
    rewardReply, makeRewardCommandHandler, refreshRewards, rememberRewards, rememberedRewards, forgetRewards, createRewardCommandSync, NAME_RE, EDIT_WORDS };
