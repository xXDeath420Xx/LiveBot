/*
 * Stream bot wave 4b: phone control decks (parity D8: Streamer.bot Decks, Firebot 5.67 control decks, a Stream Deck on the
 * phone). A deck is a grid of buttons the streamer lays out on the dashboard (/stream/bot/decks); each button runs one
 * thing. The phone opens /stream/bot/deck/app with a deck key and presses buttons through the token API of wave 3 (W3.4):
 * /stream/bot/hook/api/deck/* with the key in X-Dock-Key (dashboard/routes/stream-bot-deck-api.js).
 *
 * Buttons (DECK_KINDS)
 *   automation  run one of the streamer's automations (like the OBS Controls dock: manual, no trigger or conditions)
 *   scene       OBS: switch to a scene, through CertiFried Studio            (Studio action obs.scene)
 *   sound       play a sound from the sound library on the PC, through Studio (sound.play)
 *   overlay     show or hide one of the streamer's CertiFried overlays in OBS: toggles the browser source Studio added for it
 *               (its source name, or the name given)                         (obs.source, visible toggle)
 *   source      show or hide any OBS source (scene optional)                  (obs.source)
 *   mute        mute or unmute an audio input                                (obs.mute)
 *   stopsounds  stop every sound Studio is playing                           (sound.stop)
 *
 * Deck keys: 'sbp_' + 16 random bytes. Each is a stream_bot_devices row of kind 'deck' (only its SHA-256 is stored, it shows on
 * the Devices page, Revoke works as for any device) plus a stream_bot_deck_keys row naming its deck and, for a limited key, the
 * buttons it may press (per-key permissions: a moderator's phone gets fewer buttons). A deck key works for nothing else: the
 * OBS dock pages and the realtime channel refuse it (kind 'deck', not 'dock' or 'studio'), and it can only press buttons of its
 * own deck: the phone sends a button id, never an action.
 *
 *   validateDeck(input, { automationIds, overlays }) → { ok, errors[], value: { cols, rows, buttons[] } }
 *   createDeckStore({ db, prefix })     list / get / create / update / remove / keys(deckId) / addKey / setAllowed / keyRow(deviceId)
 *   createDeckService({ dstore, store, engine, io, hub, ostore, now })
 *     issueKey(profileId, deckId, { label, allowed }) → { key, deviceId }   shown once
 *     resolve(key) → { device, profile, deck, keyRow } | null
 *     view(r) → what the phone draws (only the buttons this key may press)
 *     press(r, buttonId) → { ok, status, message }
 * Tested in tests/stream-bot-wave4b.test.js.
 */
import crypto from 'node:crypto';
import { hashSecret, tokenHint } from '../pairing.js';
import { overlayType } from '../overlays/config.js';

export const DECK_PREFIX = 'sbp_';
const DECK_RE = /^sbp_[A-Za-z0-9_-]{22}$/;
export const newDeckKey = () => DECK_PREFIX + crypto.randomBytes(16).toString('base64url');
export const isDeckKey = (s) => typeof s === 'string' && DECK_RE.test(s);

export const DECK_LIMITS = Object.freeze({ decks: 10, cols: [2, 8], rows: [1, 8], buttons: 64, keys: 10, label: 40, name: 60, text: 120 });
export const DECK_KINDS = Object.freeze(['automation', 'scene', 'sound', 'overlay', 'source', 'mute', 'stopsounds']);
export const DECK_KIND_LABEL = Object.freeze({
    automation: 'Run an automation', scene: 'Switch OBS scene', sound: 'Play a sound', overlay: 'Show or hide an overlay',
    source: 'Show or hide an OBS source', mute: 'Mute or unmute audio', stopsounds: 'Stop all sounds',
});
export const DECK_COLORS = Object.freeze(['#2b2f36', '#9146ff', '#53fc18', '#e5484d', '#f2c94c', '#3ddc84', '#4cc9f0', '#ff4fd8', '#e8833a', '#f4f4f5']);
const BUTTON_ID = /^b[0-9a-f]{8}$/;
const HEX = /^#[0-9a-f]{6}$/i;
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const intIn = (v, [lo, hi], d) => { const n = Math.round(Number(v)); return v === '' || v == null || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, n)); };
export const newButtonId = () => `b${crypto.randomBytes(4).toString('hex')}`;

