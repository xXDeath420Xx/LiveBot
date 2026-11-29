/*
 * What the "Member Joined" log says beyond the basics (core/log-manager.js logMemberJoin).
 *
 *   resolveInvite(...)      one answer for "which invite": Discord's members-search record first, the invite-use
 *                           diff (core/invite-cache.js) second, with the invite's details from the snapshot
 *   joinMethodText(...)     "Invite link", "Vanity URL (12 uses)", "Server Discovery", "Added by a bot" ...
 *   inviteFields / historyField / profileField / statusField   the embed fields, pure (tested)
 *   gatherJoinFacts(member) the cheap lookups: join history, last leave, flag history, banner, verification
 *
 * Every bot identity runs the same code (events are shared across clients by core/bot-manager.js).
 */
import pool from '../utils/db.js';
import { badgesFromFlags } from './member-insight-logic.js';

const ts = ms => Math.floor(ms / 1000);

/**
 * @param {{ source?: object|null, diff?: object|null, lookupInvite?: (code: string) => object|null }} p
 * @returns {null | { code, inviterId, inviterTag, uses, maxUses, maxAge, temporary, channelId, expiresTimestamp, via }}
 */
export function resolveInvite({ source = null, diff = null, lookupInvite = () => null } = {}) {
    if (source?.inviteCode) {
        const snap = lookupInvite(source.inviteCode)
            || (diff?.invite?.code === source.inviteCode ? diff.invite : null);
        return {
            ...(snap || {}),
            code: source.inviteCode,
            inviterId: source.inviterId || snap?.inviterId || null,
            inviterTag: snap?.inviterTag || null,
            channelId: snap?.channelId || source.channelId || null,
            via: 'discord',
        };
    }
    if (diff?.method === 'invite' && diff.invite) return { ...diff.invite, via: 'diff' };
    return null;
}

/** The "Join Method" value, or null when nothing is known. */
export function joinMethodText({ source = null, diff = null } = {}) {
    if (source) {
        if (source.type === 6 && diff?.vanity?.uses != null) return `${source.label} (\`${diff.vanity.code}\`, ${diff.vanity.uses} uses)`;
        return source.label;
    }
    if (diff?.method === 'vanity') return `Vanity URL (\`${diff.vanity.code}\`, ${diff.vanity.uses} uses)`;
    if (diff?.method === 'invite') return 'Invite link';
    return null;
}

function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }

/**
 * Invite fields. `forbiddenBot` (the bot's name) is set when the bot could not read invites and Discord's
 * record had no code either: then one field says why instead of silently leaving it out.
 */
export function inviteFields(info, { forbiddenBot = null, ambiguous = [] } = {}) {
    if (!info) {
        if (forbiddenBot) {
            return [{ name: 'Invite', value: `Unknown — ${forbiddenBot} lacks **Manage Server** here, so it cannot read invites`, inline: false }];
        }
        if (ambiguous.length > 1) {
            return [{ name: 'Invite', value: `One of ${ambiguous.map(c => (c === 'vanity' ? 'the vanity URL' : `\`${c}\``)).join(', ')} (several joins at once)`, inline: false }];
        }
        return [];
    }
    const inviter = info.inviterId
        ? `<@${info.inviterId}>${info.inviterTag ? ` (${info.inviterTag})` : ''}`
        : (info.inviterTag || 'Unknown');
    const usesText = info.uses != null && info.uses > 0
        ? ` · ${info.maxUses ? `${info.uses}/${info.maxUses}` : plural(info.uses, 'use')}`
        : '';
    const fields = [
        { name: 'Invited By', value: inviter, inline: true },
        { name: 'Invite Code', value: `\`${info.code}\`${usesText}`, inline: true },
    ];
    const details = [];
    if (info.channelId) details.push(`<#${info.channelId}>`);
    if (info.maxAge === 0 && info.expiresTimestamp == null && info.uses != null) details.push('Permanent');
    else if (info.expiresTimestamp) details.push(`Expires <t:${ts(info.expiresTimestamp)}:R>`);
    if (info.temporary) details.push('**Temporary membership**');
    if (details.length) fields.push({ name: 'Invite Details', value: details.join(' · '), inline: true });
    return fields;
}

