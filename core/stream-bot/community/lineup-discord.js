/*
 * The line-up from Discord: members join, leave and check their spot in the channel where a profile's line-up panel is
 * posted (./lineup-panel.js), by typing `!join [note]`, `!leave` or `!pos` there, or with the panel's Join, Leave and
 * My spot buttons. Entries are platform 'discord' (./lineup.js); the actions are games.lineup.discord (./games.js), so the
 * rules and the serialised read-modify-write are the chat's own (the profile's promise chain and the store's row lock
 * across processes): a Discord join and a chat join at the same moment cannot lose each other. "Already in line", "not
 * in line" and "closed" are answered from a plain read, without the lock.
 *
 *   createLineupDiscord({ panels, games, ttlMs, missTtlMs, cooldownMs, now, logger })
 *     → { onMessage(message), onButton(interaction), onModal(interaction), panelsIn(channelId, { fresh }), forget(channelIds) }
 *     onMessage → { handled, … }: handled = the message is a line-up command in a channel with a line-up panel (status
 *       anything but gone) of this server, so events/messageCreate.js stops there (no prefix command, no custom command
 *       sees it). Only the bot that posted the panel answers (one reply, whichever of our bots are in the server); bots
 *       and webhooks are never handled. The reply goes in that channel, names are markdown-escaped, it mentions nobody
 *       (only the reply to the member), and nothing is deleted. A note that looks like a secret (core/secret-scan-logic.js)
 *       is refused; the secret scanner removes the message where it runs.
 *     onButton / onModal: the panel is found by the message the button is on, never by an id from the client; the row's
 *       server, channel, message and bot must all match the interaction. Join opens the note form at once when the
 *       streamer asks for a note ("Ask for a note when joining", from cached settings: no database read before the
 *       form when the panel and the setting are cached), else joins. Open or closed is checked when it is sent.
 *       Replies are ephemeral.
 *     A member gets one typed command or button per profile every cooldownMs (10 s): a typed repeat is ignored without a
 *     reply, a button repeat gets an ephemeral "slow down". The note form is the Join's own second step and is not counted.
 *   handleDiscordLineupMessage(message) → handled (events/messageCreate.js), handleLineupButton / handleLineupModal
 *     (interactions/handlerRegistry.js): the process-wide instance. It runs in the bot process and the custom-bot workers,
 *     where the stream bot box is not built: it makes its own games.js over the stream bot store (the same database
 *     path), lazily on the first line-up command, and never throws.
 *   servePanelSchedules(panel) / notifyPanel(pid)
 *     A change made here schedules the panel edit in the process whose panel is started (the dashboard): locally when
 *     this process serves one (community/index.js registers it), and through the cache bus (core/cache-bus.js) for the
 *     others. Without the bus, the panel's minute check picks the change up.
 *
 * Panel rows are cached per channel: 30 s when the channel has panels, 5 s when it has none; a panel posted, moved or
 * removed (lineup-panel.js panelChannelsChanged, cache bus) drops the channel at once; a button on a message the cache
 * does not know reads the rows again. Tested in tests/stream-bot-lineup-discord.test.js (DB-free, fake Discord objects).
 */
import { ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, escapeMarkdown } from 'discord.js';
import { PANEL_BUTTONS, onPanelChannelsChanged } from './lineup-panel.js';
import { cleanDisplayName, NOTE_MAX } from './lineup.js';
import { containsSecret } from '../../secret-scan-logic.js';
import { registerInvalidator, publishInvalidate } from '../../cache-bus.js';

const COMMAND_RE = /^!(join|leave|pos)(?:\s+([\s\S]*))?$/i;
const QUICK_RE = /^\s*!(?:join|leave|pos)(?:\s|$)/i;
const EPHEMERAL = 64;
const CACHE_MAX = 5000;
const REPLY_MAX = 1900;
const SETTINGS_FRESH_MS = 15_000;
const NONE = Object.freeze({ parse: [] });
export const LINEUP_DISCORD_TEXT = Object.freeze({
    notPanel: 'This is not a line-up panel any more.',
    failed: 'The line-up could not be reached. Try again in a minute.',
    gone: 'This line-up no longer exists.',
    closed: 'The line-up is closed right now.',
    slowDown: 'Slow down: try again in a few seconds.',
    secret: 'That note looks like a password or a token, so it was not saved. Leave it out.',
});
export const PANEL_SCHEDULE_BUS = 'core/stream-bot/community/lineup-panel.js#schedule';

