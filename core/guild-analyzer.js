/*
 * Guild analyzer — read-only deep scan of a server's history.
 *
 * Why this exists: Discord will not tell us what another bot does. `GET /applications/{id}
 * /guild/{id}/commands` requires that application's own token, and there is no endpoint that
 * lists a foreign bot's commands, config or stored data. The *only* evidence available is what
 * a bot has posted and what users typed to make it post. So we index exactly that.
 *
 * Everything here is REST GET. It never posts, edits, deletes or reacts, which makes it safe to
 * run against a live production guild while the gateway is connected.
 *
 * Output, per bot:
 *   • which channels it speaks in, how often, first and last seen
 *   • the distinct *shapes* of message it sends ("templates" — ids, numbers, mentions and URLs
 *     masked out so `Level 5!` and `Level 12!` collapse into one)
 *   • the user messages that immediately preceded each template (its likely triggers)
 *
 * A template that no feature of ours explains is the thing that stops a retirement. That is the
 * point: it catches the bot quietly doing something in a channel nobody remembered configuring.
 */
import { createHash } from 'node:crypto';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { jobBoard } from './job-progress.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { channelList, channelName, isHiddenChannel } from './hidden-channels.js';

/** Messages per REST page. Discord's maximum. */
const PAGE = 100;
/** Ceiling on distinct templates kept per bot. Hitting it blocks retirement rather than hiding. */
const MAX_TEMPLATES_PER_BOT = 400;
/** Length of the bot_id columns (migration 578). A webhook has no id of its own here: "wh:" and its name, 83 at most. */
const BOT_ID_MAX = 100;
/** A bot message is attributed to a human message at most this long before it. */
const TRIGGER_WINDOW_MS = 30_000;
/** How far back to look for that human message within the walk. */
const TRIGGER_LOOKAHEAD = 6;
/** Channels scanned at once. Kept low: discord.js queues per-route, but history is heavy. */
const CHANNEL_CONCURRENCY = 3;

const DEPTHS = {
    quick: { maxPerChannel: 1_000, sinceDays: null },
    standard: { maxPerChannel: null, sinceDays: 90 },
    deep: { maxPerChannel: null, sinceDays: null },
};

// ── Templating ───────────────────────────────────────────────────────────────

