/**
 * Edit any message the bot posted, from the dashboard (Messages page).
 *
 * Everything here is plain logic with its Discord and database access passed in, so tests/bot-message-editor.test.js
 * runs it with fakes:
 *
 *   parseMessageLink / resolveMessageLink    a pasted https://discord.com/channels/<server>/<channel>/<message> link
 *   validateEdit / sanitizeEmbed             the text and embeds the editor sends, held to Discord's limits
 *   LIVE_SOURCES / classifyMessages          which messages the bot keeps rewriting itself (read-only here)
 *   describeMessage                          one message as the page shows it (preview, flags, why it is locked)
 *   loadMessage / listChannelMessages / editBotMessage   the three actions, all scoped to ONE server's own bot
 *   createEditLimiter                        the edit rate limit
 *   explainDiscordError                      Discord's error as a plain sentence
 *
 * The bot a server uses may be a custom bot (guild_bot_mapping -> custom_bots). The dashboard process reaches it through
 * the bot bridge's REST client (core/bot-bridge/consumer.js), so `guild.client` here IS that server's bot and
 * `guild.client.user.id` is the only author id a message may have. A message from another bot, a person or a webhook
 * is refused, even when its link is valid.
 */
import logger from '../utils/logger.js';
import { PAGES } from './manage-nav.js';

/* ----------------------------------------------------------------------------------------------- Discord limits */

export const LIMITS = Object.freeze({
    content: 2000,
    embeds: 10,
    title: 256,
    description: 4096,
    fields: 25,
    fieldName: 256,
    fieldValue: 1024,
    footer: 2048,
    author: 256,
    total: 6000,
    url: 2048,
});

const SNOWFLAKE = /^\d{17,20}$/;
export const isSnowflake = (v) => SNOWFLAKE.test(String(v ?? ''));

/* ----------------------------------------------------------------------------------------------- message links */

