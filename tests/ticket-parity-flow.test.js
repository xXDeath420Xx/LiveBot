import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * Ticket close / reopen / claim against fake Discord objects and a fake database (DB-free; the same flow
 * against MariaDB is tests/ticket-parity-db.test.js). What has to stay true:
 *   - a panel with a closed category archives: opener loses the channel, staff roles keep it, moved to the
 *     closed category, renamed to closed_name_format, staff controls posted, the channel is NOT deleted
 *   - a panel without one deletes the channel after 5 s and touches nothing else (today's close)
 *   - an archived ticket that is already closed is not closed twice
 *   - reopen gives the opener the channel back, the open name, the open category
 *   - claim with the claim lock hides it from the staff roles and renames to claimed_name_format;
 *     a panel with neither setting sees no channel change
 *   - Delete claims the row before the channel goes, and Reopen refuses a ticket being deleted
 *   - a failed move to the closed category is reported, not swallowed; a rename still in Discord's queue is
 *     not asked for twice; deleted roles never reach an overwrite
 *   - the open-ticket limit does not count a ticket whose channel is gone (and closes it)
 */

const {
    closeTicket, reopenTicket, claimTicket, deleteClosedTicket, moveAndRename, syncClaimedChannel,
} = await import('../core/ticket-manager.js');
const { openTicketLimitMessage, ticketChannelOverwrites } = await import('../interactions/buttons/ticket_create.js');
const { runTicketClose, reportTicketButtonError } = await import('../interactions/buttons/ticket_close.js');
const { releaseArchiveClose } = await import('../core/ticket-manager.js');

const GUILD = '900000000000000514';
const OPENER = '444444444444444444';
const STAFF = '555555555555555555';
const ROLE_A = '111111111111111111';
const ROLE_B = '222222222222222222';
const CAT_OPEN = '700000000000000001';
const CAT_CLOSED = '700000000000000002';

function fakeDb({ affectedRows = 1 } = {}) {
    const calls = [];
    return {
        calls,
        async execute(sql, params) {
            calls.push({ sql, params });
            if (/^\s*SELECT/i.test(sql)) return [[]];
            return [{ affectedRows }];
        },
    };
}

function fakeChannel({ overwrites = [OPENER, ROLE_A, ROLE_B], name = 'ticket-0001', parentId = CAT_OPEN } = {}) {
    const log = { edits: [], allowed: [], removed: [], sent: [], deleted: 0 };
    const cache = new Map(overwrites.map((id) => [id, {}]));
    const channel = {
        id: '800000000000000001', name, parentId, log,
        messages: { fetch: async () => ({ size: 0, values: () => [][Symbol.iterator](), last: () => null }) },
        permissionOverwrites: {
            cache,
            async edit(id, perms, opts) { log.allowed.push({ id, type: opts?.type, perms }); cache.set(id, {}); },
            async delete(id) { log.removed.push(id); cache.delete(id); },
        },
        async edit(opts) {
            log.edits.push(opts);
            if (opts.name) channel.name = opts.name;
            if (opts.parent) channel.parentId = opts.parent;
            return channel;
        },
        async send(payload) { log.sent.push(payload); return { id: '1' }; },
        async delete() { log.deleted++; },
    };
    return channel;
}

const fakeClient = () => ({
    user: { id: '999999999999999999', tag: 'Bot#0000', toString: () => '<@999999999999999999>' },
    users: { fetch: async (id) => ({ id, username: 'kestrel', tag: 'kestrel', send: async () => ({}), toString: () => `<@${id}>` }) },
    channels: { fetch: async () => null },
});
const guild = { id: GUILD, name: 'Test server' };
// The opener closes, so no daily-challenge credit is written (that one uses the real pool).
const closer = { id: OPENER, tag: 'kestrel', toString: () => `<@${OPENER}>` };

const ticketRow = (extra = {}) => ({
    id: 9, guild_id: GUILD, ticket_number: 1, panel_id: 3, user_id: OPENER, channel_id: '800000000000000001',
    claimed_by_id: null, status: 'open', subject: 'Support', ...extra,
});
const archivePanel = (extra = {}) => ({
    panel_id: 3, panel_name: 'Support', ticket_category_id: CAT_OPEN, closed_category_id: CAT_CLOSED,
    ticket_name_format: 'ticket-{number}', closed_name_format: 'closed-{number}', claimed_name_format: 'claimed-{number}',
    number_padding: 4, support_role_id: ROLE_A, support_role_ids: `["${ROLE_B}"]`, save_transcripts: 0, log_channel_id: null,
    claim_locks_others: 1, ...extra,
});

test('archive close: opener out, staff in, moved, renamed, controls posted, channel kept', async () => {
    const db = fakeDb();
    const channel = fakeChannel();
    const result = await closeTicket(fakeClient(), guild, channel, ticketRow(), closer, archivePanel(), null, { db });
    assert.equal(result.success, true, result.error?.message);
    assert.equal(result.path, 'archive');

    assert.match(db.calls[0].sql, /UPDATE tickets SET status = 'closed'.*WHERE id = \? AND status = 'open'/, 'the row is closed first, once');
    assert.deepEqual(db.calls[0].params, [OPENER, 9]);
    assert.ok(db.calls.some((c) => /SET transcript_url = \? WHERE id = \?/.test(c.sql)), 'then only the transcript link is written');
    assert.equal(result.warning, null);

    assert.deepEqual(channel.log.removed, [OPENER]);
    assert.deepEqual(channel.log.allowed.map((a) => a.id), [ROLE_A, ROLE_B], 'every staff role sees the closed ticket');
    assert.deepEqual(channel.log.edits, [{ parent: CAT_CLOSED, lockPermissions: false, reason: 'Ticket #1 closed' }, { name: 'closed-0001', reason: 'Ticket #1 closed' }]);
    const controls = channel.log.sent.find((p) => p.components);
    assert.ok(controls, 'staff controls posted');
    assert.match(controls.embeds[0].toJSON().title, /Support team ticket controls/);
    assert.deepEqual(controls.components[0].toJSON().components.map((b) => b.custom_id), ['tkt_tr:9', 'tkt_reo:9', 'tkt_del:9']);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(channel.log.deleted, 0, 'never deleted');
});

test('a panel without a closed category: deleted after 5 s, nothing renamed or moved (today)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const db = fakeDb();
    const channel = fakeChannel({ name: 'ticket-kestrel' });
    const panel = { panel_id: 3, panel_name: 'Support', ticket_category_id: CAT_OPEN, support_role_id: ROLE_A, save_transcripts: 0 };
    const result = await closeTicket(fakeClient(), guild, channel, ticketRow(), closer, panel, null, { db });
    assert.equal(result.success, true);
    assert.equal(result.path, 'delete');
    const update = db.calls.find((c) => /UPDATE tickets SET status/.test(c.sql));
    assert.doesNotMatch(update.sql, /AND status/, 'the delete path closes as it always did');
    assert.deepEqual(channel.log.edits, []);
    assert.deepEqual(channel.log.removed, []);
    assert.deepEqual(channel.log.allowed, []);
    assert.equal(channel.log.sent.length, 0);
    t.mock.timers.tick(5000);
    await new Promise((r) => setImmediate(r));
    assert.equal(channel.log.deleted, 1);
});

