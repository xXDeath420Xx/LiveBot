/**
 * Ticket rules (Ticket Tool parity, migration 514): the pure parts of how a panel's settings shape a
 * ticket. No Discord calls and no database, so they are tested without either (tests/ticket-parity.test.js).
 *
 *   names    open / claimed / closed channel names from the panel's formats, {number} zero-padded to
 *            number_padding digits. A panel renames a channel only when it set a claimed or closed format.
 *   staff    support_role_id plus support_role_ids (JSON array). Checks also accept the default panel's
 *            role (ticket_config.support_role_id), which /ticket commands always accepted.
 *   close    a panel with closed_category_id archives (rename, move, opener loses it, staff controls);
 *            without one the channel is deleted, as before.
 *   limit    max_open_per_user: no panel (or a panel from before migration 514) = one open ticket per
 *            member, as before; NULL or 0 = no limit.
 *   access   which permission overwrites a ticket channel carries when closed, reopened or claimed with
 *            claim_locks_others on.
 *   buttons  custom ids for the new buttons (tkt_<action>:<ticket id>). Not `ticket_…`: ticket_create,
 *            ticket_close_ and ticket_feedback_ are prefix routes in interactions/handlerRegistry.js.
 *
 * Every panel setting here defaults to today's behaviour, so other servers see no change.
 */
import { buildTicketChannelName, padTicketNumber } from '../utils/ticket-channel-name.js';

export { padTicketNumber };

const SNOWFLAKE = /^\d{17,20}$/;
export const MAX_NUMBER_PADDING = 10;

/** A MySQL tinyint (or a checkbox) that is on. Missing is off. */
export function flagOn(value) {
    return value === true || value === 1 || value === '1' || value === 'true';
}

/** Role ids from the support_role_ids column (JSON text), an array, or "id, id" text. Unique, valid ids only. */
export function parseRoleIds(raw) {
    let list = [];
    if (Array.isArray(raw)) list = raw;
    else if (typeof raw === 'string' && raw.trim()) {
        const text = raw.trim();
        if (text.startsWith('[')) {
            try {
                const parsed = JSON.parse(text);
                if (Array.isArray(parsed)) list = parsed;
            } catch { list = []; }
        } else {
            list = text.split(/[\s,]+/);
        }
    }
    const out = [];
    for (const item of list) {
        if (typeof item !== 'string' && typeof item !== 'number') continue;
        const id = String(item).trim();
        if (SNOWFLAKE.test(id) && !out.includes(id)) out.push(id);
    }
    return out;
}

/** The roles a panel gives its tickets to: support_role_id first, then support_role_ids. */
export function panelStaffRoleIds(panel) {
    if (!panel) return [];
    return parseRoleIds([panel.support_role_id, ...parseRoleIds(panel.support_role_ids)].filter(Boolean));
}

/** The roles that count as staff for a ticket: its panel's, plus the default panel's (ticket_config). */
export function staffRoleIdsFor(panel, guildConfig) {
    return parseRoleIds([...panelStaffRoleIds(panel), guildConfig?.support_role_id].filter(Boolean));
}

/**
 * Split role ids into the ones the server still has and the ones it does not (a deleted role). An
 * overwrite for a role that is gone makes discord.js throw, so a channel create with one fails outright.
 * Without a role cache to check against (a fake guild in tests), every id is kept.
 * @returns {{ kept: string[], dropped: string[] }}
 */
export function splitExistingRoles(roleIds, guild) {
    const cache = guild?.roles?.cache;
    const ids = [...(roleIds || [])];
    if (!cache || typeof cache.has !== 'function') return { kept: ids, dropped: [] };
    const kept = [];
    const dropped = [];
    for (const id of ids) (cache.has(id) ? kept : dropped).push(id);
    return { kept, dropped };
}

/** Does this member hold any of the staff roles (or, where allowed, Administrator)? */
export function isTicketStaff(member, roleIds, { allowAdmin = false } = {}) {
    if (!member) return false;
    const cache = member.roles?.cache;
    if (cache && (roleIds || []).some((id) => cache.has(id))) return true;
    return !!(allowAdmin && member.permissions?.has?.('Administrator'));
}

/**
 * What is said when somebody is not on a ticket's support team: which role it takes. The roles are written as mentions, so send it
 * privately and with allowedMentions: { parse: [] }.
 * @param {import('discord.js').Guild} guild
 * @param {string[]} roleIds   the ticket's staff roles (core/ticket-manager.js ticketStaffContext)
 * @param {'You'|'They'} [who]
 */
export function staffRoleMissing(guild, roleIds, who = 'You') {
    const roles = splitExistingRoles(roleIds, guild).kept.map((id) => `<@&${id}>`);
    if (!roles.length) return 'This ticket has no support role. Somebody with Manage Server chooses one on the Tickets page of the dashboard or with /support ticket setup.';
    return `${who} are not on this ticket's support team: that takes ${roles.length === 1 ? `the role ${roles[0]}` : `one of the roles ${roles.slice(0, -1).join(', ')} or ${roles.at(-1)}`}.`;
}