// discord.com, canary.discord.com, ptb.discord.com and the old discordapp.com host
const LINK = /^https?:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/channels\/(\d{17,20}|@me)\/(\d{17,20})\/(\d{17,20})\/?(?:[?#]\S*)?$/i;

/** { guildId, channelId, messageId } from a message link (angle brackets and surrounding spaces are fine), else null. */
export function parseMessageLink(text) {
    let s = String(text ?? '').trim();
    if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim();
    const m = s.match(LINK);
    if (!m || m[1] === '@me') return null;
    return { guildId: m[1], channelId: m[2], messageId: m[3] };
}

/** A pasted link for THIS server: { ok, channelId, messageId } or { ok: false, error } in plain words. */
export function resolveMessageLink(text, guildId) {
    if (!String(text ?? '').trim()) return { ok: false, error: 'Paste a message link first.' };
    const p = parseMessageLink(text);
    if (!p) return { ok: false, error: 'That is not a Discord message link. Right-click the message in Discord, choose Copy Message Link and paste it here.' };
    if (p.guildId !== String(guildId)) return { ok: false, error: 'That link is for a different server. Only messages in this server can be edited here.' };
    return { ok: true, channelId: p.channelId, messageId: p.messageId };
}

/* ----------------------------------------------------------------------------------------------- embed validation */

const HTTP_URL = /^https?:\/\/[^\s]+$/i;
const ATTACHMENT_URL = /^attachment:\/\/([^\s/\\]+)$/i;

const str = (v) => (typeof v === 'string' ? v : '');
const present = (v) => str(v).trim() !== '';

function urlProblem(value, { attachments = null } = {}) {
    const v = str(value).trim();
    if (!v) return null;
    if (v.length > LIMITS.url) return `a link can be at most ${LIMITS.url} characters`;
    if (HTTP_URL.test(v)) return null;
    const a = v.match(ATTACHMENT_URL);
    if (a && attachments && attachments.includes(a[1])) return null;
    if (a) return 'it points at an attachment this message does not have';
    return 'links must start with http:// or https://';
}

/** Colour as the integer Discord wants: an int 0..16777215, a #rrggbb string, or null. NaN when it is something else. */
export function colourToInt(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number') return Number.isInteger(value) && value >= 0 && value <= 0xFFFFFF ? value : NaN;
    const m = String(value).trim().match(/^#?([0-9a-f]{6})$/i);
    return m ? parseInt(m[1], 16) : NaN;
}

/** The characters Discord counts toward the 6000 limit for one embed. */
export function embedLength(e) {
    if (!e) return 0;
    let n = str(e.title).length + str(e.description).length + str(e.footer?.text).length + str(e.author?.name).length;
    for (const f of e.fields || []) n += str(f?.name).length + str(f?.value).length;
    return n;
}

/**
 * One embed from the editor (or from Discord) as the clean object Discord accepts, plus what is wrong with it.
 * Only the fields an admin can edit are kept; proxy urls, sizes and the embed type are dropped.
 * @returns {{ embed: object, errors: string[] }}
 */
export function sanitizeEmbed(raw, { label = 'Embed', attachments = null } = {}) {
    const errors = [];
    const r = raw && typeof raw === 'object' ? raw : {};
    const out = {};
    const text = (key, value, max, what) => {
        if (!present(value)) return;
        if (str(value).length > max) errors.push(`${label}: the ${what} can be at most ${max} characters (it has ${str(value).length}).`);
        out[key] = str(value);
    };
    text('title', r.title, LIMITS.title, 'title');
    text('description', r.description, LIMITS.description, 'description');

    if (present(r.url)) {
        const p = urlProblem(r.url);
        if (p) errors.push(`${label}: the title link is not valid, ${p}.`);
        else out.url = str(r.url).trim();
    }

    const c = colourToInt(r.color ?? r.colour);
    if (Number.isNaN(c)) errors.push(`${label}: the colour must be a hex code such as #5865f2.`);
    else if (c !== null) out.color = c;

    if (present(r.timestamp)) {
        const t = new Date(r.timestamp);
        if (Number.isNaN(t.getTime())) errors.push(`${label}: the timestamp is not a valid date.`);
        else out.timestamp = t.toISOString();
    }

    const media = (key, value, what) => {
        const u = typeof value === 'string' ? value : value?.url;
        if (!present(u)) return;
        const p = urlProblem(u, { attachments });
        if (p) errors.push(`${label}: the ${what} link is not valid, ${p}.`);
        else out[key] = { url: str(u).trim() };
    };
    media('image', r.image, 'image');
    media('thumbnail', r.thumbnail, 'thumbnail');

    const a = r.author && typeof r.author === 'object' ? r.author : null;
    if (a && (present(a.name) || present(a.icon_url) || present(a.iconUrl) || present(a.url))) {
        if (!present(a.name)) errors.push(`${label}: the author needs a name when it has a link or icon.`);
        else {
            if (str(a.name).length > LIMITS.author) errors.push(`${label}: the author name can be at most ${LIMITS.author} characters (it has ${str(a.name).length}).`);
            const au = { name: str(a.name) };
            for (const [key, value, what] of [['url', a.url, 'author link'], ['icon_url', a.icon_url ?? a.iconUrl, 'author icon']]) {
                if (!present(value)) continue;
                const p = urlProblem(value, { attachments: key === 'icon_url' ? attachments : null });
                if (p) errors.push(`${label}: the ${what} is not valid, ${p}.`);
                else au[key] = str(value).trim();
            }
            out.author = au;
        }
    }

    const f = r.footer && typeof r.footer === 'object' ? r.footer : null;
    if (f && (present(f.text) || present(f.icon_url) || present(f.iconUrl))) {
        if (!present(f.text)) errors.push(`${label}: the footer needs text when it has an icon.`);
        else {
            if (str(f.text).length > LIMITS.footer) errors.push(`${label}: the footer can be at most ${LIMITS.footer} characters (it has ${str(f.text).length}).`);
            const fo = { text: str(f.text) };
            const icon = f.icon_url ?? f.iconUrl;
            if (present(icon)) {
                const p = urlProblem(icon, { attachments });
                if (p) errors.push(`${label}: the footer icon is not valid, ${p}.`);
                else fo.icon_url = str(icon).trim();
            }
            out.footer = fo;
        }
    }

    const fields = Array.isArray(r.fields) ? r.fields : [];
    const keep = [];
    fields.forEach((fld, i) => {
        if (!fld || typeof fld !== 'object' || (!present(fld.name) && !present(fld.value))) return;   // a blank row is dropped
        const where = `${label}, field ${i + 1}`;
        if (!present(fld.name) || !present(fld.value)) { errors.push(`${where}: a field needs both a name and a value.`); return; }
        if (str(fld.name).length > LIMITS.fieldName) errors.push(`${where}: the name can be at most ${LIMITS.fieldName} characters (it has ${str(fld.name).length}).`);
        if (str(fld.value).length > LIMITS.fieldValue) errors.push(`${where}: the value can be at most ${LIMITS.fieldValue} characters (it has ${str(fld.value).length}).`);
        keep.push({ name: str(fld.name), value: str(fld.value), inline: fld.inline === true || fld.inline === 'true' || fld.inline === 1 });
    });
    if (keep.length > LIMITS.fields) errors.push(`${label}: an embed can have at most ${LIMITS.fields} fields (it has ${keep.length}).`);
    if (keep.length) out.fields = keep;

    if (!Object.keys(out).some(k => k !== 'color' && k !== 'timestamp') && !errors.length) {
        errors.push(`${label} is empty. Add some text or an image, or remove it.`);
    }
    return { embed: out, errors };
}

/**
 * Check what the editor sent: the message text and its embeds.
 * @param {{ content?: string, embeds?: object[] }} input
 * @param {{ attachmentNames?: string[], keepsOtherContent?: boolean }} ctx  keepsOtherContent: the message keeps an
 *        attachment or buttons, so it may end up with no text and no embed.
 * @returns {{ ok: true, content: string, embeds: object[] } | { ok: false, errors: string[] }}
 */
export function validateEdit(input, { attachmentNames = [], keepsOtherContent = false } = {}) {
    const errors = [];
    const b = input && typeof input === 'object' ? input : {};
    const content = b.content === undefined || b.content === null ? '' : b.content;
    if (typeof content !== 'string') return { ok: false, errors: ['The message text must be text.'] };
    if (content.length > LIMITS.content) errors.push(`The message text can be at most ${LIMITS.content} characters (it has ${content.length}).`);

    const rawEmbeds = b.embeds === undefined || b.embeds === null ? [] : b.embeds;
    if (!Array.isArray(rawEmbeds)) return { ok: false, errors: ['The embeds must be a list.'] };
    if (rawEmbeds.length > LIMITS.embeds) errors.push(`A message can have at most ${LIMITS.embeds} embeds (it has ${rawEmbeds.length}).`);

    const embeds = [];
    let total = 0;
    rawEmbeds.slice(0, LIMITS.embeds + 1).forEach((raw, i) => {
        const { embed, errors: e } = sanitizeEmbed(raw, { label: `Embed ${i + 1}`, attachments: attachmentNames });
        errors.push(...e);
        total += embedLength(embed);
        embeds.push(embed);
    });
    if (total > LIMITS.total) errors.push(`All the embed text together can be at most ${LIMITS.total} characters (it has ${total}).`);

    if (!errors.length && !content.trim() && !embeds.length && !keepsOtherContent) {
        errors.push('A message needs some text, an embed or an attachment. Leave something in it.');
    }
    return errors.length ? { ok: false, errors } : { ok: true, content, embeds };
}

/* ----------------------------------------------------------------------------------------------- live messages */

/*
 * Messages the bot rewrites itself, found by the message id each feature stores (every row below was read from the
 * code: the feature calls .edit() on, or deletes and re-posts, the message whose id it keeps). Editing one here
 * would be overwritten the next time it refreshes, or would break the buttons that depend on its settings, so the page
 * shows it read-only with the reason and a link to the page that controls it.
 *
 *   kind 'live'      read-only
 *   kind 'advisory'  editable, with a note (the saved copy on another page would overwrite the change)
 *
 * table.col is read for rows of THIS server only (guildCol). `page` is a /manage page key (core/manage-nav.js) or null.
 */
const src = (key, label, how, page, table, col, extra = {}) => Object.freeze({ key, label, how, page, table, col, guildCol: 'guild_id', kind: 'live', ...extra });

export const LIVE_SOURCES = Object.freeze([
    // streams
    src('live-alert', 'Live stream alert', 'The bot rewrites it while the stream is live and when it ends.', 'announcements', 'live_announcements', 'message_id'),
    src('team-board', 'Stream team live board', 'The bot refreshes it as team members go live and offline.', 'teams', 'twitch_teams', 'live_board_message_id'),
    src('twitch-schedule', 'Twitch schedule post', 'The bot updates it when a streamer\'s schedule changes.', 'twitch-schedules', 'twitch_schedule_sync_config', 'last_message_id'),
    // community
    src('poll', 'Poll', 'The bot updates its votes and result.', 'polls', 'polls', 'message_id'),
    src('giveaway', 'Giveaway', 'The bot updates its entries and picks the winners on it.', 'giveaways', 'giveaways', 'message_id'),
    src('giveaway-panel', 'Giveaway panel', 'The bot rebuilds it when a giveaway starts or ends.', 'giveaways', 'giveaway_panels', 'message_id'),
    src('reaction-role', 'Reaction role panel', 'The bot builds it from the panel\'s settings, and its buttons depend on them.', 'reaction-roles', 'reaction_role_panels', 'message_id'),
    src('ticket-panel', 'Ticket panel', 'The bot builds it from the ticket settings.', 'tickets', 'ticket_panels', 'panel_message_id'),
    src('ticket-config-panel', 'Ticket panel', 'The bot builds it from the ticket settings.', 'tickets', 'ticket_config', 'panel_message_id'),
    src('sticky', 'Sticky message', 'The bot deletes and re-posts it each time someone writes in the channel.', 'sticky', 'sticky_messages', 'last_message_id'),
    src('starboard', 'Starboard post', 'The bot updates its star count.', 'starboard', 'starboard_messages', 'starboard_message_id'),
    src('suggestion', 'Suggestion', 'The bot updates its votes and status.', 'suggestions', 'suggestions', 'message_id'),
    src('suggestion-review', 'Suggestion review card', 'The bot updates it when staff decide.', 'suggestions', 'suggestions', 'review_message_id'),
    src('event-schedule', 'Event schedule post', 'The bot edits it as the schedule changes.', 'event-schedule', 'event_schedule_posts', 'last_message_id'),
    src('schedule', 'Schedule post', 'The bot edits it as the schedule changes.', 'schedule', 'schedule_linked_channels', 'message_id'),
    src('holiday', 'Holiday countdown', 'The bot rewrites it every day.', 'holidays', 'holiday_countdown_pins', 'message_id'),
    src('fourtwenty', '4:20 panel', 'The bot refreshes it.', 'holidays', 'fourtwenty_panels', 'message_id'),
    src('steam-panel', 'Steam library panel', 'The bot updates it as the library changes.', 'steam-library', 'steam_library_config', 'panel_message_id'),
    src('steam-night', 'Game night', 'The bot updates its sign-ups.', 'steam-library', 'steam_game_nights', 'message_id'),
    src('music-panel', 'Music player panel', 'The bot rewrites it as tracks change.', 'music', 'music_panels', 'message_id'),
    src('theater-panel', 'Cinema panel', 'The bot updates it during a watch session.', null, 'theater_panels', 'message_id'),
    src('cinema-panel', 'Cinema panel', 'The bot updates it during a watch session.', null, 'cinema_state', 'panel_message_id'),
    src('community-goal', 'Community goal', 'The bot updates its progress.', null, 'community_goals', 'message_id'),
    src('todo', 'To-do list', 'The bot rewrites it when items change.', 'todo', 'todo_lists', 'message_id'),
    src('form-panel', 'Form panel', 'The bot builds it from the form\'s settings.', 'forms', 'form_panels', 'message_id'),
    src('colour-picker', 'Colour picker panel', 'The bot builds its menu from the colour settings.', null, 'colour_picker_config', 'message_id'),
    src('verify-gate', 'Verification message', 'The bot builds it from the verification settings.', 'verification', 'verify_config', 'gate_message_id'),
    src('orientation', 'Orientation panel', 'The bot builds it from the orientation settings.', null, 'orientation_config', 'message_id'),
    src('staff-contact', 'Staff contact panel', 'The bot builds it from the staff contact settings.', null, 'staff_contact_config', 'contact_message_id'),
    src('birthday-card', 'Birthday card', 'The bot adds signatures to it.', 'birthday', 'birthday_cards', 'posted_message_id'),
    src('birthday-signing', 'Birthday card', 'The bot adds signatures to it.', 'birthday', 'birthday_cards', 'signing_message_id'),
    // review cards: the buttons act on the stored decision, and the bot edits the card once someone acts
    src('join-review', 'Join application card', 'The bot edits it when staff decide.', 'join-requests', 'join_gate_applications', 'review_message_id'),
    src('link-review', 'Link review card', 'The bot edits it when staff decide.', 'link-filter', 'link_policy_decisions', 'review_message_id'),
    src('commission-review', 'Commission review card', 'The bot edits it when staff decide.', 'commission-filter', 'commission_spam_decisions', 'review_message_id'),
    src('dm-spam-review', 'Scam report card', 'The bot edits it when staff decide.', 'network-intel', 'dm_spam_reports', 'review_message_id'),
    src('ban-request', 'Ban request', 'The bot edits it when a moderator decides.', 'moderation', 'ban_requests', 'message_id'),
    src('raid-card', 'Raid card', 'The bot edits it as the raid is handled.', 'advanced-protection', 'raid_waves', 'card_message_id'),
    // games and member-to-member
    src('trade', 'Trade', 'The bot updates it as the trade moves along.', 'trading', 'trades', 'message_id'),
    src('heist', 'Heist', 'The bot updates it as the heist runs.', null, 'heists', 'message_id'),
    src('tournament', 'Tournament', 'The bot updates it as the bracket moves.', null, 'tournaments', 'message_id'),
    src('digimon-spawn', 'Digimon spawn', 'The bot updates it when it is caught.', 'digimon', 'digimon_spawns', 'message_id'),
    src('digimon-trade', 'Digimon trade', 'The bot updates it as the trade moves along.', 'digimon', 'digimon_trades', 'message_id'),
    src('critter-boss', 'Critters boss', 'The bot updates it during the fight.', 'owo', 'critter_boss', 'message_id'),
    src('critter-duel', 'Critters duel', 'The bot updates it during the duel.', 'owo', 'critter_duels', 'message_id'),
    src('critter-encounter', 'Critter encounter', 'The bot updates it when it is caught.', 'owo', 'gat_encounters', 'message_id'),
    src('cat-spawn', 'Cat spawn', 'The bot updates it when it is caught.', null, 'catbot_channels', 'cat_message_id'),
    src('pvp-board', 'RPG battle board', 'The bot rewrites it every turn.', 'rpg', 'dnd_pvp_matches', 'board_message_id'),
    src('lfg', 'Looking-for-group post', 'The bot updates it as people join.', null, 'lfg_posts', 'message_id'),
    src('sprite-tracker', 'Sprite tracker post', 'The bot updates it as the tracker data changes.', null, 'epic_sprite_discord_embeds', 'message_id'),
    // posted from a page that keeps its own copy: editable, with a note
    src('custom-embed', 'Custom embed', 'It is the posted copy of a saved embed. Change it on Custom embeds too, or the next "Update Discord message" there puts the saved version back.', 'custom-embeds', 'custom_embeds', 'message_id', { kind: 'advisory' }),
    src('announcement-post', 'Announcement', 'It was posted from the Announce page, which can edit it again from its own copy and would replace changes made here.', 'announce', 'announcement_posts', 'message_id', { kind: 'advisory' }),
]);

/** Page keys the table above links to must exist in the manage navigation: checked by the test. */
export const LIVE_SOURCE_PAGES = [...new Set(LIVE_SOURCES.map(s => s.page).filter(Boolean))];

/** The title the manage navigation gives a page ("Custom embeds"), for the link text. */
export const pageTitleFor = (page) => PAGES.find(p => p.page === page)?.title || null;

let _query = null;
async function defaultQuery(sql, params) {
    if (!_query) {
        const { default: pool } = await import('../utils/db.js');
        _query = (s, p) => pool.query(s, p);
    }
    const [rows] = await _query(sql, params);
    return rows;
}

/**
 * Which of these messages (of one server) a feature rewrites by itself.
 * @param {string} guildId
 * @param {string[]} messageIds
 * @param {{ query?: (sql: string, params: any[]) => Promise<object[]>, sources?: typeof LIVE_SOURCES }} [deps]
 * @returns {Promise<Map<string, { key, label, how, page, kind }>>} message id -> why it is held back. A feature
 *          whose table cannot be read is left out (the message then shows as editable).
 */
export async function classifyMessages(guildId, messageIds, { query = defaultQuery, sources = LIVE_SOURCES } = {}) {
    const ids = [...new Set((messageIds || []).map(String).filter(isSnowflake))].slice(0, 200);
    const found = new Map();
    if (!ids.length) return found;
    await Promise.all(sources.map(async (s) => {
        try {
            const rows = await query(`SELECT \`${s.col}\` AS mid FROM \`${s.table}\` WHERE \`${s.guildCol}\` = ? AND \`${s.col}\` IN (?)`, [String(guildId), ids]);
            for (const r of rows || []) {
                const id = String(r.mid);
                // a message in two tables: a live one wins over an advisory one
                const had = found.get(id);
                if (!had || (had.kind === 'advisory' && s.kind === 'live')) {
                    found.set(id, { key: s.key, label: s.label, how: s.how, page: s.page, pageTitle: pageTitleFor(s.page), kind: s.kind });
                }
            }
        } catch (err) {
            logger.debug(`[bot-message-editor] ${s.table}.${s.col} not read: ${err.message}`);
        }
    }));
    return found;
}

/* ----------------------------------------------------------------------------------------------- one message as shown */

// Default, Reply, and the replies to a slash command or a context menu: all authored by the bot like any message.
const EDITABLE_TYPES = new Set([0, 19, 20, 23]);

function hasFlag(msg, name) {
    try {
        const f = msg.flags;
        if (!f) return false;
        if (typeof f.has === 'function') return !!f.has(name);
        return false;
    } catch { return false; }
}

const richEmbeds = (msg) => (msg.embeds || []).filter(e => {
    const t = e?.data?.type ?? e?.type;
    return !t || t === 'rich';
});
const embedJson = (e) => (typeof e?.toJSON === 'function' ? e.toJSON() : { ...(e?.data || e) });

function attachmentList(msg) {
    const out = [];
    const list = msg.attachments;
    if (list && typeof list.forEach === 'function') {
        list.forEach((a) => out.push({ name: String(a.name || 'file'), url: a.url || null, contentType: a.contentType || null, size: Number(a.size) || 0 }));
    }
    return out;
}

/** The first line of text worth showing in a list: the message text, else an embed's title or description. */
export function previewOf(msg, max = 140) {
    const clip = (s) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > max ? t.slice(0, max - 1) + '…' : t; };
    if (String(msg.content || '').trim()) return clip(msg.content);
    for (const e of richEmbeds(msg)) {
        const j = embedJson(e);
        const t = j.title || j.description || j.author?.name || j.fields?.[0]?.name;
        if (t) return clip(t);
    }
    if (attachmentList(msg).length) return 'An attachment';
    if ((msg.components || []).length) return 'Buttons or a menu';
    return 'No text';
}

/**
 * Why a message cannot (or should not) be edited here, or null. kind: 'locked' (nothing the bot can do),
 * 'live' (the bot rewrites it itself) or 'advisory' (editable, with a note).
 */
function lockFor(msg, { own, live }) {
    if (!own) {
        return msg.webhookId
            ? { kind: 'locked', label: 'Posted by a webhook', how: 'This message was posted through a webhook, and the bot cannot edit those.', page: null }
            : { kind: 'locked', label: 'Not posted by the bot', how: 'Only messages this server\'s bot posted can be edited here.', page: null };
    }
    if (hasFlag(msg, 'IsComponentsV2')) {
        return { kind: 'locked', label: 'New component layout', how: 'This message uses Discord\'s newer layout components, which the editor cannot change yet.', page: null };
    }
    if (msg.type !== undefined && msg.type !== null && !EDITABLE_TYPES.has(Number(msg.type))) {
        return { kind: 'locked', label: 'System message', how: 'Discord creates this kind of message itself, and it cannot be edited.', page: null };
    }
    if (live) return { kind: live.kind, key: live.key, label: live.label, how: live.how, page: live.page, pageTitle: live.pageTitle || null };
    return null;
}

/**
 * One message the way the page lists it.
 * @param {object} msg a discord.js Message
 * @param {{ guildId: string, live?: Map<string, object>, botId?: string }} ctx
 */
export function describeMessage(msg, { guildId, live = null, botId = null } = {}) {
    const attachments = attachmentList(msg);
    const embeds = richEmbeds(msg);
    const own = !botId || msg.author?.id === botId;
    const channelId = String(msg.channelId ?? msg.channel?.id ?? '');
    const lock = lockFor(msg, { own, live: live?.get?.(String(msg.id)) });
    return {
        id: String(msg.id),
        channelId,
        url: `https://discord.com/channels/${guildId}/${channelId}/${msg.id}`,
        createdAt: msg.createdTimestamp ? new Date(msg.createdTimestamp).toISOString() : null,
        editedAt: msg.editedTimestamp ? new Date(msg.editedTimestamp).toISOString() : null,
        preview: previewOf(msg),
        embedCount: embeds.length,
        attachmentCount: attachments.length,
        componentCount: (msg.components || []).length,
        editable: !lock || lock.kind === 'advisory',
        lock,
    };
}

/** Discord's embed JSON reduced to the editable fields (what sanitizeEmbed would keep). */
function cleanForEditor(j) {
    const { embed } = sanitizeEmbed(j, { label: 'Embed', attachments: null });
    // sanitizeEmbed refuses attachment:// links it cannot match; the editor view keeps every link as Discord has it
    const url = (v) => (typeof v === 'string' ? v : v?.url);
    if (url(j.image)) embed.image = { url: url(j.image) };
    if (url(j.thumbnail)) embed.thumbnail = { url: url(j.thumbnail) };
    if (j.author?.name) embed.author = { name: String(j.author.name), ...(j.author.url ? { url: j.author.url } : {}), ...(j.author.icon_url ? { icon_url: j.author.icon_url } : {}) };
    if (j.footer?.text) embed.footer = { text: String(j.footer.text), ...(j.footer.icon_url ? { icon_url: j.footer.icon_url } : {}) };
    if (j.color !== undefined && j.color !== null) embed.color = j.color;
    return embed;
}

/** Full detail for the editor: the text, the editable (rich) embeds and what stays untouched. */
export function editorView(msg, { guildId, live = null, botId = null } = {}) {
    const base = describeMessage(msg, { guildId, live, botId });
    return {
        ...base,
        content: String(msg.content || ''),
        embeds: richEmbeds(msg).map(e => cleanForEditor(embedJson(e))),
        attachments: attachmentList(msg).map(a => ({ name: a.name, contentType: a.contentType })),
        keeps: { attachments: base.attachmentCount, components: base.componentCount, otherEmbeds: (msg.embeds || []).length - richEmbeds(msg).length },
    };
}

/* ----------------------------------------------------------------------------------------------- Discord errors */

/** Discord's error as a sentence an admin can act on. */
export function explainDiscordError(err) {
    const code = Number(err?.code);
    const status = Number(err?.status ?? err?.httpStatus);
    if (code === 10008) return 'That message no longer exists on Discord.';
    if (code === 10003) return 'That channel no longer exists.';
    if (code === 50001 || code === 50013) return 'The bot cannot see or edit messages in that channel. Check its channel permissions.';
    if (code === 50005) return 'Discord does not let the bot edit a message another account posted.';
    if (code === 30046) return 'Discord limits how often messages older than an hour can be edited. Wait a while and try again.';
    if (code === 50035) return `Discord rejected the edit: ${String(err.message || 'the content was not valid').replace(/\s+/g, ' ').slice(0, 300)}`;
    if (status === 429 || err?.name === 'RateLimitError') {
        const ms = Number(err?.timeToReset ?? err?.retryAfter ?? 0);
        const s = Math.ceil(ms > 1000 ? ms / 1000 : ms);
        return s > 0 ? `Discord is limiting edits right now. Try again in ${s} second${s === 1 ? '' : 's'}.` : 'Discord is limiting edits right now. Try again in a moment.';
    }
    if (status >= 500) return 'Discord had a problem handling the edit. Try again in a moment.';
    return `Discord did not accept the edit${err?.message ? ` (${String(err.message).replace(/\s+/g, ' ').slice(0, 200)})` : ''}.`;
}

/* ----------------------------------------------------------------------------------------------- rate limit */

/**
 * The dashboard's own limit on top of Discord's: at most `max` edits per user and server in `windowMs`, and `gapMs`
 * between two edits of the same message.
 */
export function createEditLimiter({ max = 20, windowMs = 60_000, gapMs = 2000, now = () => Date.now() } = {}) {
    const byUser = new Map();      // `${guild}:${user}` -> [timestamps]
    const byMessage = new Map();   // `${guild}:${message}` -> last timestamp
    return {
        /** Count one edit. { ok: true } or { ok: false, retryAfterMs, reason }. */
        take(guildId, userId, messageId) {
            const t = now();
            const uk = `${guildId}:${userId}`;
            const recent = (byUser.get(uk) || []).filter(x => t - x < windowMs);
            const mk = `${guildId}:${messageId}`;
            const last = byMessage.get(mk);
            if (last !== undefined && t - last < gapMs) {
                byUser.set(uk, recent);
                return { ok: false, retryAfterMs: gapMs - (t - last), reason: 'That message was only just edited. Wait a moment before editing it again.' };
            }
            if (recent.length >= max) {
                byUser.set(uk, recent);
                return { ok: false, retryAfterMs: windowMs - (t - recent[0]), reason: `You can make ${max} edits a minute. Wait a moment and try again.` };
            }
            recent.push(t);
            byUser.set(uk, recent);
            byMessage.set(mk, t);
            if (byMessage.size > 5000) for (const [k, v] of byMessage) { if (t - v > windowMs) byMessage.delete(k); }
            if (byUser.size > 5000) for (const [k, v] of byUser) { if (!v.some(x => t - x < windowMs)) byUser.delete(k); }
            return { ok: true };
        },
    };
}

/* ----------------------------------------------------------------------------------------------- the three actions */

const fail = (status, error, extra = {}) => ({ ok: false, status, error, ...extra });

/** The channel when it belongs to this server: guild channels first, then threads (guild.channels does not hold those). */
async function findChannel(guild, channelId) {
    let ch = guild.channels?.cache?.get?.(channelId) || null;
    if (!ch) ch = await guild.client.channels.fetch(channelId).catch(() => null);
    if (!ch) return null;
    if (String(ch.guildId ?? ch.guild?.id) !== String(guild.id)) return null;
    return ch;
}

/**
 * Fetch a message of this server and make sure it is the server's own bot's.
 * @returns {Promise<{ ok: true, message, channel, botId } | { ok: false, status, error }>}
 */
export async function loadMessage({ guild, channelId, messageId, requireOwn = true }) {
    if (!isSnowflake(channelId) || !isSnowflake(messageId)) return fail(400, 'That is not a valid message.');
    const client = guild?.client;
    const botId = client?.user?.id;
    if (!client || !botId) return fail(503, 'The bot cannot be reached right now. Try again in a moment.');
    const channel = await findChannel(guild, channelId);
    if (!channel) return fail(404, 'That channel is not in this server, or the bot cannot see it.');
    if (typeof channel.isTextBased === 'function' && !channel.isTextBased()) return fail(400, 'That channel does not hold messages.');
    let message;
    try {
        message = await channel.messages.fetch(messageId);
    } catch (err) {
        return fail(404, Number(err?.code) === 10008 ? 'That message no longer exists on Discord.' : explainDiscordError(err));
    }
    if (!message) return fail(404, 'That message no longer exists on Discord.');
    if (requireOwn && message.author?.id !== botId) {
        const who = message.webhookId ? 'posted through a webhook' : 'posted by someone else';
        return fail(403, `That message was ${who}, not by this server's bot, so it cannot be edited here.`);
    }
    return { ok: true, message, channel, botId };
}

/**
 * The bot's own recent messages in one channel, newest first. Discord returns 100 messages of anyone at a time, so
 * `next` (the oldest id looked at) continues the search; null when the channel has no older messages.
 */
export async function listChannelMessages({ guild, channelId, before = null, classify = classifyMessages }) {
    if (!isSnowflake(channelId)) return fail(400, 'That is not a valid channel.');
    if (before !== null && before !== undefined && before !== '' && !isSnowflake(before)) return fail(400, 'That is not a valid place to continue from.');
    const client = guild?.client;
    const botId = client?.user?.id;
    if (!botId) return fail(503, 'The bot cannot be reached right now. Try again in a moment.');
    const channel = await findChannel(guild, channelId);
    if (!channel) return fail(404, 'That channel is not in this server, or the bot cannot see it.');
    if (typeof channel.isTextBased === 'function' && !channel.isTextBased()) return fail(400, 'That channel does not hold messages.');
    let batch;
    try {
        batch = await channel.messages.fetch(before ? { limit: 100, before: String(before) } : { limit: 100 });
    } catch (err) {
        return fail(502, explainDiscordError(err));
    }
    const all = [...batch.values()];
    const mine = all.filter(m => m.author?.id === botId);
    const live = await classify(guild.id, mine.map(m => m.id));
    const oldest = all.length ? all.reduce((a, m) => (BigInt(m.id) < BigInt(a) ? m.id : a), all[0].id) : null;
    return {
        ok: true,
        items: mine.map(m => describeMessage(m, { guildId: guild.id, live, botId })),
        next: all.length >= 100 ? String(oldest) : null,
        looked: all.length,
    };
}

/** One message for the editor (the server's own bot's only), with whatever locks it. */
export async function loadEditorView({ guild, channelId, messageId, classify = classifyMessages }) {
    const loaded = await loadMessage({ guild, channelId, messageId });
    if (!loaded.ok) return loaded;
    const live = await classify(guild.id, [loaded.message.id]);
    return { ok: true, view: editorView(loaded.message, { guildId: guild.id, live, botId: loaded.botId }) };
}

/**
 * Save an edit: checks the message, its lock, the limits and the rate limit, then edits on Discord.
 * Mentions never ping: Discord does not re-notify people a message already mentioned, and allowedMentions
 * with nothing to parse stops anyone new from being pinged.
 * @returns {Promise<{ ok: true, status: 200, message: object, changed: { text: boolean, embeds: boolean } } | { ok: false, status, error, errors?, retryAfterMs? }>}
 */
export async function editBotMessage({ guild, channelId, messageId, input, userId, limiter, classify = classifyMessages }) {
    const loaded = await loadMessage({ guild, channelId, messageId });
    if (!loaded.ok) return loaded;
    const { message, botId } = loaded;
    const live = await classify(guild.id, [message.id]);
    const view = editorView(message, { guildId: guild.id, live, botId });
    if (!view.editable) {
        return fail(409, view.lock?.how || 'This message cannot be edited here.', { lock: view.lock });
    }
    const check = validateEdit(input, {
        attachmentNames: view.attachments.map(a => a.name),
        keepsOtherContent: view.keeps.attachments > 0 || view.keeps.components > 0,
    });
    if (!check.ok) return fail(400, check.errors[0], { errors: check.errors });
    if (limiter) {
        const taken = limiter.take(guild.id, userId, message.id);
        if (!taken.ok) return fail(429, taken.reason, { retryAfterMs: taken.retryAfterMs });
    }
    try {
        // No `attachments` and no `components`: Discord keeps what the message has.
        await message.edit({ content: check.content, embeds: check.embeds, allowedMentions: { parse: [], users: [], roles: [], repliedUser: false } });
    } catch (err) {
        logger.warn(`[bot-message-editor] edit of ${message.id} in guild ${guild.id} failed: ${err?.message}`);
        return fail(Number(err?.status) === 429 ? 429 : 502, explainDiscordError(err));
    }
    return {
        ok: true,
        status: 200,
        message: { id: String(message.id), channelId: String(message.channelId ?? channelId) },
        changed: {
            text: check.content !== view.content,
            // both sides through the same cleaning, so key order and Discord's extra fields do not count as a change
            embeds: JSON.stringify(check.embeds) !== JSON.stringify(view.embeds.map(e => sanitizeEmbed(e, { attachments: view.attachments.map(a => a.name) }).embed)),
        },
    };
}