test('an archived ticket that is already closed is not closed again', async () => {
    const db = fakeDb({ affectedRows: 0 });
    const channel = fakeChannel();
    const result = await closeTicket(fakeClient(), guild, channel, ticketRow(), closer, archivePanel(), null, { db });
    assert.equal(result.success, false);
    assert.equal(result.alreadyClosed, true);
    assert.equal(result.path, 'archive', 'callers must not delete the channel to clean up');
    assert.deepEqual(channel.log.edits, []);
    assert.deepEqual(channel.log.removed, []);
});

test('reopen: opener back in, open name, open category, notice posted', async () => {
    const db = fakeDb();
    const channel = fakeChannel({ overwrites: [ROLE_A, ROLE_B], name: 'closed-0001', parentId: CAT_CLOSED });
    const actor = { id: STAFF, toString: () => `<@${STAFF}>` };
    const res = await reopenTicket({ client: fakeClient(), guild, channel, ticket: ticketRow({ status: 'closed' }), panel: archivePanel({ claim_locks_others: 0 }), actor, db });
    assert.deepEqual(res, { ok: true, warning: null });
    assert.match(db.calls[0].sql, /SET status = 'open', closed_at = NULL, closed_by_id = NULL[\s\S]* AND status = 'closed' AND channel_deleted_at IS NULL/);
    assert.deepEqual(channel.log.allowed.map((a) => a.id), [OPENER, ROLE_A, ROLE_B]);
    assert.deepEqual(channel.log.removed, []);
    assert.deepEqual(channel.log.edits.map((e) => e.parent || e.name), [CAT_OPEN, 'ticket-0001']);
    assert.ok(channel.log.sent.some((p) => /reopened by/.test(p.embeds[0].toJSON().description)));

    const again = await reopenTicket({ client: fakeClient(), guild, channel, ticket: ticketRow({ status: 'closed' }), panel: archivePanel(), actor, db: fakeDb({ affectedRows: 0 }) });
    assert.equal(again.ok, false, 'an open ticket is not reopened');
});