/** True when a message starts with !join, !leave or !pos (followed by a space or nothing). */
export const isLineupCommand = (content) => QUICK_RE.test(String(content ?? ''));

/** A member as the line-up keeps them: id, username, server display name (cleaned; the username when it cannot be shown). */
export function memberOf(member, user) {
    const username = String(user?.username || '');
    const display = member?.displayName || member?.nick || user?.globalName || username;
    return { id: String(user?.id ?? ''), login: username.toLowerCase(), name: cleanDisplayName(display, username) };
}

const esc = (s) => escapeMarkdown(String(s ?? ''), { maskedLink: true });
/** The reply for a games.lineup.discord result. `typed`: the member typed the command (else a button or the form). */
export function replyFor(kind, r, name, { typed = false } = {}) {
    const n = esc(name);
    switch (r?.result) {
        case 'joined': return `${n} joined the line-up at #${r.spot}.`;
        case 'updated': return `${n}, your note is saved. You are #${r.spot}.`;
        case 'already': return `${n}, you are #${r.spot} in the line-up.`;
        case 'playing': return `${n}, you are playing now.`;
        case 'pos': return `${n}, you are #${r.spot} of ${r.total}.`;
        case 'left': return `${n} left the line-up.`;
        case 'not_in': return kind === 'pos' ? `${n}, you are not in the line-up. Type !join or press Join to get in.` : `${n}, you are not in the line-up.`;
        case 'need_note': return typed ? `${n}, add a note to join, like this: !join YourGameName` : `${n}, press Join again and add a note.`;
        case 'full': return `The line-up is full (${r.cap}).`;
        case 'closed': return LINEUP_DISCORD_TEXT.closed;
        case 'bad_note': return r.error || 'That note cannot be used.';
        case 'secret': return LINEUP_DISCORD_TEXT.secret;
        case 'no_profile': return LINEUP_DISCORD_TEXT.gone;
        default: return null;
    }
}

function noteModal() {
    return new ModalBuilder()
        .setCustomId(PANEL_BUTTONS.modal)
        .setTitle('Join the line-up')
        .addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('note')
                .setLabel('Your note, such as your in-game name')
                .setStyle(TextInputStyle.Short)
                .setMinLength(1)
                .setMaxLength(NOTE_MAX)
                .setRequired(true),
        ));
}