/** A deck's grid and buttons from the editor. Unknown automations and overlays are refused (they may have been deleted). */
export function validateDeck(input = {}, { automationIds = null, overlays = null } = {}) {
    const errors = [];
    const r = input && typeof input === 'object' ? input : {};
    const cols = intIn(r.cols, DECK_LIMITS.cols, 4);
    const rows = intIn(r.rows, DECK_LIMITS.rows, 3);
    const list = Array.isArray(r.buttons) ? r.buttons : [];
    if (list.length > Math.min(DECK_LIMITS.buttons, cols * rows)) errors.push(`At most ${Math.min(DECK_LIMITS.buttons, cols * rows)} buttons fit this grid.`);
    const buttons = [];
    const seen = new Set();
    const used = new Set();
    for (const b of list.slice(0, DECK_LIMITS.buttons)) {
        if (!b || typeof b !== 'object') continue;
        const id = BUTTON_ID.test(String(b.id || '')) && !seen.has(b.id) ? String(b.id) : newButtonId();
        seen.add(id);
        const label = clean(b.label, DECK_LIMITS.label);
        const kind = DECK_KINDS.includes(b.kind) ? b.kind : null;
        const name = label || 'This button';
        if (!kind) { errors.push(`${name}: pick what it does.`); continue; }
        const slot = intIn(b.slot, [0, cols * rows - 1], buttons.length);
        if (used.has(slot)) { errors.push(`${name}: two buttons are in the same place.`); continue; }
        used.add(slot);
        const out = { id, slot, label, kind, color: HEX.test(String(b.color || '')) ? String(b.color).toLowerCase() : DECK_COLORS[0] };
        if (kind === 'automation') {
            const aid = Number(b.automationId);
            if (!Number.isInteger(aid) || aid <= 0 || (automationIds && !automationIds.has(aid))) errors.push(`${name}: pick an automation.`);
            out.automationId = Number.isInteger(aid) && aid > 0 ? aid : null;
        } else if (kind === 'scene') {
            out.scene = clean(b.scene, DECK_LIMITS.text);
            if (!out.scene) errors.push(`${name}: enter the scene name.`);
        } else if (kind === 'sound') {
            out.sound = clean(b.sound, DECK_LIMITS.text);
            out.volume = intIn(b.volume, [0, 100], 80);
            if (!out.sound) errors.push(`${name}: enter the sound's name.`);
        } else if (kind === 'overlay') {
            const oid = Number(b.overlayId);
            const type = overlays?.get(oid) || null;
            if (!Number.isInteger(oid) || oid <= 0 || (overlays && !type)) errors.push(`${name}: pick an overlay.`);
            out.overlayId = Number.isInteger(oid) && oid > 0 ? oid : null;
            out.source = clean(b.source, DECK_LIMITS.text);   // empty: the source name Studio gave it
            out.scene = clean(b.scene, DECK_LIMITS.text);
        } else if (kind === 'source') {
            out.source = clean(b.source, DECK_LIMITS.text);
            out.scene = clean(b.scene, DECK_LIMITS.text);
            out.visible = ['show', 'hide', 'toggle'].includes(b.visible) ? b.visible : 'toggle';
            if (!out.source) errors.push(`${name}: enter the source name.`);
        } else if (kind === 'mute') {
            out.input = clean(b.input, DECK_LIMITS.text);
            out.state = ['mute', 'unmute', 'toggle'].includes(b.state) ? b.state : 'toggle';
            if (!out.input) errors.push(`${name}: enter the audio source's name.`);
        }
        if (!out.label) out.label = defaultLabel(out);
        buttons.push(out);
    }
    buttons.sort((a, b) => a.slot - b.slot);
    return { ok: !errors.length, errors: [...new Set(errors)], value: { cols, rows, buttons } };
}
function defaultLabel(b) {
    switch (b.kind) {
        case 'scene': return b.scene.slice(0, DECK_LIMITS.label);
        case 'sound': return b.sound.slice(0, DECK_LIMITS.label);
        case 'source': return b.source.slice(0, DECK_LIMITS.label);
        case 'mute': return `Mute ${b.input}`.slice(0, DECK_LIMITS.label);
        case 'stopsounds': return 'Stop sounds';
        case 'overlay': return 'Overlay';
        default: return 'Run';
    }
}