test('claim with the lock: other staff roles lose it, the claimer has it, claimed name', async () => {
    const db = fakeDb();
    const channel = fakeChannel();
    const res = await claimTicket({ client: fakeClient(), channel, ticket: ticketRow(), panel: archivePanel(), staffMember: { id: STAFF }, db });
    assert.deepEqual(res, { ok: true });
    assert.match(db.calls[0].sql, /claimed_by_id IS NULL/, 'two staff cannot both claim');
    assert.deepEqual(channel.log.allowed.map((a) => a.id), [OPENER, STAFF]);
    assert.deepEqual(channel.log.removed, [ROLE_A, ROLE_B]);
    assert.deepEqual(channel.log.edits.map((e) => e.name), ['claimed-0001']);
});

test('claim on a panel without a claimed name or the lock changes nothing in the channel', async () => {
    const channel = fakeChannel({ name: 'ticket-kestrel' });
    const panel = { panel_id: 3, ticket_category_id: CAT_OPEN, support_role_id: ROLE_A };
    const res = await claimTicket({ client: fakeClient(), channel, ticket: ticketRow(), panel, staffMember: { id: STAFF }, db: fakeDb() });
    assert.deepEqual(res, { ok: true });
    assert.deepEqual(channel.log.edits, []);
    assert.deepEqual(channel.log.allowed, []);
    assert.deepEqual(channel.log.removed, []);

    const taken = await claimTicket({ client: fakeClient(), channel, ticket: ticketRow(), panel, staffMember: { id: STAFF }, db: fakeDb({ affectedRows: 0 }) });
    assert.equal(taken.ok, false);
});

test('a deleted role in the panel never reaches an overwrite (close, claim lock)', async () => {
    const guildRoles = { id: GUILD, roles: { cache: new Map([[ROLE_A, {}]]) } };   // ROLE_B was deleted
    const closing = fakeChannel();
    await closeTicket(fakeClient(), { ...guild, ...guildRoles }, closing, ticketRow(), closer, archivePanel(), null, { db: fakeDb() });
    assert.deepEqual(closing.log.allowed.map((a) => a.id), [ROLE_A]);

    const locked = fakeChannel();
    locked.guild = guildRoles;
    await claimTicket({ client: fakeClient(), channel: locked, ticket: ticketRow(), panel: archivePanel(), staffMember: { id: STAFF }, db: fakeDb() });
    assert.deepEqual(locked.log.removed, [ROLE_A], 'only roles the server still has');
});

