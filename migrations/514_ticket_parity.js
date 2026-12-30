/**
 * Migration 514 — ticket panels at Ticket Tool parity (a server's takeover, part 1).
 *
 * Per panel (ticket_panels), every default keeps today's behaviour, so other servers see no change:
 *   support_role_ids        JSON array of more staff roles; support_role_id still counts as one of them
 *   closed_category_id      set: Close archives (rename, move here, opener loses the channel, staff
 *                           controls: Transcript / Reopen / Delete). NULL: the channel is deleted (today)
 *   closed_name_format      e.g. closed-{number}; NULL keeps the name
 *   claimed_name_format     e.g. claimed-{number}; NULL keeps the name
 *   confirm_close           1: the Close button asks "Are you sure?" first
 *   claim_button            1: the ticket's first message has a Claim button for staff
 *   claim_locks_others      1: a claimed ticket is hidden from the other staff roles (the claimer keeps it)
 *   max_open_per_user       open tickets a member may have at once; 1 = today, NULL or 0 = no limit
 *   dm_transcript_on_close  1: the close DM to the opener carries the transcript file
 *   close_on_member_leave   1: a member who leaves has their open tickets from this panel closed
 *   number_padding          {number} zero-padded to this many digits (0 = today; 4 gives 0001)
 *
 * On tickets:
 *   channel_deleted_at      when the ticket's channel was deleted (staff Delete, or channelDelete). Delete
 *                           sets it before the channel goes, so a Reopen in between is refused, and a
 *                           ticket whose channel is gone never counts towards max_open_per_user.
 * See core/ticket-rules.js. Every statement is ADD COLUMN IF NOT EXISTS, so a re-run (or a database that
 * already has a column) changes nothing.
 */
const COLUMNS = [
    'ADD COLUMN IF NOT EXISTS support_role_ids JSON NULL AFTER support_role_id',
    'ADD COLUMN IF NOT EXISTS closed_category_id VARCHAR(20) NULL AFTER ticket_category_id',
    'ADD COLUMN IF NOT EXISTS closed_name_format VARCHAR(100) NULL AFTER ticket_name_format',
    'ADD COLUMN IF NOT EXISTS claimed_name_format VARCHAR(100) NULL AFTER closed_name_format',
    'ADD COLUMN IF NOT EXISTS confirm_close TINYINT(1) NOT NULL DEFAULT 0',
    'ADD COLUMN IF NOT EXISTS claim_button TINYINT(1) NOT NULL DEFAULT 0',
    'ADD COLUMN IF NOT EXISTS claim_locks_others TINYINT(1) NOT NULL DEFAULT 0',
    'ADD COLUMN IF NOT EXISTS max_open_per_user INT NULL DEFAULT 1',
    'ADD COLUMN IF NOT EXISTS dm_transcript_on_close TINYINT(1) NOT NULL DEFAULT 0',
    'ADD COLUMN IF NOT EXISTS close_on_member_leave TINYINT(1) NOT NULL DEFAULT 0',
    'ADD COLUMN IF NOT EXISTS number_padding TINYINT NOT NULL DEFAULT 0',
];

const DROPPED = ['support_role_ids', 'closed_category_id', 'closed_name_format', 'claimed_name_format', 'confirm_close',
    'claim_button', 'claim_locks_others', 'max_open_per_user', 'dm_transcript_on_close', 'close_on_member_leave', 'number_padding'];

export async function up(db) {
    for (const clause of COLUMNS) {
        await db.query(`ALTER TABLE ticket_panels ${clause}`);
    }
    await db.query('ALTER TABLE tickets ADD COLUMN IF NOT EXISTS channel_deleted_at TIMESTAMP NULL DEFAULT NULL AFTER closed_by_id');
}

export async function down(db) {
    await db.query('ALTER TABLE tickets DROP COLUMN IF EXISTS channel_deleted_at');
    for (const col of DROPPED) {
        await db.query(`ALTER TABLE ticket_panels DROP COLUMN IF EXISTS ${col}`);
    }
}

export default { up, down };
