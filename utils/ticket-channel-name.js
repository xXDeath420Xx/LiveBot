/**
 * Ticket channel names from a panel's ticket_name_format.
 *
 * Placeholders: {username} (or {user}, the spelling every other feature uses), {number}, {id}.
 * The result is made safe for a Discord channel name: lower case, only a-z 0-9 - _, no repeated
 * or edge dashes, at most 100 characters. Any placeholder we don't know is dropped instead of
 * reaching Discord as literal text (Discord strips the braces, which is how "ticket-user"
 * channels were made from "ticket-{user}").
 *
 * `padding` (a panel's number_padding, migration 514) zero-pads {number} to that many digits:
 * 4 turns ticket 1 into "0001". 0 or missing leaves the number as it is.
 */
const DEFAULT_FORMAT = 'ticket-{username}';
const MAX_PADDING = 10;

/** {number} padded with zeros to `padding` digits (0 / missing = unchanged, at most 10). Never shortens it. */
export function padTicketNumber(number, padding) {
    if (number == null || number === '') return '';
    const text = String(number);
    const width = Math.max(0, Math.min(MAX_PADDING, Number.parseInt(padding, 10) || 0));
    return width > 0 && /^\d+$/.test(text) ? text.padStart(width, '0') : text;
}

function slug(text) {
    return String(text ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-+|-+$/g, '');
}

export function buildTicketChannelName(format, { username, userId, number, padding = 0 } = {}) {
    const name = slug(username) || String(userId || 'member');
    const filled = String(format || DEFAULT_FORMAT)
        .replace(/\{(username|user)\}/gi, name)
        .replace(/\{number\}/gi, padTicketNumber(number, padding))
        .replace(/\{id\}/gi, userId ? String(userId) : '')
        .replace(/\{[^{}]*\}/g, '');

    const result = slug(filled).slice(0, 100).replace(/-+$/, '');
    return result || slug(`ticket-${name}`).slice(0, 100);
}

export default buildTicketChannelName;
