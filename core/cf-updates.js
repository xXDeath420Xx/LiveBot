/*
 * CertiFried updates: posts that tell servers what changed in the bot (migration 559).
 *
 *   1. Drafts fill in by themselves. syncShippedCommits() reads the deployed git history and keeps every
 *      `feat` and `fix` commit a member of a server would notice (commitToItem); each lands in the open
 *      roundup draft once. The draft's text is rebuilt from its commits until the owner saves their own.
 *   2. The owner edits a draft and presses Publish on /super-admin/updates (dashboard/routes/cf-updates.js).
 *      Nothing is posted any other way.
 *   3. publishUpdate() posts it in the CertiFried server's updates channel (and crossposts it when that is
 *      an announcement channel), lists it on /changelog, then sendToServers() posts it in every server that
 *      chose a channel (guilds.cf_updates_channel_id), through that server's own bot. Servers opt in; the
 *      column is NULL (off) for every server until its admins pick a channel on the Core settings page.
 *
 * Every post is an embed with allowed_mentions { parse: [] }: an update never pings anyone.
 */
import { execFile } from 'node:child_process';

export const BRAND_COLOR = 0x1591fd;
export const TITLE_MAX = 256;            // Discord embed title
export const BODY_MAX = 4096;            // Discord embed description
export const LOOKBACK_DAYS = 14;         // how far back a sync reads shipped commits
export const DEFAULT_TITLE = "What's new in CertiFried";

/** Commit scopes that only the team would notice: tests, CI, the desktop app, build plumbing. */
export const INTERNAL_SCOPES = Object.freeze(new Set([
    'ci', 'test', 'tests', 'kit', 'pages-kit', 'studio', 'deploy', 'scripts', 'deps', 'build', 'docs',
    'internal', 'dev', 'bridge', 'log-noise', 'lint', 'migrations', 'repo',
]));

const SNOWFLAKE = /^\d{17,20}$/;
export const isSnowflake = (v) => SNOWFLAKE.test(String(v ?? ''));

/** "stream-music" -> "Stream music". */
export function scopeLabel(scope) {
    const s = String(scope || '').trim().replace(/[-_]+/g, ' ');
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

/**
 * One commit subject -> the line it adds to a draft, or null when members would not notice it.
 * Only conventional `feat(...)` / `fix(...)` subjects count; team-only references such as "(H-880)" or
 * "(migration 552)" are taken out.
 *   'feat(logging): a channel per log action' -> { kind: 'new', text: 'Logging: a channel per log action' }
 */
export function commitToItem(subject) {
    const m = String(subject || '').trim().match(/^(feat|fix)(?:\(([^)]+)\))?!?:\s*(.+)$/i);
    if (!m) return null;
    const type = m[1].toLowerCase();
    const scopes = (m[2] || '').split(/[,/]/).map(s => s.trim().toLowerCase()).filter(Boolean);
    if (scopes.some(s => INTERNAL_SCOPES.has(s))) return null;
    let text = m[3]
        .replace(/\s*\((?:H-\d+(?:\s*,\s*H-\d+)*|register [^)]*|migration \d+[^)]*|owner [^)]*)\)/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!text) return null;
    const label = scopes.length ? scopeLabel(scopes[0]) : '';
    if (label) text = `${label}: ${text}`;
    else text = text.charAt(0).toUpperCase() + text.slice(1);
    return { kind: type === 'feat' ? 'new' : 'fixed', text };
}

/** Clip to a Discord limit on a line break where possible, with an ellipsis. */
export function clip(text, max) {
    const s = String(text ?? '');
    if (s.length <= max) return s;
    const cut = s.slice(0, max - 1);
    const nl = cut.lastIndexOf('\n');
    return (nl > max * 0.6 ? cut.slice(0, nl) : cut).trimEnd() + '…';
}

