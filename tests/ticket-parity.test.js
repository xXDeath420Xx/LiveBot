import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Tickets at Ticket Tool parity (migration 514, core/ticket-rules.js). DB-free. What has to stay true:
 *   - {number} can be zero-padded per panel (number_padding; 0 = as today), in every name format
 *   - open / claimed / closed channel names come from the panel's formats, and nothing is renamed unless
 *     the panel set a claimed or closed format (other servers keep their channel names)
 *   - staff = any of support_role_id + support_role_ids (+ the default panel's role for checks)
 *   - a panel with a closed category archives on close; without one the channel is deleted (today)
 *   - the open-ticket limit: no panel / not migrated = today's one ticket, NULL or 0 = no limit
 *   - the permission overwrites a ticket gets when it is closed, reopened, claimed with the lock on
 *   - the new buttons' ids round-trip and do not collide with the existing ticket_* prefixes
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const rules = await import('../core/ticket-rules.js');
const { buildTicketChannelName } = await import('../utils/ticket-channel-name.js');

const ROLE_A = '111111111111111111';
const ROLE_B = '222222222222222222';
const ROLE_C = '333333333333333333';
const OPENER = '444444444444444444';
const STAFF1 = '555555555555555555';
const STAFF2 = '666666666666666666';

test('number padding: 0 or missing keeps the number as it is; 4 gives 0001', () => {
    assert.equal(rules.padTicketNumber(1, 0), '1');
    assert.equal(rules.padTicketNumber(1, undefined), '1');
    assert.equal(rules.padTicketNumber(1, 4), '0001');
    assert.equal(rules.padTicketNumber(12345, 4), '12345', 'longer numbers are never cut');
    assert.equal(rules.padTicketNumber(7, '3'), '007', 'the column may come back as a string');
    assert.equal(rules.padTicketNumber(7, 99), '0000000007', 'padding is capped at 10');
    assert.equal(rules.padTicketNumber(null, 4), '');
    assert.equal(buildTicketChannelName('ticket-{number}', { username: 'Kestrel', number: 3, padding: 4 }), 'ticket-0003');
    assert.equal(buildTicketChannelName('ticket-{number}', { username: 'Kestrel', number: 3 }), 'ticket-3', 'unchanged without padding');
    assert.equal(buildTicketChannelName('ticket-{username}', { username: 'Kestrel', number: 3, padding: 4 }), 'ticket-kestrel');
});

test('channel names per state come from the panel formats', () => {
    const panel = {
        ticket_name_format: 'ticket-{number}', closed_name_format: 'closed-{number}', claimed_name_format: 'claimed-{number}', number_padding: 4,
    };
    const facts = { username: 'kestrel', userId: OPENER, number: 12 };
    assert.equal(rules.ticketChannelNameFor(panel, { ...facts, state: 'open' }), 'ticket-0012');
    assert.equal(rules.ticketChannelNameFor(panel, { ...facts, state: 'open', claimed: true }), 'claimed-0012');
    assert.equal(rules.ticketChannelNameFor(panel, { ...facts, state: 'closed' }), 'closed-0012');
    assert.equal(rules.ticketChannelNameFor(panel, { ...facts, state: 'closed', claimed: true }), 'closed-0012', 'closed wins over claimed');
    // No claimed / closed format: those states keep the open name.
    const plain = { ticket_name_format: 'support-{username}' };
    assert.equal(rules.ticketChannelNameFor(plain, { ...facts, state: 'closed' }), 'support-kestrel');
    assert.equal(rules.ticketChannelNameFor(plain, { ...facts, state: 'open', claimed: true }), 'support-kestrel');
    // The one-panel setup (ticket_config) has no format: today's default.
    assert.equal(rules.ticketChannelNameFor({ support_role_id: ROLE_A }, { ...facts, state: 'open' }), 'ticket-kestrel');
    assert.equal(rules.ticketChannelNameFor(null, { ...facts, state: 'open' }), 'ticket-kestrel');
});

test('only panels with a claimed or closed format are ever renamed', () => {
    assert.equal(rules.renamesOnStateChange({ ticket_name_format: 'ticket-{number}' }), false);
    assert.equal(rules.renamesOnStateChange(null), false);
    assert.equal(rules.renamesOnStateChange({ closed_name_format: 'closed-{number}' }), true);
    assert.equal(rules.renamesOnStateChange({ claimed_name_format: 'claimed-{number}' }), true);
    assert.equal(rules.renamesOnStateChange({ closed_name_format: '', claimed_name_format: null }), false);
});

test('staff roles: support_role_id plus support_role_ids, deduplicated, only real ids', () => {
    assert.deepEqual(rules.parseRoleIds(`["${ROLE_A}","${ROLE_B}"]`), [ROLE_A, ROLE_B], 'the JSON column comes back as text');
    assert.deepEqual(rules.parseRoleIds([ROLE_A, ROLE_A, 'nope', 42]), [ROLE_A]);
    assert.deepEqual(rules.parseRoleIds(`${ROLE_A}, ${ROLE_B}`), [ROLE_A, ROLE_B]);
    assert.deepEqual(rules.parseRoleIds('[not json'), []);
    assert.deepEqual(rules.parseRoleIds(null), []);
    assert.deepEqual(rules.panelStaffRoleIds({ support_role_id: ROLE_A, support_role_ids: `["${ROLE_B}","${ROLE_A}"]` }), [ROLE_A, ROLE_B]);
    assert.deepEqual(rules.panelStaffRoleIds({ support_role_id: ROLE_A }), [ROLE_A], 'a panel from before migration 514');
    assert.deepEqual(rules.panelStaffRoleIds({ support_role_id: null, support_role_ids: null }), []);
    assert.deepEqual(rules.panelStaffRoleIds(null), []);
    // Checks also accept the default panel's role (/ticket commands always did).
    assert.deepEqual(rules.staffRoleIdsFor({ support_role_id: ROLE_A, support_role_ids: `["${ROLE_B}"]` }, { support_role_id: ROLE_C }), [ROLE_A, ROLE_B, ROLE_C]);
    assert.deepEqual(rules.staffRoleIdsFor(null, { support_role_id: ROLE_C }), [ROLE_C]);
    assert.deepEqual(rules.staffRoleIdsFor(null, null), []);
});

test('isTicketStaff: any staff role counts; Administrator only where allowed', () => {
    const member = (roles, admin = false) => ({
        roles: { cache: new Map(roles.map((r) => [r, {}])) },
        permissions: { has: (p) => admin && p === 'Administrator' },
    });
    const roles = [ROLE_A, ROLE_B, ROLE_C];
    assert.equal(rules.isTicketStaff(member([ROLE_C]), roles), true, 'the third role counts');
    assert.equal(rules.isTicketStaff(member([]), roles), false);
    assert.equal(rules.isTicketStaff(member([], true), roles), false, 'admins are not staff unless allowed');
    assert.equal(rules.isTicketStaff(member([], true), roles, { allowAdmin: true }), true);
    assert.equal(rules.isTicketStaff(null, roles), false);
    assert.equal(rules.isTicketStaff(member([ROLE_A]), []), false);
});

test('close path: archive only with a closed category; otherwise delete as today', () => {
    assert.equal(rules.closePath({ closed_category_id: '777777777777777777' }), 'archive');
    assert.equal(rules.closePath({ closed_category_id: null }), 'delete');
    assert.equal(rules.closePath({ support_role_id: ROLE_A }), 'delete', 'the one-panel setup has no closed category');
    assert.equal(rules.closePath(null), 'delete');
});

test('flags: MySQL 0/1 (number or string); missing is off', () => {
    for (const on of [1, '1', true, 'true']) assert.equal(rules.flagOn(on), true, String(on));
    for (const off of [0, '0', false, null, undefined, '', 'false']) assert.equal(rules.flagOn(off), false, String(off));
});

test('open-ticket limit: today one per member; a panel may raise it or turn it off', () => {
    assert.equal(rules.maxOpenFor(null), 1, 'no panel: today');
    assert.equal(rules.maxOpenFor({ support_role_id: ROLE_A }), 1, 'ticket_config / a panel before migration 514');
    assert.equal(rules.maxOpenFor({ max_open_per_user: 1 }), 1);
    assert.equal(rules.maxOpenFor({ max_open_per_user: '3' }), 3);
    assert.equal(rules.maxOpenFor({ max_open_per_user: null }), null, 'NULL = no limit');
    assert.equal(rules.maxOpenFor({ max_open_per_user: 0 }), null, '0 = no limit');

    assert.equal(rules.openTicketBlock(1, []), null);
    assert.equal(rules.openTicketBlock(null, [{ channel_id: '1' }, { channel_id: '2' }]), null);
    assert.equal(rules.openTicketBlock(1, [{ channel_id: '900' }]), 'You already have an open ticket: <#900>', 'the wording members see today');
    assert.equal(rules.openTicketBlock(3, [{ channel_id: '900' }, { channel_id: '901' }]), null);
    assert.match(rules.openTicketBlock(2, [{ channel_id: '900' }, { channel_id: '901' }]), /already have 2 open tickets \(the limit is 2\): <#900>, <#901>/);
});

test('access when closed: the opener loses the channel, staff roles keep it', () => {
    const plan = rules.ticketAccessPlan({ state: 'closed', openerId: OPENER, claimerId: STAFF1, lockOthers: true, staffRoleIds: [ROLE_A, ROLE_B] });
    assert.deepEqual(plan.remove, [{ id: OPENER, type: 'member' }]);
    assert.deepEqual(plan.allow, [{ id: ROLE_A, type: 'role' }, { id: ROLE_B, type: 'role' }], 'all staff see the closed ticket and its controls');
});

test('access when reopened: the opener gets it back; staff as before (or the claim lock)', () => {
    const open = rules.ticketAccessPlan({ state: 'open', openerId: OPENER, claimerId: null, lockOthers: true, staffRoleIds: [ROLE_A] });
    assert.deepEqual(open, { allow: [{ id: OPENER, type: 'member' }, { id: ROLE_A, type: 'role' }], remove: [] });

    const locked = rules.ticketAccessPlan({ state: 'open', openerId: OPENER, claimerId: STAFF1, lockOthers: true, staffRoleIds: [ROLE_A, ROLE_B] });
    assert.deepEqual(locked.allow, [{ id: OPENER, type: 'member' }, { id: STAFF1, type: 'member' }]);
    assert.deepEqual(locked.remove, [{ id: ROLE_A, type: 'role' }, { id: ROLE_B, type: 'role' }], 'other staff lose it');

    const unlocked = rules.ticketAccessPlan({ state: 'open', openerId: OPENER, claimerId: STAFF1, lockOthers: false, staffRoleIds: [ROLE_A] });
    assert.deepEqual(unlocked, { allow: [{ id: OPENER, type: 'member' }, { id: ROLE_A, type: 'role' }], remove: [] }, 'claim without the lock changes nothing for staff');

    const moved = rules.ticketAccessPlan({ state: 'open', openerId: OPENER, claimerId: STAFF2, formerClaimerId: STAFF1, lockOthers: true, staffRoleIds: [ROLE_A] });
    assert.ok(moved.remove.some((o) => o.id === STAFF1 && o.type === 'member'), 'a transfer takes it from the old claimer');

    const unclaimed = rules.ticketAccessPlan({ state: 'open', openerId: OPENER, claimerId: null, formerClaimerId: STAFF1, lockOthers: true, staffRoleIds: [ROLE_A] });
    assert.deepEqual(unclaimed.allow, [{ id: OPENER, type: 'member' }, { id: ROLE_A, type: 'role' }]);
    assert.deepEqual(unclaimed.remove, [{ id: STAFF1, type: 'member' }], 'unclaim with the lock takes the old claimer overwrite away');
    const unlockedUnclaim = rules.ticketAccessPlan({ state: 'open', openerId: OPENER, claimerId: null, formerClaimerId: STAFF1, lockOthers: false, staffRoleIds: [ROLE_A] });
    assert.deepEqual(unlockedUnclaim.remove, [], 'without the lock nobody is touched');
    assert.ok(moved.allow.some((o) => o.id === STAFF2));

    const web = rules.ticketAccessPlan({ state: 'closed', openerId: '0', staffRoleIds: [ROLE_A] });
    assert.deepEqual(web.remove, [], "a website applicant (user_id '0') has no overwrite to touch");
});

test('the new buttons: ids round-trip and do not reach the old ticket_* handlers', () => {
    for (const action of ['claim', 'cfm', 'cxl', 'tr', 'reo', 'del']) {
        const id = rules.ticketButtonId(action, 42);
        assert.ok(id.startsWith(rules.TICKET_BUTTON_PREFIX));
        assert.ok(!id.startsWith('ticket_'), 'ticket_create / ticket_close_ / ticket_feedback_ are prefix routes');
        assert.ok(id.length <= 100);
        assert.deepEqual(rules.parseTicketButtonId(id), { action, ticketId: 42 });
    }
    assert.equal(rules.parseTicketButtonId('tkt_nope:42'), null);
    assert.equal(rules.parseTicketButtonId('tkt_claim:abc'), null);
    assert.equal(rules.parseTicketButtonId('ticket_close_42'), null);

    const registry = read('interactions/handlerRegistry.js');
    assert.match(registry, /'tkt_': handleTicketControlButton/);
    const keys = [...registry.matchAll(/^\s+'([^']+)':/gm)].map((m) => m[1]);
    const clashes = keys.filter((k) => k !== 'tkt_' && (k.startsWith('tkt_') || 'tkt_claim:1'.startsWith(k)));
    assert.deepEqual(clashes, [], 'no other prefix catches the new ids');
});

test('choosing what Close does: ask first only when the panel says so', () => {
    assert.equal(rules.needsCloseConfirm({ confirm_close: 1 }), true);
    assert.equal(rules.needsCloseConfirm({ confirm_close: 0 }), false);
    assert.equal(rules.needsCloseConfirm({ support_role_id: ROLE_A }), false, 'ticket_config has no such column');
    assert.equal(rules.needsCloseConfirm(null), false);
});

test('migration 514 adds every panel setting, idempotently, with defaults that keep today', () => {
    const src = read('migrations/514_ticket_parity.js');
    const cols = {
        support_role_ids: /JSON NULL|LONGTEXT NULL|TEXT NULL/,
        closed_category_id: /VARCHAR\(20\) NULL/,
        closed_name_format: /VARCHAR\(100\) NULL/,
        claimed_name_format: /VARCHAR\(100\) NULL/,
        confirm_close: /TINYINT\(1\) NOT NULL DEFAULT 0/,
        claim_button: /TINYINT\(1\) NOT NULL DEFAULT 0/,
        claim_locks_others: /TINYINT\(1\) NOT NULL DEFAULT 0/,
        max_open_per_user: /INT NULL DEFAULT 1/,
        dm_transcript_on_close: /TINYINT\(1\) NOT NULL DEFAULT 0/,
        close_on_member_leave: /TINYINT\(1\) NOT NULL DEFAULT 0/,
        number_padding: /TINYINT NOT NULL DEFAULT 0/,
    };
    for (const [col, type] of Object.entries(cols)) {
        const line = src.split('\n').find((l) => l.includes(`ADD COLUMN IF NOT EXISTS ${col} `));
        assert.ok(line, `${col} is added with ADD COLUMN IF NOT EXISTS`);
        assert.match(line, type, `${col} type/default`);
    }
    assert.match(src, /ALTER TABLE tickets ADD COLUMN IF NOT EXISTS channel_deleted_at TIMESTAMP NULL DEFAULT NULL/);
    assert.match(src, /export async function up\(db\)/);
    assert.match(src, /export async function down\(db\)/);
    assert.match(src, /export default \{ up, down \}/);
});

test('the dashboard panel editor saves every new setting', async () => {
    const { cleanPanel } = await import('../dashboard/routes/features/ticket-panels.js');
    const body = {
        support_role_ids: [ROLE_B, ROLE_C, 'junk', ROLE_B], closed_category_id: '777777777777777777',
        closed_name_format: 'closed-{number}', claimed_name_format: 'claimed-{number}',
        confirm_close: true, claim_button: '1', claim_locks_others: 1, max_open_per_user: '1',
        dm_transcript_on_close: true, close_on_member_leave: 'on', number_padding: '4',
    };
    const { data, error } = cleanPanel('1', body, true);
    assert.equal(error, undefined);
    assert.equal(data.support_role_ids, JSON.stringify([ROLE_B, ROLE_C]));
    assert.equal(data.closed_category_id, '777777777777777777');
    assert.equal(data.closed_name_format, 'closed-{number}');
    assert.equal(data.claimed_name_format, 'claimed-{number}');
    for (const k of ['confirm_close', 'claim_button', 'claim_locks_others', 'dm_transcript_on_close', 'close_on_member_leave']) assert.equal(data[k], 1, k);
    assert.equal(data.max_open_per_user, 1);
    assert.equal(data.number_padding, 4);

    const off = cleanPanel('1', { support_role_ids: [], closed_category_id: '', max_open_per_user: '', number_padding: '', confirm_close: false }, true).data;
    assert.equal(off.support_role_ids, null);
    assert.equal(off.closed_category_id, null, 'cleared = delete on close, as before');
    assert.equal(off.max_open_per_user, null, 'empty = no limit');
    assert.equal(off.number_padding, 0);
    assert.equal(off.confirm_close, 0);

    assert.match(cleanPanel('1', { number_padding: '11' }, true).error, /padding/i);
    assert.match(cleanPanel('1', { max_open_per_user: '-2' }, true).error, /open tickets/i);
    assert.match(cleanPanel('1', { closed_category_id: 'x' }, true).error, /Closed category/);

    const route = read('dashboard/routes/features/ticket-panels.js');
    for (const col of ['support_role_ids', 'closed_category_id', 'closed_name_format', 'claimed_name_format', 'confirm_close', 'claim_button',
        'claim_locks_others', 'max_open_per_user', 'dm_transcript_on_close', 'close_on_member_leave', 'number_padding']) {
        assert.ok(route.split(col).length >= 4, `${col}: checked, inserted and patched`);
    }
    const page = read('dashboard/views/partials/manage/tickets.ejs');
    for (const id of ['cfk-tk-support-roles', 'cfk-tk-closed-category', 'cfk-tk-closed-format', 'cfk-tk-claimed-format', 'cfk-tk-confirm-close',
        'cfk-tk-claim-button', 'cfk-tk-claim-lock', 'cfk-tk-max-open', 'cfk-tk-dm-transcript', 'cfk-tk-close-on-leave', 'cfk-tk-padding']) {
        assert.match(page, new RegExp(`id="${id}"`), `${id} in the panel dialog`);
    }
});

test('every staff check uses the role set, not one role', () => {
    const close = read('interactions/buttons/ticket_close.js');
    assert.match(close, /isTicketStaff\(/);
    assert.doesNotMatch(close, /roles\.cache\.has\(config\.support_role_id\)/);
    const cmd = read('commands/admin/support/ticket.js');
    assert.match(cmd, /isTicketStaff\(/);
    assert.doesNotMatch(cmd, /roles\.cache\.has\(config\.support_role_id\)/);
    const create = read('interactions/buttons/ticket_create.js');
    assert.match(create, /panelStaffRoleIds\(config\)/, 'every staff role gets the new channel');
    const api = read('dashboard/routes/api/features/tickets.js');
    assert.match(api, /staffRoleIdsFor\(/);
});

test('a member leaving closes their tickets only where the panel asks', () => {
    const ev = read('events/guildMemberRemove.js');
    assert.match(ev, /closeTicketsOnLeave\(member\)/);
    const mgr = read('core/ticket-manager.js');
    assert.match(mgr, /close_on_member_leave = 1/);
});

test('splitExistingRoles: roles the server no longer has are dropped; no cache keeps all', () => {
    const guild = { roles: { cache: new Map([[ROLE_A, {}], [ROLE_C, {}]]) } };
    assert.deepEqual(rules.splitExistingRoles([ROLE_A, ROLE_B, ROLE_C], guild), { kept: [ROLE_A, ROLE_C], dropped: [ROLE_B] });
    assert.deepEqual(rules.splitExistingRoles([ROLE_A], null), { kept: [ROLE_A], dropped: [] });
    assert.deepEqual(rules.splitExistingRoles(null, guild), { kept: [], dropped: [] });
});

test('a deleted ticket channel closes its row; Delete and Reopen cannot cross; races answer 409', () => {
    const ev = read('events/channelDelete.js');
    assert.match(ev, /markTicketChannelGone\(channel\.id\)/);
    const mgr = read('core/ticket-manager.js');
    assert.match(mgr, /SET channel_deleted_at = NOW\(\) WHERE id = \? AND status = 'closed' AND channel_deleted_at IS NULL/);
    assert.match(mgr, /AND status = 'closed' AND channel_deleted_at IS NULL`/, 'reopen refuses a row being deleted');
    const api = read('dashboard/routes/api/features/tickets.js');
    assert.match(api, /alreadyClosed\) return res\.status\(409\)\.json\(\{ error: 'Already closed\.' \}\)/);
    for (const rel of ['dashboard/routes/api/me/stream-team.js', 'dashboard/routes/public/stream-team.js']) {
        assert.match(read(rel), /splitExistingRoles\(panelStaffRoleIds\(panel\), guild\)/, `${rel}: every live staff role`);
    }
    for (const rel of ['interactions/buttons/ticket_close.js', 'commands/admin/support/ticket.js']) {
        const src = read(rel);
        assert.ok(src.indexOf('claimArchiveClose(') > 0 && src.indexOf('claimArchiveClose(') < src.indexOf('Generating transcript and archiving'),
            `${rel}: the archive close is claimed before it is announced`);
    }
});

test('close on leave logs a failure only when the close failed', () => {
    const mgr = read('core/ticket-manager.js');
    assert.match(mgr, /if \(!result\.success\) logger\.warn\(`\[ticket\] close on leave failed[^\n]*\n\s*else if \(result\.warning\)/);
    const cmd = read('commands/admin/support/ticket.js');
    assert.match(cmd, /if \(archive\) await releaseArchiveClose\(ticket\.id, interaction\.user\.id\);/, '/ticket close releases the claim if the announcement fails');
});