test('new ticket overwrites: typed ids, deleted roles and a missing extra viewer left out', async () => {
    const g = {
        id: GUILD,
        roles: { cache: new Map([[ROLE_A, {}]]) },
        members: { cache: new Map(), fetch: async () => { throw new Error('Unknown Member'); } },
    };
    const { overwrites, staffRoleIds } = await ticketChannelOverwrites(g, { openerId: OPENER, staffRoleIds: [ROLE_A, ROLE_B], extraViewerId: STAFF });
    assert.deepEqual(staffRoleIds, [ROLE_A], 'the ping only names live roles too');
    assert.deepEqual(overwrites.map((o) => [o.id, o.type]), [[GUILD, 0], [OPENER, 1], [ROLE_A, 0]]);
    const withViewer = await ticketChannelOverwrites({ ...g, members: { cache: new Map([[STAFF, {}]]) } }, { openerId: OPENER, staffRoleIds: [], extraViewerId: STAFF });
    assert.deepEqual(withViewer.overwrites.map((o) => [o.id, o.type]), [[GUILD, 0], [OPENER, 1], [STAFF, 1]]);
});

test('Delete claims the row first; a second Delete or a Reopen in the 5 seconds is refused', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const actor = { id: STAFF, toString: () => `<@${STAFF}>` };
    const channel = fakeChannel();
    const db = fakeDb();
    const res = await deleteClosedTicket({ client: fakeClient(), guild, channel, ticket: ticketRow({ status: 'closed' }), panel: archivePanel(), actor, db });
    assert.equal(res.ok, true);
    assert.match(db.calls[0].sql, /SET channel_deleted_at = NOW\(\) WHERE id = \? AND status = 'closed' AND channel_deleted_at IS NULL/);
    t.mock.timers.tick(5000);
    await new Promise((r) => setImmediate(r));
    assert.equal(channel.log.deleted, 1);

    const lost = await deleteClosedTicket({ client: fakeClient(), guild, channel: fakeChannel(), ticket: ticketRow({ status: 'closed' }), panel: archivePanel(), actor, db: fakeDb({ affectedRows: 0 }) });
    assert.equal(lost.ok, false, 'the row was reopened or is already being deleted');
    const reopen = await reopenTicket({ client: fakeClient(), guild, channel: fakeChannel(), ticket: ticketRow({ status: 'closed' }), panel: archivePanel(), actor, db: fakeDb({ affectedRows: 0 }) });
    assert.equal(reopen.ok, false);
    assert.match(reopen.error, /being deleted/);
});

test('a move to the closed category that fails is reported to whoever closed it', async () => {
    const channel = fakeChannel();
    channel.id = '800000000000000002';
    const edit = channel.edit;
    channel.edit = async (opts) => { if (opts.parent) throw new Error('Maximum number of channels in category reached (50)'); return edit(opts); };
    const result = await closeTicket(fakeClient(), guild, channel, ticketRow(), closer, archivePanel(), null, { db: fakeDb() });
    assert.equal(result.success, true, 'the ticket is still closed');
    assert.match(result.warning, /could not be moved to the closed category.*50 channels/);
});

test('preClaimed: the caller closed the row already, so closeTicket does not try again', async () => {
    const db = fakeDb({ affectedRows: 0 });   // a second claim would lose
    const result = await closeTicket(fakeClient(), guild, fakeChannel(), ticketRow(), closer, archivePanel(), null, { db, preClaimed: true });
    assert.equal(result.success, true);
    assert.ok(!db.calls.some((c) => /AND status = 'open'/.test(c.sql)));
});