/** "First join" or "Join #3 · last left <t:..:R>". */
export function historyField({ joins = 0, lastLeftAt = null, previousJoinAt = null } = {}) {
    const n = Math.max(1, Number(joins) || 1);
    const parts = [n === 1 ? 'First join' : `Join #${n} (rejoined ${plural(n - 1, 'time')})`];
    if (previousJoinAt) parts.push(`previous join <t:${ts(new Date(previousJoinAt).getTime())}:R>`);
    if (lastLeftAt) parts.push(`last left <t:${ts(new Date(lastLeftAt).getTime())}:R>`);
    return { name: 'History', value: parts.join(' · '), inline: false };
}

/** Avatar, banner, badges and Discord flag history. `showBadges` is false when the Risk field already lists them. */
export function profileField({ user, bannerURL = null, flagHistory = [], showBadges = true } = {}) {
    const parts = [];
    parts.push(user?.avatar ? `[Avatar](${user.displayAvatarURL?.({ size: 1024 }) || ''})` : 'Default avatar');
    if (bannerURL) parts.push(`[Banner](${bannerURL})`);
    if (user?.bot) parts.push('🤖 Bot account');
    if (showBadges) {
        const badges = badgesFromFlags(user?.flags);
        if (badges.length) parts.push(`🏅 ${badges.map(b => b.label).join(', ')}`);
    }
    const flagged = (flagHistory || []).filter(r => {
        try { const b = BigInt(r.flag_bits); return (b & (1n << 20n)) !== 0n || (b & (1n << 44n)) !== 0n; } catch { return false; }
    });
    if (flagged.length) {
        const first = flagged.map(r => new Date(r.first_seen_at).getTime()).filter(Number.isFinite).sort((a, b) => a - b)[0];
        parts.push(`🚩 Discord spammer/quarantine flag first seen ${first ? `<t:${ts(first)}:R>` : 'earlier'}`);
    }
    return { name: 'Profile', value: parts.join(' · ').slice(0, 1024), inline: false };
}

/** Roles they have now (given on join) and where they stand with screening and verification. */
export function statusField({ guildId, roleIds = [], pending = false, verification = null } = {}) {
    const roles = roleIds.filter(id => id !== guildId);
    const parts = [];
    parts.push(roles.length ? `Roles: ${roles.slice(0, 10).map(id => `<@&${id}>`).join(' ')}${roles.length > 10 ? ` +${roles.length - 10}` : ''}` : 'Roles: none');
    if (pending) parts.push('Rules screening: **not accepted yet**');
    if (verification) parts.push(`Verification: ${verification}`);
    return { name: 'On Join', value: parts.join('\n').slice(0, 1024), inline: false };
}

/** "pending" / "verified" / null for CertiFried's own verification gate. */
export function verificationState(cfg, roleIds = []) {
    if (!cfg?.enabled) return null;
    if (cfg.verifiedRoleId && roleIds.includes(cfg.verifiedRoleId)) return 'verified';
    return 'pending';
}

/** The DB and Discord lookups behind the fields above. Each one fails soft. */
export async function gatherJoinFacts(member) {
    const guildId = member.guild.id;
    const userId = member.id;
    const joinedAt = member.joinedAt || new Date();
    const [hist, left, flagHistory, bannerURL, verifyCfg] = await Promise.all([
        pool.execute(
            `SELECT COUNT(*) AS n, MAX(CASE WHEN joined_at < ? - INTERVAL 5 SECOND THEN joined_at END) AS prev
               FROM member_join_history WHERE guild_id = ? AND user_id = ?`, [joinedAt, guildId, userId])
            .then(([[r]]) => ({ joins: Number(r?.n) || 1, previousJoinAt: r?.prev || null }))
            .catch(() => ({ joins: 1, previousJoinAt: null })),
        pool.execute(
            `SELECT MAX(timestamp) AS at FROM audit_logs
              WHERE guild_id = ? AND event_type IN ('GUILD_MEMBER_LEAVE', 'GUILD_MEMBER_REMOVE') AND target_id = ?`,
            [guildId, userId])
            .then(([[r]]) => r?.at || null).catch(() => null),
        import('./user-flag-observations.js').then(m => m.getFlagHistory(userId)).catch(() => []),
        member.user.fetch?.(true).then(u => u.bannerURL?.({ size: 1024 }) || null).catch(() => null) ?? null,
        import('./verification.js').then(m => m.getVerifyConfig(guildId)).catch(() => null),
    ]);
    return { ...hist, lastLeftAt: left, flagHistory, bannerURL, verifyCfg };
}

export default {
    resolveInvite, joinMethodText, inviteFields, historyField, profileField, statusField, verificationState, gatherJoinFacts,
};
