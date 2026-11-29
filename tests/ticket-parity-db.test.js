import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/*
 * Ticket close -> reopen against MariaDB (migration 514). Needs the CI database (tests/ci-db-list.txt).
 *   - a panel row made without the new columns gets today's behaviour from their defaults
 *   - an archive close sets the ticket closed (and only once); reopen sets it open again and clears the
 *     close; the Discord side is a fake channel, so nothing reaches Discord
 * Writes one ticket_panels row and one tickets row for a made-up server and deletes them afterwards.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tkp-'));
process.env.LOG_DIR ||= tmp;
const { default: pool } = await import('../utils/db.js');
const { closeTicket, reopenTicket } = await import('../core/ticket-manager.js');

const GUILD = `9005140${String(Date.now()).slice(-11)}`;
const OPENER = '444444444444444444';
const ROLE_A = '111111111111111111';
const CAT_OPEN = '700000000000000001';
const CAT_CLOSED = '700000000000000002';
const CHANNEL = `8005140${String(Date.now()).slice(-11)}`;

test.after(async () => {
    await pool.execute('DELETE FROM tickets WHERE guild_id = ?', [GUILD]).catch(() => {});
    await pool.execute('DELETE FROM ticket_panels WHERE guild_id = ?', [GUILD]).catch(() => {});
    await pool.end().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
});

function fakeChannel() {
    const log = { edits: [], sent: [], deleted: 0 };
    const cache = new Map([[OPENER, {}], [ROLE_A, {}]]);
    const channel = {
        id: CHANNEL, name: 'ticket-0001', parentId: CAT_OPEN, log,
        messages: { fetch: async () => ({ size: 0, values: () => [][Symbol.iterator](), last: () => null }) },
        permissionOverwrites: { cache, edit: async (id) => { cache.set(id, {}); }, delete: async (id) => { cache.delete(id); } },
        edit: async (opts) => { log.edits.push(opts); Object.assign(channel, opts.name ? { name: opts.name } : {}, opts.parent ? { parentId: opts.parent } : {}); return channel; },
        send: async (p) => { log.sent.push(p); return { id: '1' }; },
        delete: async () => { log.deleted++; },
    };
    return channel;
}
const client = {
    user: { id: '999999999999999999', tag: 'Bot#0000' },
    users: { fetch: async (id) => ({ id, username: 'kestrel', send: async () => ({}), toString: () => `<@${id}>` }) },
    channels: { fetch: async () => null },
};
const guild = { id: GUILD, name: 'Parity test' };
const opener = { id: OPENER, tag: 'kestrel', toString: () => `<@${OPENER}>` };

test('new panel settings default to today, and close -> reopen round-trips the ticket state', async () => {
    const [p] = await pool.execute(
        `INSERT INTO ticket_panels (guild_id, panel_name, ticket_category_id, support_role_id, ticket_name_format, save_transcripts)
         VALUES (?, 'Parity', ?, ?, 'ticket-{number}', 0)`, [GUILD, CAT_OPEN, ROLE_A]);
    const panelId = p.insertId;
    const [[defaults]] = await pool.execute('SELECT * FROM ticket_panels WHERE panel_id = ?', [panelId]);
    assert.equal(defaults.closed_category_id, null, 'delete on close');
    assert.equal(defaults.support_role_ids, null);
    assert.equal(Number(defaults.confirm_close), 0);
    assert.equal(Number(defaults.claim_button), 0);
    assert.equal(Number(defaults.claim_locks_others), 0);
    assert.equal(Number(defaults.max_open_per_user), 1, 'one open ticket per member');
    assert.equal(Number(defaults.dm_transcript_on_close), 0);
    assert.equal(Number(defaults.close_on_member_leave), 0);
    assert.equal(Number(defaults.number_padding), 0);

    await pool.execute(
        "UPDATE ticket_panels SET closed_category_id = ?, closed_name_format = 'closed-{number}', number_padding = 4 WHERE panel_id = ?",
        [CAT_CLOSED, panelId]);
    const [[panel]] = await pool.execute('SELECT * FROM ticket_panels WHERE panel_id = ?', [panelId]);
    const [t] = await pool.execute(
        "INSERT INTO tickets (guild_id, ticket_number, panel_id, user_id, channel_id, status) VALUES (?, 1, ?, ?, ?, 'open')",
        [GUILD, panelId, OPENER, CHANNEL]);
    const [[ticket]] = await pool.execute('SELECT * FROM tickets WHERE id = ?', [t.insertId]);

    const channel = fakeChannel();
    const closed = await closeTicket(client, guild, channel, ticket, opener, panel, 'parity test');
    assert.equal(closed.success, true, closed.error?.message);
    assert.equal(closed.path, 'archive');
    const [[afterClose]] = await pool.execute('SELECT status, closed_at, closed_by_id FROM tickets WHERE id = ?', [ticket.id]);
    assert.equal(afterClose.status, 'closed');
    assert.ok(afterClose.closed_at);
    assert.equal(afterClose.closed_by_id, OPENER);
    assert.equal(channel.name, 'closed-0001');
    assert.equal(channel.parentId, CAT_CLOSED);
    assert.equal(channel.log.deleted, 0);

    const twice = await closeTicket(client, guild, channel, ticket, opener, panel, 'again');
    assert.equal(twice.alreadyClosed, true, 'a closed ticket is not closed again');

    const reopened = await reopenTicket({ client, guild, channel, ticket: { ...ticket, status: 'closed' }, panel, actor: opener });
    assert.deepEqual(reopened, { ok: true, warning: null });
    const [[afterReopen]] = await pool.execute('SELECT status, closed_at, closed_by_id FROM tickets WHERE id = ?', [ticket.id]);
    assert.equal(afterReopen.status, 'open');
    assert.equal(afterReopen.closed_at, null);
    assert.equal(afterReopen.closed_by_id, null);
    assert.equal(channel.name, 'ticket-0001');
    assert.equal(channel.parentId, CAT_OPEN);
});