/** The draft text for a set of commit subjects (oldest first), as Discord markdown. */
export function draftBody(subjects) {
    const seen = new Set();
    const groups = { new: [], fixed: [] };
    for (const subject of subjects) {
        const item = commitToItem(subject);
        if (!item || seen.has(item.text.toLowerCase())) continue;
        seen.add(item.text.toLowerCase());
        groups[item.kind].push(item.text);
    }
    const parts = [];
    if (groups.new.length) parts.push('**New**\n' + groups.new.map(t => `- ${t}`).join('\n'));
    if (groups.fixed.length) parts.push('**Fixed**\n' + groups.fixed.map(t => `- ${t}`).join('\n'));
    return clip(parts.join('\n\n'), BODY_MAX);
}

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * The Discord-markdown body as HTML for /changelog: escaped first, then **bold**, "- " lists, and
 * paragraphs. Nothing the owner typed can become markup of its own.
 */
export function bodyToHtml(body) {
    const inline = (line) => escapeHtml(line).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    const out = [];
    let list = null;
    for (const raw of String(body || '').split(/\r?\n/)) {
        const line = raw.trimEnd();
        const item = line.match(/^\s*[-*•]\s+(.*)$/);
        if (item) {
            if (!list) { list = []; out.push(list); }
            list.push(inline(item[1]));
            continue;
        }
        list = null;
        if (line.trim()) out.push(`<p>${inline(line.trim())}</p>`);
    }
    return out.map(x => Array.isArray(x) ? `<ul>${x.map(li => `<li>${li}</li>`).join('')}</ul>` : x).join('');
}

/** The message every server receives for one update. */
export function updateMessage(update, { siteUrl = '' } = {}) {
    const base = String(siteUrl || '').replace(/\/+$/, '');
    const embed = {
        title: clip(update.title || DEFAULT_TITLE, TITLE_MAX),
        description: clip(update.body || '', BODY_MAX),
        color: BRAND_COLOR,
        footer: { text: base ? `CertiFried updates · every change: ${base.replace(/^https?:\/\//, '')}/changelog` : 'CertiFried updates' },
    };
    if (base) embed.url = `${base}/changelog#u${update.id}`;
    if (update.kind === 'major') embed.author = { name: 'Major update' };
    if (update.published_at) embed.timestamp = new Date(update.published_at).toISOString();
    return { embeds: [embed], allowed_mentions: { parse: [] } };
}

// ─── Database ──────────────────────────────────────────────────────────────────────────────────────

