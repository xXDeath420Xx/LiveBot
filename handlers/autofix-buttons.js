/**
 * Auto-fix: the owner's Ship / Skip buttons on the daily DM (custom ids autofix:ship:<id>, autofix:skip:<id>).
 * Only SUPER_ADMIN_ID may decide, and only a row still in status "proposed" can be decided: the UPDATE is the
 * guard, so a second press (or Ship then Skip) changes nothing and just reports the current status.
 */
import pool from '../utils/db.js';
import { SUPER_ADMIN_ID } from '../utils/constants.js';

const ID_RE = /^autofix:(ship|skip):(\d+)$/;
const EPHEMERAL = 64;
const STYLE_SECONDARY = 2;
const STYLE_SUCCESS = 3;

const rowJson = (row) => (typeof row?.toJSON === 'function' ? row.toJSON() : row);
const idsOf = (row) => (rowJson(row)?.components ?? []).map((c) => c.custom_id ?? c.customId);

function decidedRow(id, action) {
    return {
        type: 1,
        components: [
            { type: 2, style: STYLE_SUCCESS, label: action === 'ship' ? `Shipping #${id}…` : `Ship #${id}`, custom_id: `autofix:ship:${id}`, disabled: true },
            { type: 2, style: STYLE_SECONDARY, label: action === 'skip' ? `Skipped #${id}` : `Skip #${id}`, custom_id: `autofix:skip:${id}`, disabled: true },
        ],
    };
}

export async function handleAutofixButton(interaction, { db = pool, ownerId = SUPER_ADMIN_ID } = {}) {
    const m = ID_RE.exec(String(interaction?.customId ?? ''));
    if (!m) return;
    const [, action, id] = m;

    if (!ownerId || interaction.user?.id !== ownerId) {
        await interaction.reply({ content: 'Only the bot owner can do that.', flags: EPHEMERAL });
        return;
    }

    const status = action === 'ship' ? 'approved' : 'skipped';
    const [res] = await db.execute(
        "UPDATE autofix_items SET status = ?, decided_at = NOW() WHERE id = ? AND status = 'proposed'",
        [status, id],
    );
    if (!res?.affectedRows) {
        const [rows] = await db.execute('SELECT status FROM autofix_items WHERE id = ?', [id]);
        const current = rows?.[0]?.status ?? 'unknown';
        await interaction.reply({ content: `Already decided (${current}).`, flags: EPHEMERAL });
        return;
    }

    const mine = new Set([`autofix:ship:${id}`, `autofix:skip:${id}`]);
    const components = (interaction.message?.components ?? []).map((row) =>
        idsOf(row).some((c) => mine.has(c)) ? decidedRow(id, action) : rowJson(row),
    );
    await interaction.update({ components });
}

export default handleAutofixButton;
