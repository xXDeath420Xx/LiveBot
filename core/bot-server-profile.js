/**
 * The bot's own profile in one server (avatar, banner and bio), set from the Bot appearance page.
 *
 * Since 10 September 2025 Discord lets a bot change how it looks in ONE server through Modify Current Member
 * (PATCH /guilds/{guild.id}/members/@me: nick, avatar, banner, bio; avatar and banner are base64 data URIs, null clears
 * the server-specific value and falls back to the bot's global one). That is what this module drives, with the bot that
 * serves the server (its custom bot when it has one), so any server admin can give the bot its own look without a
 * separate bot application. Custom bot tokens (requireBotCreator) are not involved.
 *
 * Pure parts (unit-tested in tests/bot-server-profile.test.js): image sniffing and size cap, bio rules, building the
 * request body, the one-change-a-minute rule, the plain-words reading of a Discord error, the CDN urls.
 * Side-effecting parts: applyBotProfile (one REST call) and the bot_server_profile row (migration 523).
 *
 * The nickname is NOT handled here: it already has its field and save path on the same page (update-bot-appearance).
 *
 * Discord documents no size or length limit for these fields, so the limits below are ours: 8 MiB per image (under
 * Discord's 10 MiB upload ceiling, with room for the base64 growth) and 190 characters of bio (the length Discord
 * allows for a profile bio). Anything Discord still refuses is shown to the admin in its own words (explainDiscordError).
 */
import { Routes } from 'discord.js';

export const BIO_MAX = 190;
export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const COOLDOWN_MS = 60_000;
export const IMAGE_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' from the file's first bytes, or null. The upload's own mime type is never trusted. */
export function sniffImageType(buf) {
    if (!buf || buf.length < 12) return null;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    const head = buf.subarray(0, 6).toString('latin1');
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
    if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
    return null;
}

/** @returns {{ ok: true, mime: string, dataUri: string } | { ok: false, error: string }} */
export function validateImage(buf, label = 'image') {
    if (!buf || !buf.length) return { ok: false, error: `The ${label} file is empty.` };
    if (buf.length > IMAGE_MAX_BYTES) return { ok: false, error: `The ${label} is larger than ${IMAGE_MAX_BYTES / 1024 / 1024} MB.` };
    const mime = sniffImageType(buf);
    if (!mime) return { ok: false, error: `The ${label} must be a PNG, JPEG, GIF or WebP image.` };
    return { ok: true, mime, dataUri: `data:${mime};base64,${buf.toString('base64')}` };
}

const codePoints = (s) => [...s].length;

/**
 * @param {unknown} raw  what the form sent
 * @returns {{ ok: true, value: string|null } | { ok: false, error: string }}  value null = no bio
 */
export function normalizeBio(raw) {
    if (raw == null) return { ok: true, value: null };
    if (typeof raw !== 'string') return { ok: false, error: 'The bio must be text.' };
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) return { ok: false, error: 'The bio contains characters Discord does not accept.' };
    const value = raw.replace(/\r\n?/g, '\n').trim();
    if (codePoints(value) > BIO_MAX) return { ok: false, error: `The bio is ${codePoints(value)} characters; the limit is ${BIO_MAX}.` };
    return { ok: true, value: value || null };
}

/**
 * Turn the submitted form into the PATCH body.
 *   avatar / banner: { buffer? , reset? }   a new file, or reset to clear the server-specific image (reset wins)
 *   bio:             the text (undefined = field not submitted), resetBio clears it; a bio equal to currentBio is no change
 * Only changed fields are in `body`; null in the body clears that field on Discord.
 * @returns {{ ok: boolean, errors: string[], body: object, changed: Array<'avatar'|'banner'|'bio'> }}
 */
export function planProfileChange({ avatar = {}, banner = {}, bio, resetBio = false, currentBio = null } = {}) {
    const body = {}; const errors = []; const changed = [];
    for (const [key, spec] of [['avatar', avatar], ['banner', banner]]) {
        if (spec.reset) { body[key] = null; changed.push(key); continue; }
        if (spec.buffer) {
            const v = validateImage(spec.buffer, key);
            if (!v.ok) { errors.push(v.error); continue; }
            body[key] = v.dataUri; changed.push(key);
        }
    }
    if (resetBio) { body.bio = null; changed.push('bio'); }
    else if (bio !== undefined) {
        const b = normalizeBio(bio);
        if (!b.ok) errors.push(b.error);
        else if ((b.value || null) !== (normalizeBio(currentBio).value ?? null)) { body.bio = b.value; changed.push('bio'); }
    }
    if (!errors.length && !changed.length) errors.push('There is nothing to change: choose an image, edit the bio or reset a field.');
    return { ok: errors.length === 0, errors, body, changed };
}

/** Milliseconds until the next change is allowed (0 = allowed now). lastChangedAt is epoch ms or null. */
export function cooldownLeftMs(lastChangedAt, now = Date.now(), cooldownMs = COOLDOWN_MS) {
    const last = Number(lastChangedAt);
    if (!Number.isFinite(last) || last <= 0) return 0;
    return Math.max(0, last + cooldownMs - now);
}

const FIELD_NAMES = { avatar: 'avatar', banner: 'banner', bio: 'bio', nick: 'nickname' };

function collectFieldErrors(node, path, out) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node._errors)) for (const e of node._errors) if (e?.message) out.push({ field: path[0], message: String(e.message) });
    for (const [k, v] of Object.entries(node)) if (k !== '_errors') collectFieldErrors(v, [...path, k], out);
}

