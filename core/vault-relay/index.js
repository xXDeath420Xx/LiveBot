/*
 * Vault relay, wired to the real database and the bot (send-to-my-PC upload links). One instance, in CertiFriedUtility
 * only: index.js startSchedulersAndDashboard() calls attachVaultRelay(client) next to the other PC loopback API (own
 * voice, 127.0.0.1:4650), and shutdown() calls stopVaultRelay(). Never in a dashboard worker: those reach it through
 * core/vault-relay/client.js.
 *
 *   relay.js   the Express app on 127.0.0.1:VAULT_RELAY_PORT (default 4652): dashboard <-> owner's PC receiver
 *   client.js  the dashboard-side helper
 *
 *   attachVaultRelay(client, { env, logger }) -> relay | null   listens only when VAULT_RELAY_TOKEN is set (32+ chars);
 *                                                               never throws
 *   stopVaultRelay()
 *
 * The owner gets a DM (BOT_OWNER_ID) when an inbound upload starts (first confirmed chunk) and when it finishes: file
 * name, size and the link's label. No link token, no sender details.
 * An upload finished by a late finalize ack (nobody on the dashboard heard it) gets its inbound_done audit row here; the
 * dashboard writes it otherwise (relay.js: "recorded"). One row per finished upload either way.
 */
import { createVaultRelay, RELAY_PORT_DEFAULT } from './relay.js';

let relay = null;

const plain = (v, max = 120) => String(v ?? '').replace(/[\x00-\x1f\x7f`]/g, '').slice(0, max);

/** The DM text for an inbound event (pure; exported for tests). */
export function ownerNotice({ type, upload }, { label = null, formatBytes = (n) => `${n} bytes` } = {}) {
    const name = plain(type === 'inbound_done' ? (upload?.final_name || upload?.original_name) : upload?.original_name, 200) || 'file';
    const size = formatBytes(Number(upload?.size_bytes) || 0);
    const link = plain(label) || 'an unnamed link';
    return type === 'inbound_done'
        ? `Vault: an upload to your PC has finished: \`${name}\` (${size}), from the link "${link}".`
        : `Vault: an upload to your PC has started: \`${name}\` (${size}), from the link "${link}".`;
}

/** The inbound_done audit entry for an upload finished by a late ack (pure; exported for tests). No sender IP is known here. */
export function lateDoneAudit(upload, { label = null, cleanName = (n) => String(n ?? ''), formatBytes = (n) => `${n} bytes` } = {}) {
    const name = upload?.final_name || upload?.original_name || 'file';
    return {
        actorId: null, action: 'inbound_done', bytes: Number(upload?.size_bytes) || 0, completed: true,
        detail: `${cleanName(name)} (${formatBytes(Number(upload?.size_bytes) || 0)}) via upload link "${label || 'Unlabelled'}"`,
    };
}

export async function attachVaultRelay(client, { env = process.env, logger = null } = {}) {
    try {
        if (relay) return relay;
        if (!logger) logger = (await import('../../utils/logger.js')).default;
        const token = env.VAULT_RELAY_TOKEN;
        if (!token) { logger?.info?.('[VaultRelay] VAULT_RELAY_TOKEN not set: send-to-my-PC uploads stay off'); return null; }
        const inbound = await import('../vault-inbound.js');
        const { default: pool } = await import('../../utils/db.js');
        const { ownerLiveQuery } = await import('../highlights/index.js');
        const { helperSeen } = await import('../pc-helpers.js');
        const vault = await import('../vault-manager.js');
        const { formatBytes } = vault;
        const store = {
            getInbound: (id) => inbound.getInbound(id),
            setReceived: (id, bytes, opts) => inbound.setReceived(id, bytes, opts),
            markInboundDone: (id, name) => inbound.markInboundDone(id, name),
            markAbandoned: (id) => inbound.markAbandoned(id),
            staleInbound: (days) => inbound.staleInbound(days),
        };
        const linkLabel = async (linkHash) => {
            try {
                const [[r]] = await pool.execute('SELECT label FROM vault_inbound_links WHERE token_hash = ?', [String(linkHash || '')]);
                return r?.label || null;
            } catch { return null; }
        };
        const onEvent = async (ev) => {
            if (ev?.type === 'inbound_done' && ev.late) {
                try {
                    await vault.audit(lateDoneAudit(ev.upload, { label: await linkLabel(ev.upload?.link_hash), cleanName: vault.cleanName, formatBytes }));
                } catch (err) { logger?.warn?.('[VaultRelay] inbound_done audit not written', { error: err?.message }); }
            }
            try {
                const ownerId = env.BOT_OWNER_ID;
                if (!ownerId) return;
                const bot = client || global.botManager?.getDefaultClient?.() || global.client;
                if (!bot?.users?.fetch) return;
                const content = ownerNotice(ev, { label: await linkLabel(ev.upload?.link_hash), formatBytes });
                const user = await bot.users.fetch(String(ownerId));
                await user.send({ content, allowedMentions: { parse: [] } });
            } catch (err) {
                logger?.warn?.('[VaultRelay] owner DM not sent', { type: ev?.type, error: err?.message });
            }
        };
        relay = createVaultRelay({ store, ownerLive: () => ownerLiveQuery(pool), token, logger, onEvent, onSeen: () => helperSeen('send-to-pc') });
        if (!relay.listen(Number(env.VAULT_RELAY_PORT) || RELAY_PORT_DEFAULT)) { relay = null; return null; }
        relay.startSweeper();   // hourly: uploads untouched for VAULT_INBOUND_ABANDON_DAYS are abandoned, .part deleted
        return relay;
    } catch (err) {
        try { logger?.warn?.('[VaultRelay] not started', { error: err?.message }); } catch { /* ignore */ }
        relay = null;
        return null;
    }
}

export function stopVaultRelay() {
    try { relay?.stopSweeper(); relay?.close(); } catch { /* closed */ }
    relay = null;
}

export default { attachVaultRelay, stopVaultRelay, ownerNotice, lateDoneAudit };