/** The Studio action one button sends (null: the button runs on the server). */
export function studioAction(b, overlayTypeOf = () => null) {
    switch (b.kind) {
        case 'scene': return { capability: 'obs', actionType: 'obs.scene', params: { scene: b.scene } };
        case 'sound': return { capability: 'sound', actionType: 'sound.play', params: { sound: b.sound, volume: b.volume ?? 80, mode: 'overlap' } };
        case 'source': return { capability: 'obs', actionType: 'obs.source', params: { scene: b.scene || '', source: b.source, visible: b.visible || 'toggle' } };
        case 'mute': return { capability: 'obs', actionType: 'obs.mute', params: { input: b.input, state: b.state || 'toggle' } };
        case 'stopsounds': return { capability: 'sound', actionType: 'sound.stop', params: {} };
        case 'overlay': {
            const source = b.source || overlayType(overlayTypeOf(b.overlayId))?.sourceName || '';
            return source ? { capability: 'obs', actionType: 'obs.source', params: { scene: b.scene || '', source, visible: 'toggle' } } : null;
        }
        default: return null;
    }
}

const parse = (v, d) => { if (v == null) return d; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return d; } };

export function createDeckStore({ db, prefix = 'stream_bot_' } = {}) {
    if (!/^[a-z0-9_]{1,30}$/.test(prefix)) throw new Error('bad table prefix');
    const T = (n) => `\`${prefix}${n}\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    const row = (r) => (!r ? null : { id: Number(r.id), profileId: Number(r.profile_id), name: r.name, layout: parse(r.layout, { cols: 4, rows: 3, buttons: [] }), createdAt: r.created_at, updatedAt: r.updated_at });
    let ok = null;
    return {
        async available() {
            if (ok !== null) return ok;
            try { await q(`SELECT 1 FROM ${T('decks')} LIMIT 1`); ok = true; } catch { ok = false; }
            return ok;
        },
        async list(pid) { return (await q(`SELECT * FROM ${T('decks')} WHERE profile_id = ? ORDER BY id`, [pid])).map(row); },
        async count(pid) { return Number((await q(`SELECT COUNT(*) AS n FROM ${T('decks')} WHERE profile_id = ?`, [pid]))[0].n); },
        async get(pid, id) { return row((await q(`SELECT * FROM ${T('decks')} WHERE profile_id = ? AND id = ?`, [pid, id]))[0]); },
        async create(pid, { name, layout }) {
            const r = await q(`INSERT INTO ${T('decks')} (profile_id, name, layout) VALUES (?, ?, ?)`, [pid, clean(name, DECK_LIMITS.name) || 'Deck', JSON.stringify(layout || { cols: 4, rows: 3, buttons: [] })]);
            return Number(r.insertId);
        },
        async update(pid, id, { name, layout }) {
            const sets = []; const params = [];
            if (name !== undefined) { sets.push('name = ?'); params.push(clean(name, DECK_LIMITS.name) || 'Deck'); }
            if (layout !== undefined) { sets.push('layout = ?'); params.push(JSON.stringify(layout)); }
            if (!sets.length) return false;
            return (await q(`UPDATE ${T('decks')} SET ${sets.join(', ')} WHERE profile_id = ? AND id = ?`, [...params, pid, id])).affectedRows > 0;
        },
        async remove(pid, id) { return (await q(`DELETE FROM ${T('decks')} WHERE profile_id = ? AND id = ?`, [pid, id])).affectedRows > 0; },
        /** A deck's keys with their device rows (hint, last used, revoked). */
        async keys(pid, deckId) {
            return (await q(`SELECT k.device_id, k.label, k.allowed, k.created_at, d.token_hint, d.last_seen_at, d.revoked_at FROM ${T('deck_keys')} k
                JOIN ${T('devices')} d ON d.id = k.device_id WHERE k.profile_id = ? AND k.deck_id = ? ORDER BY d.revoked_at IS NOT NULL, k.device_id DESC`, [pid, deckId]))
                .map((r) => ({ deviceId: Number(r.device_id), label: r.label, allowed: parse(r.allowed, null), createdAt: r.created_at, hint: r.token_hint, lastUsedAt: r.last_seen_at, revoked: !!r.revoked_at }));
        },
        async addKey(pid, deckId, deviceId, { label, allowed }) {
            await q(`INSERT INTO ${T('deck_keys')} (device_id, deck_id, profile_id, label, allowed) VALUES (?, ?, ?, ?, ?)`,
                [deviceId, deckId, pid, clean(label, DECK_LIMITS.name) || 'Phone', allowed ? JSON.stringify(allowed) : null]);
        },
        async setAllowed(pid, deviceId, allowed) {
            return (await q(`UPDATE ${T('deck_keys')} SET allowed = ? WHERE profile_id = ? AND device_id = ?`, [allowed ? JSON.stringify(allowed) : null, pid, deviceId])).affectedRows > 0;
        },
        async keyRow(deviceId) {
            const r = (await q(`SELECT device_id, deck_id, profile_id, label, allowed FROM ${T('deck_keys')} WHERE device_id = ?`, [deviceId]))[0];
            return r ? { deviceId: Number(r.device_id), deckId: Number(r.deck_id), profileId: Number(r.profile_id), label: r.label, allowed: parse(r.allowed, null) } : null;
        },
        async activeKeyCount(pid, deckId) {
            return Number((await q(`SELECT COUNT(*) AS n FROM ${T('deck_keys')} k JOIN ${T('devices')} d ON d.id = k.device_id WHERE k.profile_id = ? AND k.deck_id = ? AND d.revoked_at IS NULL`, [pid, deckId]))[0].n);
        },
    };
}

/** The buttons a key may press: all of them, or the ones on its list (ids no longer on the deck are ignored). */
export function allowedButtons(deck, keyRow) {
    const list = deck?.layout?.buttons || [];
    if (!Array.isArray(keyRow?.allowed)) return list;
    const ok = new Set(keyRow.allowed);
    return list.filter((b) => ok.has(b.id));
}

export function createDeckService({ dstore, store, engine, io, hub = null, ostore = null, now = () => Date.now(), runWaitMs = 8000 } = {}) {
    const within = (ms, p) => Promise.race([p, new Promise((ok) => { const t = setTimeout(() => ok(null), ms); t.unref?.(); })]);
    async function overlayTypes(pid) {
        if (!ostore) return new Map();
        try { return new Map((await ostore.list(pid)).map((o) => [o.id, o.type])); } catch { return new Map(); }
    }
    return {
        async issueKey(pid, deckId, { label = 'Phone', allowed = null } = {}) {
            const deck = await dstore.get(pid, deckId);
            if (!deck) return { ok: false, error: 'That deck does not exist.' };
            if ((await dstore.activeKeyCount(pid, deckId)) >= DECK_LIMITS.keys) return { ok: false, error: `A deck can have ${DECK_LIMITS.keys} keys. Revoke one first.` };
            const ids = new Set((deck.layout.buttons || []).map((b) => b.id));
            const list = Array.isArray(allowed) ? [...new Set(allowed.map(String))].filter((id) => ids.has(id)) : null;
            const key = newDeckKey();
            const name = clean(`Phone deck: ${deck.name} (${clean(label, 30) || 'Phone'})`, 100);
            const deviceId = await store.createDevice(pid, { kind: 'deck', name, tokenHash: hashSecret(key), tokenHint: tokenHint(key), capabilities: ['deck'] });
            await dstore.addKey(pid, deckId, deviceId, { label, allowed: list });
            return { ok: true, key, deviceId };
        },
        async resolve(key) {
            if (!isDeckKey(key)) return null;
            const device = await store.deviceByTokenHash(hashSecret(key));
            if (!device || device.kind !== 'deck') return null;
            const keyRow = await dstore.keyRow(device.id);
            if (!keyRow || keyRow.profileId !== device.profileId) return null;
            const profile = await store.getProfile(device.profileId);
            if (!profile || !profile.enabled) return null;
            const deck = await dstore.get(profile.id, keyRow.deckId);
            if (!deck) return null;
            return { device, profile, deck, keyRow };
        },
        /** What the phone draws: the grid, this key's buttons and whether Studio is connected (scene buttons light up for the scene on air). */
        view(r) {
            const studio = hub ? hub.connected(r.profile.id).find((d) => d.kind === 'studio') : null;
            const scene = studio?.state?.obs?.currentScene || null;
            return {
                deck: { name: r.deck.name, cols: r.deck.layout.cols, rows: r.deck.layout.rows }, key: { label: r.keyRow.label, limited: Array.isArray(r.keyRow.allowed) },
                buttons: allowedButtons(r.deck, r.keyRow).map((b) => ({ id: b.id, slot: b.slot, label: b.label, color: b.color, kind: b.kind, active: b.kind === 'scene' && !!scene && scene === b.scene })),
                studio: { connected: !!studio, obs: !!studio?.state?.obs?.connected, scene },
            };
        },
        async press(r, buttonId) {
            const b = allowedButtons(r.deck, r.keyRow).find((x) => x.id === String(buttonId || ''));
            if (!b) return { ok: false, status: 403, error: 'not_allowed', message: 'This key cannot press that button.' };
            if (b.kind === 'automation') {
                const a = await store.getAutomation(r.profile.id, b.automationId);
                if (!a) return { ok: false, status: 404, error: 'not_found', message: 'That automation was deleted.' };
                if (!a.enabled) return { ok: false, status: 409, error: 'disabled', message: 'That automation is turned off.' };
                const ev = { platform: 'studio', type: a.trigger_type, channelId: null, user: null, amount: null, currency: null, message: null,
                    metadata: { via: 'deck', deck: r.deck.id, button: b.id, key: r.keyRow.label }, raw: null, occurredAt: new Date(now()), dedupeKey: null };
                const running = engine.runAutomation(r.profile, a, ev, { source: 'deck', manual: true });
                running.catch(() => {});
                const out = await within(runWaitMs, running);
                return { ok: true, status: 200, result: out ? out.status : 'running', message: out ? (out.status === 'ok' ? 'Done.' : `Ran: ${out.status}.`) : 'Running.' };
            }
            const types = b.kind === 'overlay' ? await overlayTypes(r.profile.id) : new Map();
            const action = studioAction(b, (id) => types.get(id) || null);
            if (!action) return { ok: false, status: 409, error: 'no_source', message: 'That overlay was deleted.' };
            const d = await io.dispatch({ profileId: r.profile.id, runId: null, target: 'studio', capability: action.capability, actionType: action.actionType, params: action.params, queueSeconds: 15 });
            if (d.status === 'sent') return { ok: true, status: 200, result: 'sent', message: 'Sent to CertiFried Studio.' };
            if (d.status === 'queued') return { ok: true, status: 202, result: 'queued', message: 'Waiting for CertiFried Studio (15 s).' };
            return { ok: false, status: 409, error: 'no_studio', message: 'CertiFried Studio is not connected.' };
        },
    };
}

export default { DECK_PREFIX, DECK_LIMITS, DECK_KINDS, DECK_KIND_LABEL, DECK_COLORS, newDeckKey, isDeckKey, newButtonId, validateDeck, studioAction, createDeckStore, allowedButtons, createDeckService };