function gitLog(repoDir, days) {
    return new Promise((resolve, reject) => {
        // The dashboard runs as its own service user, so git would refuse a repo owned by the deploy user as
        // "dubious ownership". The exception is given for this one read-only command, not machine-wide.
        execFile('git', ['-c', `safe.directory=${repoDir}`, 'log', `--since=${days} days ago`, '--no-merges', '--format=%H%x1f%s%x1f%cI', 'HEAD'],
            { cwd: repoDir, timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
            (err, stdout) => err ? reject(err) : resolve(stdout));
    });
}

/** Parse `git log --format=%H%x1f%s%x1f%cI` output, oldest first. */
export function parseGitLog(stdout) {
    return String(stdout || '').split('\n').map(l => l.split('\x1f')).filter(p => p.length === 3 && /^[0-9a-f]{40}$/.test(p[0]))
        .map(([sha, subject, date]) => ({ sha, subject, committedAt: new Date(date) }))
        .filter(c => !isNaN(c.committedAt)).reverse();
}

const mysqlDate = (d) => d.toISOString().slice(0, 19).replace('T', ' ');

/**
 * Read the deployed history and file the commits members would notice into the open roundup draft.
 * Each commit is recorded once (cf_update_commits), so a commit never appears in two updates and a
 * published update never grows. Returns { added, draftId }.
 */
export async function syncShippedCommits(pool, { repoDir = process.cwd(), days = LOOKBACK_DAYS, readLog = gitLog } = {}) {
    const commits = parseGitLog(await readLog(repoDir, days));
    const wanted = commits.filter(c => commitToItem(c.subject));
    if (!wanted.length) return { added: 0, draftId: null };

    const [known] = await pool.query('SELECT sha FROM cf_update_commits WHERE sha IN (?)', [wanted.map(c => c.sha)]);
    const knownSet = new Set(known.map(r => r.sha));
    const fresh = wanted.filter(c => !knownSet.has(c.sha));
    if (!fresh.length) return { added: 0, draftId: null };

    const draftId = await openRoundupDraft(pool);
    for (const c of fresh) {
        await pool.query(
            'INSERT IGNORE INTO cf_update_commits (sha, subject, committed_at, update_id) VALUES (?, ?, ?, ?)',
            [c.sha, c.subject.slice(0, 512), mysqlDate(c.committedAt), draftId]);
    }
    await rebuildDraftBody(pool, draftId);
    return { added: fresh.length, draftId };
}

/** The newest roundup draft, or a new one. */
async function openRoundupDraft(pool) {
    const [[row]] = await pool.query("SELECT id FROM cf_updates WHERE status = 'draft' AND kind = 'roundup' ORDER BY id DESC LIMIT 1");
    if (row) return row.id;
    const [r] = await pool.query("INSERT INTO cf_updates (kind, title, body) VALUES ('roundup', ?, '')", [DEFAULT_TITLE]);
    return r.insertId;
}

/** Rewrite a draft's text from its commits, unless the owner has saved their own text for it. */
export async function rebuildDraftBody(pool, id) {
    const [[u]] = await pool.query("SELECT body_edited FROM cf_updates WHERE id = ? AND status = 'draft'", [id]);
    if (!u || Number(u.body_edited) === 1) return false;
    const [rows] = await pool.query('SELECT subject FROM cf_update_commits WHERE update_id = ? ORDER BY committed_at, sha', [id]);
    await pool.query("UPDATE cf_updates SET body = ? WHERE id = ? AND status = 'draft'", [draftBody(rows.map(r => r.subject)), id]);
    return true;
}

export async function getSettings(pool) {
    const [[row]] = await pool.query('SELECT source_guild_id, source_channel_id FROM cf_update_settings WHERE id = 1');
    return { sourceGuildId: row?.source_guild_id || null, sourceChannelId: row?.source_channel_id || null };
}

export async function saveSettings(pool, { sourceGuildId, sourceChannelId }) {
    const g = isSnowflake(sourceGuildId) ? String(sourceGuildId) : null;
    const c = isSnowflake(sourceChannelId) ? String(sourceChannelId) : null;
    await pool.query(
        `INSERT INTO cf_update_settings (id, source_guild_id, source_channel_id) VALUES (1, ?, ?)
         ON DUPLICATE KEY UPDATE source_guild_id = VALUES(source_guild_id), source_channel_id = VALUES(source_channel_id)`,
        [g, c]);
    return { sourceGuildId: g, sourceChannelId: c };
}

/** Discord REST with the 429 wait Discord asks for (bot-resolver's rest() does not retry). */
async function restWithRetry(bot, path, init, tries = 4) {
    for (let i = 0; ; i++) {
        try { return await bot.rest(path, init); }
        catch (err) {
            const m = String(err?.message || '').match(/-> 429 .*?"retry_after":\s*([\d.]+)/);
            if (!m || i >= tries - 1) throw err;
            await new Promise(r => setTimeout(r, Math.ceil(Number(m[1]) * 1000) + 250));
        }
    }
}

async function botFor(pool, guildId) {
    const { resolveBotForGuild } = await import('../utils/bot-resolver.js');
    return resolveBotForGuild(guildId, { db: pool });
}

/** Post one update in one server's channel, after checking the channel really belongs to that server. */
async function postToGuild(pool, update, guildId, channelId, siteUrl) {
    const bot = await botFor(pool, guildId);
    const channel = await restWithRetry(bot, `/channels/${channelId}`, { method: 'GET' });
    if (String(channel?.guild_id) !== String(guildId)) throw new Error('that channel is not in this server');
    const msg = await restWithRetry(bot, `/channels/${channelId}/messages`, { method: 'POST', body: JSON.stringify(updateMessage(update, { siteUrl })) });
    return { msg, channel, bot };
}

/**
 * Publish a draft: claim it (so a double click cannot post twice), post it in the CertiFried server, then
 * return. The servers that opted in are sent to afterwards (sendToServers), so the page does not wait.
 */
export async function publishUpdate(pool, id, byUserId, { siteUrl = '' } = {}) {
    const { sourceGuildId, sourceChannelId } = await getSettings(pool);
    if (!sourceGuildId || !sourceChannelId) return { ok: false, error: 'no_source' };
    const [[u]] = await pool.query("SELECT * FROM cf_updates WHERE id = ? AND status = 'draft'", [id]);
    if (!u) return { ok: false, error: 'not_draft' };
    if (!String(u.body || '').trim()) return { ok: false, error: 'empty' };

    const [claim] = await pool.query(
        "UPDATE cf_updates SET status = 'published', published_at = UTC_TIMESTAMP(), published_by = ? WHERE id = ? AND status = 'draft'",
        [String(byUserId || '').slice(0, 20) || null, id]);
    if (claim.affectedRows !== 1) return { ok: false, error: 'not_draft' };
    const [[update]] = await pool.query('SELECT * FROM cf_updates WHERE id = ?', [id]);

    try {
        const { msg, channel, bot } = await postToGuild(pool, update, sourceGuildId, sourceChannelId, siteUrl);
        await pool.query('UPDATE cf_updates SET source_message_id = ? WHERE id = ?', [msg.id, id]);
        await recordPost(pool, id, sourceGuildId, sourceChannelId, { messageId: msg.id });
        if (channel.type === 5) {   // announcement channel: push it to servers that follow it in Discord
            await restWithRetry(bot, `/channels/${sourceChannelId}/messages/${msg.id}/crosspost`, { method: 'POST' }).catch(() => {});
        }
    } catch (err) {
        await pool.query("UPDATE cf_updates SET status = 'draft', published_at = NULL, published_by = NULL WHERE id = ?", [id]);
        return { ok: false, error: 'source_failed', detail: String(err?.message || err).slice(0, 200) };
    }
    return { ok: true, update };
}

async function recordPost(pool, updateId, guildId, channelId, { messageId = null, error = null }) {
    await pool.query(
        `INSERT INTO cf_update_posts (update_id, guild_id, channel_id, message_id, status, error) VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE channel_id = VALUES(channel_id), message_id = VALUES(message_id), status = VALUES(status), error = VALUES(error)`,
        [updateId, guildId, channelId, messageId, error ? 'failed' : 'sent', error ? String(error).slice(0, 255) : null]);
}

/**
 * Send a published update to every server that chose a channel and has not received it yet.
 * Run again later, it only tries the servers still missing it. Returns { sent, failed }.
 */
export async function sendToServers(pool, id, { siteUrl = '', logger = null, pauseMs = 400 } = {}) {
    const [[update]] = await pool.query("SELECT * FROM cf_updates WHERE id = ? AND status = 'published'", [id]);
    if (!update) return { sent: 0, failed: 0 };
    const { sourceGuildId } = await getSettings(pool);
    const [targets] = await pool.query(
        `SELECT g.guild_id, g.cf_updates_channel_id AS channel_id FROM guilds g
         LEFT JOIN cf_update_posts p ON p.update_id = ? AND p.guild_id = g.guild_id AND p.status = 'sent'
         WHERE g.cf_updates_channel_id IS NOT NULL AND p.guild_id IS NULL`, [id]);
    let sent = 0, failed = 0;
    for (const t of targets) {
        if (String(t.guild_id) === String(sourceGuildId) || !isSnowflake(t.channel_id)) continue;
        try {
            const { msg } = await postToGuild(pool, update, t.guild_id, t.channel_id, siteUrl);
            await recordPost(pool, id, t.guild_id, t.channel_id, { messageId: msg.id });
            sent++;
        } catch (err) {
            failed++;
            await recordPost(pool, id, t.guild_id, t.channel_id, { error: err?.message || err });
            logger?.warn?.(`[CfUpdates] Could not post update ${id} in a server`, { guildId: t.guild_id, error: String(err?.message || err).slice(0, 200) });
        }
        if (pauseMs) await new Promise(r => setTimeout(r, pauseMs));
    }
    logger?.info?.(`[CfUpdates] Update ${id} sent to ${sent} server(s), ${failed} failed`);
    return { sent, failed };
}

/** Published updates for /changelog, newest first. */
export async function publishedUpdates(pool, limit = 50) {
    const [rows] = await pool.query(
        "SELECT id, kind, title, body, published_at FROM cf_updates WHERE status = 'published' ORDER BY published_at DESC, id DESC LIMIT ?",
        [Math.max(1, Math.min(200, Number(limit) || 50))]);
    return rows.map(r => ({ ...r, html: bodyToHtml(r.body), date: r.published_at ? new Date(r.published_at).toISOString().slice(0, 10) : null }));
}