const MASKS = [
    [/<a?:\w+:\d+>/g, '{emoji}'],
    [/<@!?\d+>/g, '{user}'],
    [/<@&\d+>/g, '{role}'],
    [/<#\d+>/g, '{channel}'],
    [/<t:\d+(?::[tTdDfFR])?>/g, '{time}'],
    [/https?:\/\/\S+/g, '{url}'],
    [/\b\d[\d,._]*\b/g, '{n}'],
];

/** Component types that hold other components. */
const CONTAINER_TYPES = new Set([1 /* action row */, 9 /* section */, 17 /* container */]);

/**
 * Recursively flatten a message's component tree into the text it renders and the controls it
 * offers. Handles both the raw REST shape and discord.js's wrapper classes.
 *
 * @returns {{text: string[], labels: string[]}}
 */
export function walkComponents(components, out = { text: [], labels: [] }, depth = 0) {
    if (depth > 6) return out; // Discord nests 3 deep; this is just a cycle guard.

    for (const node of components ?? []) {
        const c = node?.data ?? node ?? {};
        const type = node?.type ?? c.type;

        if (typeof c.content === 'string' && c.content) out.text.push(c.content); // text display
        const label = c.label ?? c.placeholder ?? c.custom_id ?? c.customId;
        if (label && (type === 2 || type === 3 || (type >= 5 && type <= 8))) out.labels.push(String(label));
        if (type === 12) out.labels.push('media');
        if (type === 13) out.labels.push('file');

        const accessory = node?.accessory ?? c.accessory;
        if (accessory) walkComponents([accessory], out, depth + 1);

        const kids = node?.components ?? c.components;
        if (CONTAINER_TYPES.has(type) || Array.isArray(kids)) walkComponents(kids, out, depth + 1);
    }
    return out;
}

/**
 * The marks of a shape ("embed:", "ui:", "attachment", and the sign between its parts) say what KIND of part
 * follows, and the classifier reads them. Text a bot was made to repeat must not be able to write them: a
 * message that says "embed:member banned" is words, not an embed.
 */
const unjoined = (s) => String(s).replace(/⟡/g, '·');
const asText = (s) => unjoined(s).replace(/^\s*(?=(?:embed|ui):|attachment\s*$)/i, '"');

/**
 * Reduce a message to its shape. Two messages with the same shape came from the same code path
 * in the originating bot, which is what we actually want to enumerate.
 */
export function templateOf(msg) {
    const parts = [];

    if (msg.content) parts.push(asText(msg.content));

    for (const e of msg.embeds ?? []) {
        const bits = [e.title, e.author?.name, e.description?.slice(0, 120)].filter(Boolean).map(unjoined);
        // Field *names* are structural; their values are data.
        const fields = (e.fields ?? []).map(f => f.name).filter(Boolean).map(unjoined);
        if (bits.length || fields.length) parts.push(`embed:${[...bits, ...fields].join('|')}`);
    }

    // Components V2 (containers/sections/text displays). A CV2 message carries its entire text in
    // `components[].content` with EMPTY `content` and EMPTY `embeds` — so a walk that only reads
    // button labels sees a blank message and the bot looks silent. That is not hypothetical: it
    // hid an entire feed bot's output — 95 posts — from the first scan that met one.
    const { text: uiText, labels } = walkComponents(msg.components ?? []);
    if (uiText.length) parts.push(asText(uiText.join('\n')));
    if (labels.length) parts.push(`ui:${labels.join('|')}`);

    if (!parts.length && (msg.attachments?.size || msg.attachments?.length)) parts.push('attachment');

    let text = parts.join(' ⟡ ');
    for (const [re, to] of MASKS) text = text.replace(re, to);
    return text.replace(/\s+/g, ' ').trim().slice(0, 400);
}

export const hash16 = (s) => createHash('sha1').update(s).digest('hex').slice(0, 16);

/**
 * Word prefixes. Not every bot uses punctuation.
 *
 * Dank Memer is `pls meme`, OwO is `owo hunt`, Tatsu is `t!rank`. The old pattern required the
 * message to START with punctuation or to be a single bare word, so every one of these was thrown
 * away — which is why a Dank Memer meme reached the retirement gate with no idea what produced it.
 * Anchored to a known list rather than "any two words", because "hey there" is not a command.
 */
const WORD_PREFIXES = /^(pls|please|owo|uwo|tatsu|t!|m!|d!|p!|k!|s!|w!|r!|rpg|mudae)\b/i;

/**
 * A human message is only interesting as a trigger if it looks like a command: a punctuation
 * prefix, a known word prefix, a mention, or a single short token. Long prose that happens to
 * precede a bot post is noise.
 *
 * Two tokens are kept for word-prefixed commands (`pls meme`, not `pls`) because the prefix alone
 * names the bot, not the behaviour — and the behaviour is the whole point of recording this.
 */
export function triggerOf(content) {
    const t = String(content || '').trim();
    if (!t || t.length > 60) return null;
    if (/^[!?$.\-+>~%&*]\S/.test(t)) return t.split(/\s+/)[0].slice(0, 32);
    if (WORD_PREFIXES.test(t)) return t.split(/\s+/).slice(0, 2).join(' ').slice(0, 32).toLowerCase();
    if (/^<@!?\d+>/.test(t)) return '{mention}';
    if (/^\d{1,15}$/.test(t)) return '{number}';
    if (/^\w{1,20}$/.test(t)) return t.toLowerCase();
    return null;
}

// ── Scan lifecycle ───────────────────────────────────────────────────────────

/** In-process handles so a second click cannot start a second scan of the same guild. */
const running = new Map(); // guildId -> { scanId, cancel: boolean, capped: Set<botId> (told about the template cap) }

export function isScanning(guildId) {
    return running.has(guildId);
}

/** The same across processes (core/job-progress.js): one scan per server at a time, and every process can tell that one is on. */
const scans = jobBoard('server-scan');
const claims = new Map(); // guildId -> the claim of a scan in this process

/** Is a scan of this server running, in whichever process? */
export async function scanRunning(guildId) {
    return !!(await scans.status(guildId))?.running;
}

async function release(guildId) {
    const job = claims.get(guildId);
    claims.delete(guildId);
    if (job) await scans.finish(guildId, job);
}

/** Do `begin` as the only scan of this server. The walk it starts gives the claim back when it ends. */
async function claimed(guildId, begin) {
    const job = await scans.start(guildId);
    if (!job) throw new Error('a scan is already running for this server');
    claims.set(guildId, job);
    try {
        return await begin();
    } catch (err) {
        await release(guildId);
        throw err;
    }
}

/** Channels we can actually read history from. Anything else is reported, never silently skipped. */
export function scannableChannels(guild) {
    const me = guild.members.me;
    const usable = [];
    const skipped = [];

    for (const ch of guild.channels.cache.values()) {
        const textLike = ch.type === ChannelType.GuildText
            || ch.type === ChannelType.GuildAnnouncement
            || ch.isThread?.();
        if (!textLike) continue;

        const perms = ch.permissionsFor(me);
        if (perms?.has(PermissionFlagsBits.ViewChannel) && perms.has(PermissionFlagsBits.ReadMessageHistory)) {
            usable.push(ch);
        } else {
            skipped.push({ id: ch.id, name: channelName(ch), hidden: isHiddenChannel(ch), why: 'cannot read history' });
        }
    }
    return { usable, skipped };
}

/**
 * Begin a scan. Returns as soon as the row exists; the walk continues in the background so the
 * dashboard can poll `getScan()` for progress. A crash mid-walk leaves the scan resumable.
 */
export const startScan = (guild, options) => claimed(guild.id, () => beginScan(guild, options));

async function beginScan(guild, { depth = 'deep', startedBy = null } = {}) {
    if (!DEPTHS[depth]) throw new Error(`unknown depth "${depth}"`);
    if (running.has(guild.id)) throw new Error('a scan is already running for this server');

    const { usable, skipped } = scannableChannels(guild);
    if (skipped.length) {
        logger.warn(`[Analyzer] ${guild.id}: ${skipped.length} channel(s) unreadable, excluded from scan: ${channelList(skipped)}`);
    }

    const [res] = await pool.execute(
        'INSERT INTO guild_scans (guild_id, status, depth, started_by, channels_total) VALUES (?, ?, ?, ?, ?)',
        [guild.id, 'running', depth, startedBy, usable.length]);
    const scanId = res.insertId;

    for (const ch of usable) {
        await pool.execute(
            `INSERT INTO guild_scan_channels (scan_id, channel_id, channel_name) VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE channel_name = VALUES(channel_name)`,
            [scanId, ch.id, ch.name?.slice(0, 120) ?? null]);
    }

    running.set(guild.id, { scanId, cancel: false, capped: new Set() });
    // Deliberately not awaited: the HTTP request that started this must return immediately.
    walk(guild, scanId).catch(err => logger.error(`[Analyzer] scan ${scanId} crashed: ${err.stack}`));

    return { scanId, channels: usable.length, skipped };
}

/** Resume a scan that a restart interrupted. Picks each channel up at its stored cursor. */
export const resumeScan = (guild, scanId) => claimed(guild.id, () => beginResume(guild, scanId));

async function beginResume(guild, scanId) {
    if (running.has(guild.id)) throw new Error('a scan is already running for this server');
    const scan = await getScan(scanId);
    if (!scan || scan.guild_id !== guild.id) throw new Error('no such scan for this server');
    if (scan.status === 'complete') throw new Error('that scan already finished');

    await pool.execute("UPDATE guild_scans SET status = 'running', error = NULL WHERE id = ?", [scanId]);
    running.set(guild.id, { scanId, cancel: false, capped: new Set() });
    walk(guild, scanId).catch(err => logger.error(`[Analyzer] resume ${scanId} crashed: ${err.stack}`));
    return { scanId };
}

/** The scan may be in another process: it finds its row cancelled after the page it is on, and stops. */
export async function cancelScan(guildId) {
    const [res] = await pool.execute("UPDATE guild_scans SET status = 'cancelled', finished_at = NOW() WHERE guild_id = ? AND status = 'running'", [guildId]);
    return res.affectedRows > 0;
}

// ── The walk ─────────────────────────────────────────────────────────────────

async function walk(guild, scanId) {
    const handle = running.get(guild.id);
    try {
        const scan = await getScan(scanId);
        const limits = DEPTHS[scan.depth];
        const since = limits.sinceDays ? Date.now() - limits.sinceDays * 86_400_000 : null;

        const [pending] = await pool.execute(
            'SELECT * FROM guild_scan_channels WHERE scan_id = ? AND complete = 0', [scanId]);

        // Simple worker pool: CHANNEL_CONCURRENCY channels in flight at once.
        const queue = [...pending];
        const workers = Array.from({ length: Math.min(CHANNEL_CONCURRENCY, queue.length || 1) }, async () => {
            while (queue.length) {
                if (handle?.cancel) return;
                const row = queue.shift();
                const channel = guild.channels.cache.get(row.channel_id);
                if (!channel) {
                    await pool.execute(
                        "UPDATE guild_scan_channels SET complete = 1, error = 'channel gone' WHERE scan_id = ? AND channel_id = ?",
                        [scanId, row.channel_id]);
                    continue;
                }
                try {
                    await walkChannel(scanId, guild, channel, row, limits, since, handle);
                } catch (err) {
                    logger.warn(`[Analyzer] #${channel.name}: ${err.message}`);
                    await pool.execute(
                        'UPDATE guild_scan_channels SET complete = 1, error = ? WHERE scan_id = ? AND channel_id = ?',
                        [String(err.message).slice(0, 255), scanId, row.channel_id]);
                }
                await pool.execute(
                    'UPDATE guild_scans SET channels_done = channels_done + 1, heartbeat_at = NOW() WHERE id = ?', [scanId]);
            }
        });
        await Promise.all(workers);

        if (handle?.cancel) {
            await pool.execute("UPDATE guild_scans SET status = 'cancelled', finished_at = NOW() WHERE id = ?", [scanId]);
        } else {
            await markPresence(scanId, guild);
            await pool.execute("UPDATE guild_scans SET status = 'complete', finished_at = NOW() WHERE id = ?", [scanId]);
            logger.info(`[Analyzer] scan ${scanId} of ${guild.name} complete`);
            // A profile read before this scan is older than what the page now shows beside it.
            try {
                const { refreshAfterScan } = await import('./takeover-profile.js');
                const did = await refreshAfterScan(guild);
                if (did === 'read again') logger.info(`[Analyzer] ${guild.name}: the profile was older than scan ${scanId} and was read again`);
            } catch (err) {
                logger.warn(`[Analyzer] ${guild.name}: the profile could not be read again after scan ${scanId}; the page says it is older than the scan: ${err.message}`);
            }
        }
    } catch (err) {
        await pool.execute("UPDATE guild_scans SET status = 'failed', finished_at = NOW(), error = ? WHERE id = ?",
            // silent: the scan's own error is thrown just below; this only records it.
            [String(err.message).slice(0, 500), scanId]).catch(() => {});
        throw err;
    } finally {
        running.delete(guild.id);
        await release(guild.id);
    }
}

/**
 * Page a single channel newest→oldest.
 *
 * Direction matters for trigger attribution: because we walk backwards in time, the human
 * message that *caused* a bot message appears LATER in our iteration, not earlier. So for each
 * bot message we look forward in the array for the first human message within TRIGGER_WINDOW_MS.
 */
async function walkChannel(scanId, guild, channel, row, limits, since, handle) {
    const bots = new Map();      // botId -> aggregate
    const templates = new Map(); // `${botId}:${hash}` -> aggregate

    let before = row.oldest_id || undefined;
    let scanned = row.messages_scanned || 0;
    let carry = [];  // tail of the previous page, so triggers survive page boundaries

    for (;;) {
        if (handle?.cancel) break;

        const page = await channel.messages.fetch({ limit: PAGE, ...(before ? { before } : {}) });
        if (!page.size) break;

        const msgs = [...page.values()]; // newest → oldest
        const window = [...carry, ...msgs];

        for (let i = 0; i < msgs.length; i++) {
            const msg = msgs[i];
            if (since && msg.createdTimestamp < since) { before = null; break; }

            if (!msg.author?.bot && !msg.webhookId) continue;

            const isWebhook = !!msg.webhookId && !msg.interaction;
            const id = isWebhook ? `wh:${msg.author.username}`.slice(0, BOT_ID_MAX) : msg.author.id;

            const agg = bots.get(id) ?? {
                id, name: msg.author.username?.slice(0, 120) ?? id,
                kind: isWebhook ? 'webhook' : 'bot',
                messages: 0, first: msg.createdTimestamp, last: msg.createdTimestamp,
                channels: new Set(),
            };
            agg.messages++;
            agg.first = Math.min(agg.first, msg.createdTimestamp);
            agg.last = Math.max(agg.last, msg.createdTimestamp);
            agg.channels.add(channel.id);
            bots.set(id, agg);

            const shape = templateOf(msg);
            if (!shape) continue;
            const key = `${id}:${hash16(shape)}`;
            const t = templates.get(key)
                ?? { botId: id, hash: hash16(shape), sample: shape, count: 0, triggers: new Set(), channels: new Map() };
            t.count++;

            // WHERE each shape was posted, per shape — not per bot.
            //
            // The column has always existed and was never written, which quietly capped what the
            // audit could work out. A server that splits its logs across six channels — voice in
            // one, roles in another, deletions in a third — is doing something we can reproduce
            // exactly, but only if we know which of its messages went where. Bot-level channel lists
            // cannot answer that: they say "Dyno posted in all six".
            t.channels.set(channel.id, (t.channels.get(channel.id) ?? 0) + 1);

            // Slash commands name their own trigger. Otherwise, look forward (= earlier in time).
            if (msg.interaction?.commandName) {
                t.triggers.add(`/${msg.interaction.commandName}`);
            } else {
                const start = carry.length + i + 1;
                for (let j = start; j < Math.min(start + TRIGGER_LOOKAHEAD, window.length); j++) {
                    const cand = window[j];
                    if (!cand || cand.author?.bot || cand.webhookId) continue;
                    if (msg.createdTimestamp - cand.createdTimestamp > TRIGGER_WINDOW_MS) break;
                    const trig = triggerOf(cand.content);
                    if (trig) t.triggers.add(trig);
                    break;
                }
            }
            templates.set(key, t);
        }

        scanned += msgs.length;
        const oldest = msgs[msgs.length - 1];
        if (before === null) break;                      // hit the `since` cutoff
        before = oldest.id;
        carry = msgs.slice(-TRIGGER_LOOKAHEAD);

        await pool.execute(
            'UPDATE guild_scan_channels SET messages_scanned = ?, oldest_id = ? WHERE scan_id = ? AND channel_id = ?',
            [scanned, before, scanId, channel.id]);
        const [still] = await pool.execute(
            "UPDATE guild_scans SET messages_scanned = messages_scanned + ?, heartbeat_at = NOW() WHERE id = ? AND status = 'running'",
            [msgs.length, scanId]);
        if (!still.affectedRows) handle.cancel = true;   // cancelScan, in this process or another

        if (page.size < PAGE) break;                     // reached the first message
        if (limits.maxPerChannel && scanned >= limits.maxPerChannel) break;
    }

    await flush(scanId, bots, templates, handle);
    if (!handle?.cancel) {
        await pool.execute('UPDATE guild_scan_channels SET complete = 1, messages_scanned = ? WHERE scan_id = ? AND channel_id = ?',
            [scanned, scanId, channel.id]);
    }
}

/** Merge one channel's aggregates into the scan. Counts add; channel lists union. */
async function flush(scanId, bots, templates, handle) {
    for (const b of bots.values()) {
        await pool.execute(
            `INSERT INTO guild_scan_bots (scan_id, bot_id, name, kind, messages, first_seen, last_seen, channels)
             VALUES (?, ?, ?, ?, ?, FROM_UNIXTIME(?), FROM_UNIXTIME(?), ?)
             ON DUPLICATE KEY UPDATE
               messages = messages + VALUES(messages),
               first_seen = LEAST(first_seen, VALUES(first_seen)),
               last_seen = GREATEST(last_seen, VALUES(last_seen)),
               channels = JSON_MERGE_PRESERVE(channels, VALUES(channels))`,
            [scanId, b.id, b.name, b.kind, b.messages,
                Math.floor(b.first / 1000), Math.floor(b.last / 1000), JSON.stringify([...b.channels])]);
    }

    // Enforce the per-bot template ceiling loudly: a truncated bot can never clear its gate.
    const perBot = new Map();
    for (const t of templates.values()) perBot.set(t.botId, (perBot.get(t.botId) ?? 0) + 1);

    for (const t of templates.values()) {
        const [[existing]] = await pool.execute(
            'SELECT COUNT(*) AS n FROM guild_scan_templates WHERE scan_id = ? AND bot_id = ?', [scanId, t.botId]);
        if (Number(existing.n) >= MAX_TEMPLATES_PER_BOT) {
            await pool.execute(
                `INSERT INTO guild_scan_templates (scan_id, bot_id, template_hash, sample, occurrences)
                 VALUES (?, ?, 'TRUNCATED000000', ?, 1)
                 ON DUPLICATE KEY UPDATE occurrences = occurrences + 1`,
                [scanId, t.botId, `⚠ more than ${MAX_TEMPLATES_PER_BOT} distinct templates — not all recorded`]);
            // Once per bot and scan: a talkative bot is over the cap with every shape after the 400th.
            if (!handle?.capped.has(t.botId)) logger.warn(`[Analyzer] scan ${scanId}: template cap hit for bot ${t.botId}`);
            handle?.capped.add(t.botId);
            continue;
        }
        await pool.execute(
            `INSERT INTO guild_scan_templates
               (scan_id, bot_id, template_hash, sample, occurrences, triggers, channels)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               occurrences = occurrences + VALUES(occurrences),
               triggers = JSON_MERGE_PRESERVE(COALESCE(triggers, JSON_ARRAY()), VALUES(triggers)),
               channels = JSON_MERGE_PATCH(COALESCE(channels, JSON_OBJECT()), VALUES(channels))`,
            [scanId, t.botId, t.hash, t.sample, t.count,
                JSON.stringify([...t.triggers]),
                // {channelId: postCount} — a count, not a list, so the busiest channel for a shape
                // is knowable. A shape seen once in #general and 300 times in #log-voice belongs to
                // #log-voice, and a plain list cannot say that.
                JSON.stringify(Object.fromEntries(t.channels))]);
    }
}

/** Flag which of the bots we saw in history are still members today. */
export async function markPresence(scanId, guild) {
    const [rows] = await pool.execute("SELECT bot_id FROM guild_scan_bots WHERE scan_id = ? AND kind = 'bot'", [scanId]);
    for (const r of rows) {
        // Gone only when Discord says so (unknown member, unknown user). Any other failure used to be written
        // down as "left the server", and the page then showed a bot that is here as gone.
        let here = true;
        try { await guild.members.fetch(r.bot_id); }
        catch (err) {
            if (err?.code === 10007 || err?.code === 10013) {
                here = false;
                // What was confirmed for it, and the hours its replacement had run, do not carry to a bot that comes back.
                const { noteGone } = await import('./bot-retirement.js');
                await noteGone(guild.id, r.bot_id);
            } else logger.warn(`[Analyzer] ${guild.id}: could not ask whether ${r.bot_id} is still here (${err.message}); kept as present`);
        }
        await pool.execute('UPDATE guild_scan_bots SET present = ? WHERE scan_id = ? AND bot_id = ?',
            [here ? 1 : 0, scanId, r.bot_id]);
    }
}

// ── Reads ────────────────────────────────────────────────────────────────────

export async function getScan(scanId) {
    const [[row]] = await pool.execute('SELECT * FROM guild_scans WHERE id = ?', [scanId]);
    return row ?? null;
}

export async function getLatestScan(guildId) {
    const [[row]] = await pool.execute(
        'SELECT * FROM guild_scans WHERE guild_id = ? ORDER BY id DESC LIMIT 1', [guildId]);
    return row ?? null;
}

/** Channels a scan could not save, for the page: [{ id, name }]. A channel deleted during the scan is not one. */
export async function getFailedChannels(scanId) {
    const [rows] = await pool.execute(
        "SELECT channel_id AS id, channel_name AS name FROM guild_scan_channels WHERE scan_id = ? AND error IS NOT NULL AND error <> 'channel gone'", [scanId]);
    return rows;
}

export async function getBots(scanId) {
    const [rows] = await pool.execute(
        'SELECT * FROM guild_scan_bots WHERE scan_id = ? ORDER BY messages DESC', [scanId]);
    return rows;
}

export async function getTemplates(scanId, botId) {
    const [rows] = await pool.execute(
        `SELECT * FROM guild_scan_templates WHERE scan_id = ? AND bot_id = ?
         ORDER BY attributed ASC, occurrences DESC`, [scanId, botId]);
    return rows;
}

/** Mark a template as covered (or not) by one of our features. Retirement reads this. */
export async function attribute(scanId, templateId, { attributed, feature = null, userId = null }) {
    const [r] = await pool.execute(
        `UPDATE guild_scan_templates SET attributed = ?, attributed_to = ?, attributed_by = ?
         WHERE id = ? AND scan_id = ?`,
        [attributed ? 1 : 0, attributed ? feature : null, attributed ? userId : null, templateId, scanId]);
    return r.affectedRows === 1;
}

export async function unattributedCount(scanId, botId) {
    const [[row]] = await pool.execute(
        'SELECT COUNT(*) AS n FROM guild_scan_templates WHERE scan_id = ? AND bot_id = ? AND attributed = 0',
        [scanId, botId]);
    return Number(row.n);
}

export const _internals = { walkChannel, flush, DEPTHS, PAGE, TRIGGER_LOOKAHEAD };