test('a rename still queued is not asked for again; a different one is', async () => {
    let release;
    const channel = fakeChannel({ name: 'ticket-0001' });
    channel.id = '800000000000000099';
    const calls = [];
    channel.edit = (opts) => { calls.push(opts.name); return new Promise((r) => { release = r; }); };
    const first = moveAndRename(channel, { name: 'claimed-0001' });
    await new Promise((r) => setImmediate(r));
    const again = await moveAndRename(channel, { name: 'claimed-0001' });
    assert.deepEqual(again, { move: 'unchanged', rename: 'unchanged' }, 'channel.name is still the old name, but the rename is queued');
    release(channel);
    await first;
    channel.name = 'claimed-0001';
    channel.edit = async (opts) => { calls.push(opts.name); channel.name = opts.name; return channel; };
    await moveAndRename(channel, { name: 'ticket-0001' });
    assert.deepEqual(calls, ['claimed-0001', 'ticket-0001']);
});

test('unclaim with the lock: staff roles get it back and the former claimer loses their own overwrite', async () => {
    const channel = fakeChannel({ overwrites: [OPENER, STAFF], name: 'claimed-0001' });
    channel.id = '800000000000000003';
    await syncClaimedChannel({ client: fakeClient(), channel, ticket: ticketRow({ claimed_by_id: null }), panel: archivePanel(), formerClaimerId: STAFF });
    assert.deepEqual(channel.log.allowed.map((a) => a.id), [OPENER, ROLE_A, ROLE_B]);
    assert.deepEqual(channel.log.removed, [STAFF]);
    assert.deepEqual(channel.log.edits.map((e) => e.name), ['ticket-0001']);
});

test('the open-ticket limit skips (and closes) tickets whose channel is gone', async () => {
    const g = { id: GUILD };
    const db = { execute: async () => [[{ channel_id: 'gone' }]] };
    const marked = [];
    const free = await openTicketLimitMessage(g, OPENER, null, { db, isGone: async (_, id) => id === 'gone', markGone: async (id) => { marked.push(id); } });
    assert.equal(free, null, 'the member can open a new ticket');
    assert.deepEqual(marked, ['gone']);
    const held = await openTicketLimitMessage(g, OPENER, null, { db: { execute: async () => [[{ channel_id: '900' }]] }, isGone: async () => false, markGone: async () => {} });
    assert.equal(held, 'You already have an open ticket: <#900>');
    let asked = false;
    const under = await openTicketLimitMessage(g, OPENER, { max_open_per_user: 3 }, { db: { execute: async () => [[{ channel_id: '900' }]] }, isGone: async () => { asked = true; return false; } });
    assert.equal(under, null);
    assert.equal(asked, false, 'channels are only checked when the limit is reached');
});

test('a Delete whose channel.delete() fails clears the mark (unless the channel is already gone)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const actor = { id: STAFF, toString: () => `<@${STAFF}>` };
    for (const [code, cleared] of [[50013, true], [10003, false]]) {
        const channel = fakeChannel();
        channel.delete = async () => { throw Object.assign(new Error(code === 10003 ? 'Unknown Channel' : 'Missing Permissions'), { code }); };
        const db = fakeDb();
        const res = await deleteClosedTicket({ client: fakeClient(), guild, channel, ticket: ticketRow({ status: 'closed' }), panel: archivePanel(), actor, db });
        assert.equal(res.ok, true);
        t.mock.timers.tick(5000);
        for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
        const reset = db.calls.some((c) => /SET channel_deleted_at = NULL WHERE id = \?/.test(c.sql));
        assert.equal(reset, cleared, `code ${code}`);
        assert.equal(channel.log.sent.some((m) => /could not be deleted/.test(m.content || '')), cleared, `code ${code}: staff told`);
    }
});