/** What Close does for this panel: 'archive' (closed category set) or 'delete' (today). */
export function closePath(panel) {
    return panel?.closed_category_id ? 'archive' : 'delete';
}

/** Close asks "Are you sure?" first. */
export function needsCloseConfirm(panel) {
    return flagOn(panel?.confirm_close);
}

/** Open tickets a member may have at once: a number, or null for no limit. */
export function maxOpenFor(panel) {
    if (!panel || panel.max_open_per_user === undefined) return 1;   // no panel, or not migrated: today's rule
    if (panel.max_open_per_user === null) return null;
    const n = Number(panel.max_open_per_user);
    return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Why this member may not open another ticket, or null. `openTickets` are their open tickets ({ channel_id }).
 * With the limit at one the wording is the one members have always seen.
 */
export function openTicketBlock(limit, openTickets) {
    const open = Array.isArray(openTickets) ? openTickets : [];
    if (limit === null || limit === undefined || open.length < limit) return null;
    if (limit === 1) return `You already have an open ticket: <#${open[0].channel_id}>`;
    const links = open.slice(0, 10).map((t) => `<#${t.channel_id}>`).join(', ');
    return `You already have ${open.length} open tickets (the limit is ${limit}): ${links}`;
}

/** Does this panel rename tickets when they are claimed or closed? Without a format nothing is renamed. */
export function renamesOnStateChange(panel) {
    return !!(panel?.closed_name_format || panel?.claimed_name_format);
}

/**
 * The channel name for a ticket in a state: 'closed' uses closed_name_format, an open ticket that is
 * claimed uses claimed_name_format, anything else (or a format that is not set) the open format.
 * @param {object|null} panel  ticket_panels row (or ticket_config row / null for the default panel)
 * @param {{ state?: 'open'|'closed', claimed?: boolean, username?: string, userId?: string, number?: number }} facts
 */
export function ticketChannelNameFor(panel, { state = 'open', claimed = false, username, userId, number } = {}) {
    let format = panel?.ticket_name_format;
    if (state === 'closed' && panel?.closed_name_format) format = panel.closed_name_format;
    else if (state !== 'closed' && claimed && panel?.claimed_name_format) format = panel.claimed_name_format;
    return buildTicketChannelName(format, { username, userId, number, padding: panel?.number_padding });
}

/**
 * Overwrites a ticket channel should carry. Returns { allow, remove }: `allow` ids get view + send +
 * history, `remove` ids lose their overwrite (the channel denies @everyone, so they lose the channel).
 *   closed  the opener loses it; every staff role sees it (and the staff controls)
 *   open    the opener has it; staff roles have it, or with the claim lock on only the claimer does.
 *           With the lock on, a former claimer (unclaim, transfer) loses their own overwrite.
 * @param {{ state: 'open'|'closed', openerId?: string, claimerId?: string|null, formerClaimerId?: string|null,
 *           lockOthers?: boolean, staffRoleIds?: string[] }} facts
 */
export function ticketAccessPlan({ state, openerId, claimerId = null, formerClaimerId = null, lockOthers = false, staffRoleIds = [] }) {
    const allow = [];
    const remove = [];
    const opener = openerId && String(openerId) !== '0' ? String(openerId) : null;   // '0' = website applicant
    const roles = (staffRoleIds || []).map((id) => ({ id: String(id), type: 'role' }));
    if (state === 'closed') {
        if (opener) remove.push({ id: opener, type: 'member' });
        allow.push(...roles);
        return { allow, remove };
    }
    if (opener) allow.push({ id: opener, type: 'member' });
    if (claimerId && lockOthers) {
        if (String(claimerId) !== opener) allow.push({ id: String(claimerId), type: 'member' });
        remove.push(...roles);
    } else {
        allow.push(...roles);
    }
    if (lockOthers && formerClaimerId && String(formerClaimerId) !== String(claimerId || '') && String(formerClaimerId) !== opener) {
        remove.push({ id: String(formerClaimerId), type: 'member' });
    }
    return { allow, remove };
}

// ── Buttons ─────────────────────────────────────────────────────────────────────────────────────
export const TICKET_BUTTON_PREFIX = 'tkt_';
/** claim, close confirm / cancel, the staff controls on a closed ticket (transcript, reopen, delete), and "Ask to close" with its yes / no. */
export const TICKET_BUTTON_ACTIONS = Object.freeze(['claim', 'cfm', 'cxl', 'tr', 'reo', 'del', 'ask', 'acy', 'acn']);

export function ticketButtonId(action, ticketId) {
    return `${TICKET_BUTTON_PREFIX}${action}:${ticketId}`;
}

/** { action, ticketId } for one of our ids, else null. */
export function parseTicketButtonId(customId) {
    const m = String(customId || '').match(/^tkt_([a-z]+):(\d{1,12})$/);
    if (!m || !TICKET_BUTTON_ACTIONS.includes(m[1])) return null;
    return { action: m[1], ticketId: Number(m[2]) };
}