export function createLineupDiscord({ panels, games, ttlMs = 30_000, missTtlMs = 5_000, cooldownMs = 10_000, now = () => Date.now(), logger = null } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[LineupDiscord] ${msg}`, meta); } catch { /* ignore */ } };
    const cache = new Map();     // channelId → { at, rows }
    const notes = new Map();     // profileId → { at, ask }: "Ask for a note when joining"
    const lastUse = new Map();   // `${profileId}:${userId}` → when their last command or button counted

    /** The panels (not gone) in a channel: cached ttlMs (missTtlMs when there are none); `fresh` reads them again. */
    async function panelsIn(channelId, { fresh = false } = {}) {
        const c = String(channelId ?? '');
        const hit = cache.get(c);
        if (!fresh && hit && now() - hit.at < (hit.rows.length ? ttlMs : missTtlMs)) return hit.rows;
        let rows = [];
        try {
            if (!panels.available || await panels.available()) rows = (await panels.inChannel(c)) || [];
        } catch (err) {
            log('warn', 'panels not readable', { channelId: c, error: err?.message });
            return [];
        }
        if (cache.size >= CACHE_MAX) cache.clear();
        cache.set(c, { at: now(), rows });
        for (const r of rows) if (!notes.has(r.profileId)) refreshNotes(r.profileId).catch(() => {});
        return rows;
    }
    function forget(channelIds) { for (const c of Array.isArray(channelIds) ? channelIds : [channelIds]) cache.delete(String(c)); }

    async function refreshNotes(pid) {
        const ask = (await games.settingsOf(pid))?.lineup?.requireNote === true;
        notes.set(pid, { at: now(), ask });
        if (notes.size > CACHE_MAX) notes.clear();
        return ask;
    }
    /** Whether Join asks for a note: the cached setting at once (refreshed in the background when old), else a read. */
    async function asksNote(pid) {
        const hit = notes.get(pid);
        if (hit) {
            if (now() - hit.at >= SETTINGS_FRESH_MS) refreshNotes(pid).catch(() => {});
            return hit.ask;
        }
        try { return await refreshNotes(pid); } catch { return false; }
    }

    /** True when this member may act now (and counts it); false within cooldownMs of their last one on this profile. */
    function take(pid, userId) {
        const k = `${pid}:${userId}`; const t = now();
        const prev = lastUse.get(k);
        if (prev !== undefined && t - prev >= 0 && t - prev < cooldownMs) return false;
        lastUse.set(k, t);
        if (lastUse.size > CACHE_MAX) for (const [key, at] of lastUse) if (t - at >= cooldownMs) lastUse.delete(key);
        return true;
    }

    const act = (kind, profile, member, note) => (kind === 'join' ? games.lineup.discord.join(profile, member, note)
        : kind === 'leave' ? games.lineup.discord.leave(profile, member) : games.lineup.discord.pos(profile, member));

    async function onMessage(message) {
        if (!message?.guild || message.author?.bot || message.webhookId || message.system) return { handled: false, why: 'not a member' };
        const m = COMMAND_RE.exec(String(message.content ?? '').trim());
        if (!m) return { handled: false, why: 'not a line-up command' };
        const channelId = String(message.channelId ?? message.channel?.id ?? '');
        const here = (await panelsIn(channelId)).filter((r) => r.status !== 'gone' && r.guildId === String(message.guild.id) && r.channelId === channelId);
        if (!here.length) return { handled: false, why: 'no line-up panel here' };
        const botId = String(message.client?.user?.id ?? '');
        const row = here.find((r) => botId && r.botUserId === botId);
        if (!row) return { handled: true, why: 'another bot of ours posted this panel' };
        const member = memberOf(message.member, message.author);
        if (!member.id) return { handled: true, why: 'no member' };
        if (!take(row.profileId, member.id)) return { handled: true, profileId: row.profileId, result: 'cooldown' };
        const kind = m[1].toLowerCase();
        const note = kind === 'join' ? (m[2] || '') : '';
        const r = kind === 'join' && containsSecret(note) ? { result: 'secret' } : await act(kind, { id: row.profileId }, member, note);
        const text = replyFor(kind, r, member.name, { typed: true });
        if (text) {
            try {
                await message.reply({ content: text.slice(0, REPLY_MAX), allowedMentions: { parse: [], repliedUser: true } });
            } catch (err) { log('warn', 'reply failed', { channelId, code: err?.code, error: err?.message }); }
        }
        return { handled: true, profileId: row.profileId, result: r?.result ?? null, reply: text };
    }

    /** The panel row this interaction's message is, checked against its server, channel, message and bot; else null. */
    async function panelFor(interaction) {
        const msgId = String(interaction?.message?.id ?? '');
        const ch = String(interaction?.channelId ?? '');
        const g = String(interaction?.guildId ?? '');
        const botId = String(interaction?.client?.user?.id ?? '');
        if (!msgId || !ch || !g || !botId) return null;
        const match = (rows) => rows.find((r) => r.messageId === msgId && r.channelId === ch && r.guildId === g && r.botUserId === botId) || null;
        return match(await panelsIn(ch)) || match(await panelsIn(ch, { fresh: true }));
    }
    const answer = (interaction, content) => {
        const text = String(content || LINEUP_DISCORD_TEXT.failed).slice(0, REPLY_MAX);
        return interaction.deferred || interaction.replied
            ? interaction.editReply({ content: text, allowedMentions: NONE })
            : interaction.reply({ content: text, flags: EPHEMERAL, allowedMentions: NONE });
    };

    async function onButton(interaction) {
        const kind = interaction?.customId === PANEL_BUTTONS.join ? 'join' : interaction?.customId === PANEL_BUTTONS.leave ? 'leave'
            : interaction?.customId === PANEL_BUTTONS.pos ? 'pos' : null;
        if (!kind) return false;
        try {
            const row = await panelFor(interaction);
            if (!row) { await answer(interaction, LINEUP_DISCORD_TEXT.notPanel); return true; }
            const member = memberOf(interaction.member, interaction.user);
            if (!take(row.profileId, member.id)) { await answer(interaction, LINEUP_DISCORD_TEXT.slowDown); return true; }
            if (kind === 'join' && await asksNote(row.profileId)) { await interaction.showModal(noteModal()); return true; }
            await interaction.deferReply({ flags: EPHEMERAL });
            const r = await act(kind, { id: row.profileId }, member, '');
            await answer(interaction, replyFor(kind, r, member.name));
        } catch (err) {
            log('warn', 'line-up button failed', { customId: interaction?.customId, guildId: interaction?.guildId, error: err?.message });
            try { await answer(interaction, LINEUP_DISCORD_TEXT.failed); } catch { /* the interaction expired */ }
        }
        return true;
    }

    async function onModal(interaction) {
        if (interaction?.customId !== PANEL_BUTTONS.modal) return false;
        try {
            const row = await panelFor(interaction);
            if (!row) { await answer(interaction, LINEUP_DISCORD_TEXT.notPanel); return true; }
            await interaction.deferReply({ flags: EPHEMERAL });
            let note = '';
            try { note = String(interaction.fields?.getTextInputValue?.('note') ?? ''); } catch { note = ''; }
            const member = memberOf(interaction.member, interaction.user);
            const r = containsSecret(note) ? { result: 'secret' } : await act('join', { id: row.profileId }, member, note);
            await answer(interaction, replyFor('join', r, member.name));
        } catch (err) {
            log('warn', 'line-up note form failed', { guildId: interaction?.guildId, error: err?.message });
            try { await answer(interaction, LINEUP_DISCORD_TEXT.failed); } catch { /* the interaction expired */ }
        }
        return true;
    }

    return { onMessage, onButton, onModal, panelsIn, forget, _state: { cache, notes, lastUse } };
}

// ─────────────────────────────────────────────────────────────── the panel edit, across processes

const localPanels = new Set();
/** This process runs panel `panel` (community/index.js): schedule its edits for changes made here and in other processes. */
export function servePanelSchedules(panel) {
    if (!panel || localPanels.has(panel)) return;
    localPanels.add(panel);
    registerInvalidator(PANEL_SCHEDULE_BUS, (pid) => panel.schedule(pid));
}
/** A line-up change made from Discord: the panel edit, wherever the panel runs. Never throws. */
export function notifyPanel(pid) {
    for (const p of localPanels) { try { p.schedule(pid); } catch { /* the minute check catches up */ } }
    try { publishInvalidate(PANEL_SCHEDULE_BUS, [Number(pid)]); } catch { /* the minute check catches up */ }
}

// ─────────────────────────────────────────────────────────────── the process-wide instance

let building = null;
let built = null;
let defaultLogger = null;
// A panel posted, moved or removed (here or, through the cache bus, in the dashboard): forget those channels.
onPanelChannelsChanged((ids) => { built?.forget(ids); });
function instance() {
    building ||= (async () => {
        const [{ default: pool }, { default: encryption }, { default: logger }, { createStore }, { createGames }, { createPanelStore }] = await Promise.all([
            import('../../../utils/db.js'), import('../../../utils/encryption.js'), import('../../../utils/logger.js'),
            import('../store.js'), import('./games.js'), import('./lineup-panel.js'),
        ]);
        defaultLogger = logger;
        const store = createStore({ db: pool, encryption });
        const games = createGames({ store, logger, timers: false, onLineupChange: notifyPanel });
        built = createLineupDiscord({ panels: createPanelStore({ db: pool, prefix: store.prefix || 'stream_bot_' }), games, logger });
        return built;
    })().catch((err) => { building = null; throw err; });
    return building;
}
const warn = (msg, err) => { try { defaultLogger?.warn?.(`[LineupDiscord] ${msg}`, { error: err?.message }); } catch { /* ignore */ } };

/** events/messageCreate.js: true when the message was a line-up command in a panel's channel (nothing else may run it). */
export async function handleDiscordLineupMessage(message) {
    if (!isLineupCommand(message?.content)) return false;
    try { return (await (await instance()).onMessage(message)).handled === true; } catch (err) { warn('message failed', err); return false; }
}
/** interactions/handlerRegistry.js: the panel's buttons. */
export async function handleLineupButton(interaction) {
    try { return await (await instance()).onButton(interaction); } catch (err) {
        warn('button failed', err);
        try { if (!interaction.deferred && !interaction.replied) await interaction.reply({ content: LINEUP_DISCORD_TEXT.failed, flags: EPHEMERAL }); } catch { /* expired */ }
        return true;
    }
}
/** interactions/handlerRegistry.js: the note form. */
export async function handleLineupModal(interaction) {
    try { return await (await instance()).onModal(interaction); } catch (err) {
        warn('note form failed', err);
        try { if (!interaction.deferred && !interaction.replied) await interaction.reply({ content: LINEUP_DISCORD_TEXT.failed, flags: EPHEMERAL }); } catch { /* expired */ }
        return true;
    }
}

export default { createLineupDiscord, isLineupCommand, memberOf, replyFor, handleDiscordLineupMessage, handleLineupButton, handleLineupModal, servePanelSchedules, notifyPanel, PANEL_SCHEDULE_BUS };