/** A Discord REST error in words an admin can act on. Never returns a stack or a token. */
export function explainDiscordError(err) {
    const status = err?.status ?? err?.statusCode;
    const code = err?.code;
    if (status === 429 || err?.name === 'RateLimitError') {
        const after = Math.ceil(Number(err?.retryAfter ?? err?.timeToReset ?? 0) / 1000);
        return `Discord is rate limiting this bot${after > 0 ? `; try again in ${after} seconds` : '; try again in a few minutes'}.`;
    }
    if (code === 50013 || status === 403) return 'Discord refused the change: the bot does not have permission to edit its own profile in this server.';
    if (code === 50001) return 'Discord refused the change: the bot cannot access this server.';
    if (code === 10007 || code === 10004) return 'The bot is not a member of this server.';
    const fieldErrors = [];
    collectFieldErrors(err?.rawError?.errors || err?.errors, [], fieldErrors);
    if (fieldErrors.length) {
        return `Discord rejected the ${[...new Set(fieldErrors.map((e) => FIELD_NAMES[e.field] || e.field))].join(' and ')}: `
            + fieldErrors.map((e) => e.message.replace(/\.$/, '')).join('; ') + '.';
    }
    if (err?.name === 'DiscordAPIError' || typeof code === 'number') {
        return `Discord rejected the change: ${String(err.message || 'unknown error').replace(/\s+/g, ' ').slice(0, 300)}`;
    }
    return 'Could not reach Discord. Try again in a moment.';
}

const hashExt = (hash) => (String(hash).startsWith('a_') ? 'gif' : 'png');

export function guildAvatarUrl(guildId, userId, hash, size = 128) {
    return hash ? `https://cdn.discordapp.com/guilds/${guildId}/users/${userId}/avatars/${hash}.${hashExt(hash)}?size=${size}` : null;
}
export function guildBannerUrl(guildId, userId, hash, size = 480) {
    return hash ? `https://cdn.discordapp.com/guilds/${guildId}/users/${userId}/banners/${hash}.${hashExt(hash)}?size=${size}` : null;
}

/**
 * What the page shows. `member` is a guild member or the raw PATCH answer ({ nick, avatar, banner }); bio is never
 * on the member, so it is the one we last set (the bot_server_profile row).
 */
export function profileView({ guildId, userId, member = null, bio = null, lastChangedAt = null, now = Date.now() }) {
    const nick = member?.nickname ?? member?.nick ?? null;
    const avatarHash = member?.avatar ?? null;
    const bannerHash = member?.banner ?? null;
    return {
        nick: nick || null,
        avatarUrl: guildAvatarUrl(guildId, userId, avatarHash),
        bannerUrl: guildBannerUrl(guildId, userId, bannerHash),
        hasServerAvatar: !!avatarHash,
        hasServerBanner: !!bannerHash,
        bio: bio || null,
        cooldownLeftMs: cooldownLeftMs(lastChangedAt, now),
    };
}

/** The audit-log reason: names the dashboard user. Control characters out, 512 characters at most. */
export function auditReason(user) {
    const name = String(user?.globalName || user?.username || 'unknown').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60);
    return `Bot profile changed on the CertiFried dashboard by ${name} (${String(user?.id || 'unknown').replace(/\D/g, '').slice(0, 20) || 'unknown'})`;
}

const inFlight = new Set();
/** One save at a time per server in this process; false when one is already running. Pair with endChange(). */
export function beginChange(guildId) { if (inFlight.has(guildId)) return false; inFlight.add(guildId); return true; }
export function endChange(guildId) { inFlight.delete(guildId); }

/**
 * Edit the bot's own member in one server with the given bot client (a gateway client or the dashboard's REST client).
 * @returns {Promise<{ nick?: string|null, avatar?: string|null, banner?: string|null }>} Discord's guild member answer
 */
export async function applyBotProfile({ client, guildId, body, reason }) {
    return client.rest.patch(Routes.guildMember(guildId, '@me'), { body, reason });
}

export async function loadProfileRow(pool, guildId) {
    try {
        const [[row]] = await pool.execute('SELECT bio, changed_at FROM bot_server_profile WHERE guild_id = ?', [guildId]);
        return row ? { bio: row.bio ?? null, changedAt: row.changed_at == null ? null : Number(row.changed_at) } : { bio: null, changedAt: null };
    } catch {
        return { bio: null, changedAt: null };
    }
}

/** Records the new bio (when the bio part of this change touched it) and the time of the change. */
export async function saveProfileRow(pool, guildId, { bio, bioChanged, now = Date.now() }) {
    await pool.execute(
        `INSERT INTO bot_server_profile (guild_id, bio, changed_at) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE bio = IF(?, VALUES(bio), bio), changed_at = VALUES(changed_at)`,
        [guildId, bio ?? null, now, bioChanged ? 1 : 0],
    );
}

/** A short line per changed field for the server log. */
export function describeChanges(changed, body) {
    const lines = [];
    for (const key of changed) {
        const cleared = body[key] === null;
        if (key === 'bio') lines.push(cleared ? 'Bio cleared' : `Bio set: ${String(body.bio).slice(0, 190)}`);
        else lines.push(`${key === 'avatar' ? 'Avatar' : 'Banner'} ${cleared ? 'reset to the bot\'s own' : 'replaced'}`);
    }
    return lines;
}