/** A button interaction double: records what it was asked to do, in order. */
function fakeInteraction({ failAck = false, failEdit = false } = {}) {
    const steps = [];
    const channel = fakeChannel();
    return {
        steps, channel,
        user: closer, guildId: GUILD, guild, client: fakeClient(),
        async deferReply() { if (failAck) throw Object.assign(new Error('Unknown interaction'), { code: 10062 }); steps.push('defer'); },
        async update() { if (failAck) throw Object.assign(new Error('Unknown interaction'), { code: 10062 }); steps.push('update'); },
        async editReply(p) { if (failEdit) throw new Error('Invalid Webhook Token'); steps.push(['edit', p]); },
        async deleteReply() { steps.push('deleteReply'); },
        async followUp(p) { steps.push(['followUp', p]); },
    };
}

test('Close acknowledges first: a press it cannot acknowledge never closes the row', async () => {
    const db = fakeDb();
    const i = fakeInteraction({ failAck: true });
    await assert.rejects(runTicketClose(i, ticketRow(), archivePanel(), { db }), /Unknown interaction/);
    assert.deepEqual(db.calls, [], 'no claim, the ticket stays open');
});

test('Close: acknowledged, then claimed, then announced; a failure in between opens the row again', async () => {
    const db = fakeDb();
    const i = fakeInteraction();
    await runTicketClose(i, ticketRow(), archivePanel(), { db });
    assert.equal(i.steps[0], 'defer');
    assert.match(db.calls[0].sql, /SET status = 'closed'.*AND status = 'open'/, 'claimed after the acknowledgement');
    assert.ok(i.steps.some((st) => Array.isArray(st) && st[0] === 'edit'), 'announced');

    const failing = fakeDb();
    const broken = fakeInteraction({ failEdit: true });
    await assert.rejects(runTicketClose(broken, ticketRow(), archivePanel(), { db: failing }));
    assert.match(failing.calls[0].sql, /SET status = 'closed'/);
    assert.match(failing.calls.at(-1).sql, /SET status = 'open', closed_at = NULL, closed_by_id = NULL WHERE id = \? AND status = 'closed' AND closed_by_id = \?/, 'claim released');
    assert.deepEqual(failing.calls.at(-1).params, [9, OPENER], 'only the close this person made');

    const lost = fakeInteraction();
    await runTicketClose(lost, ticketRow(), archivePanel(), { db: fakeDb({ affectedRows: 0 }) });
    assert.deepEqual(lost.steps.slice(0, 2), ['defer', 'deleteReply'], 'the losing press posts nothing public');
    assert.match(lost.steps[2][1].content, /already been closed/);
    assert.equal(lost.steps[2][1].ephemeral, true);
});

test('releaseArchiveClose only undoes a close made by the same closer', async () => {
    const db = fakeDb();
    await releaseArchiveClose(9, STAFF, db);
    assert.match(db.calls[0].sql, /WHERE id = \? AND status = 'closed' AND closed_by_id = \?$/);
    assert.deepEqual(db.calls[0].params, [9, STAFF]);
});

test('a ticket button error reaches the person in every interaction state', async () => {
    const make = (state) => {
        const calls = [];
        return {
            calls, ...state,
            reply: async (p) => { calls.push(['reply', p.ephemeral]); },
            followUp: async (p) => { calls.push(['followUp', p.ephemeral]); },
            deleteReply: async () => { calls.push(['deleteReply']); },
            editReply: async () => { calls.push(['editReply']); },
        };
    };
    const fresh = make({ deferred: false, replied: false });
    await reportTicketButtonError(fresh, 'x');
    assert.deepEqual(fresh.calls, [['reply', true]]);

    const thinking = make({ deferred: true, replied: false });
    await reportTicketButtonError(thinking, 'x');
    assert.deepEqual(thinking.calls, [['deleteReply'], ['followUp', true]], 'the "thinking…" reply is cleared');

    const answered = make({ deferred: false, replied: true });   // update()d "Are you sure?" prompt, or editReply done
    await reportTicketButtonError(answered, 'x');
    assert.deepEqual(answered.calls, [['followUp', true]]);
});
