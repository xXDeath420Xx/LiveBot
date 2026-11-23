/*
 * Stream bot wave 3 (W3.4, E55): the "Webhook received" trigger. Every automation with that trigger has its own address,
 * POST /stream/bot/hook/<key> (dashboard/routes/stream-bot-hooks.js). The key lives in the automation's trigger_config.hook
 * ({ key, secret? }); with a secret, callers sign the body: X-CertiFried-Signature: sha256=<hex HMAC-SHA256 of the raw body>.
 *
 *   validateHookOption(raw, err)         trigger option `hook` (conditions.js registerTriggerOption)
 *   newHookKey()                         a fresh key (the editor makes one in the browser the same way)
 *   verifySignature(secret, raw, header) constant-time check (sha256=hex or hex)
 *   parseBody(raw, contentType)          JSON, form fields or plain text → { body: { … } , text }
 *   hookEvent(key, parsed)               the normalised event (platform 'bot', type 'webhook.in', metadata.hook = hookId(key))
 *   hookVars                             registerTemplateVars input: {webhook.body} and {args.<field>} for each top-level field
 *   createHookFinder({ db, prefix })     find(key) → [{ profileId, automationId, secret }] (enabled automations only)
 *
 * The body's top-level fields become {args.<field>} (names lower-cased to letters, numbers and _, at most 30 fields, each value
 * at most 500 characters; nested values as JSON) and the event detail body.<field> for If steps and conditions.
 * Tested in tests/stream-bot-wave3.test.js.
 */
import crypto from 'node:crypto';
import { hookId } from './events.js';

export const HOOK_KEY = /^[A-Za-z0-9_-]{24,64}$/;
export const MAX_FIELDS = 30;
export const VALUE_MAX = 500;

export const newHookKey = () => crypto.randomBytes(24).toString('base64url');

export function validateHookOption(raw, err) {
    if (raw == null || raw === '') return null;
    const key = String(raw.key ?? '').trim();
    if (!HOOK_KEY.test(key)) { err('Webhook received: make an address first (the New address button).'); return null; }
    const out = { key };
    const secret = String(raw.secret ?? '').trim();
    if (secret) {
        if (!HOOK_KEY.test(secret)) err('Webhook received: the signing secret is 24 to 64 letters, numbers, - or _.');
        else out.secret = secret;
    }
    return out;
}

export function verifySignature(secret, raw, header) {
    const given = String(header || '').trim().replace(/^sha256=/i, '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(given)) return false;
    const want = crypto.createHmac('sha256', String(secret)).update(raw || Buffer.alloc(0)).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(want, 'hex'), Buffer.from(given, 'hex'));
}

const fieldName = (k) => String(k).toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 32);
const fieldValue = (v) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)).slice(0, VALUE_MAX);

export function parseBody(raw, contentType = '') {
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
    let obj = null;
    if (/json/i.test(contentType) || /^\s*[[{]/.test(text)) { try { obj = JSON.parse(text); } catch { obj = null; } }
    else if (/x-www-form-urlencoded/i.test(contentType)) obj = Object.fromEntries(new URLSearchParams(text));
    const body = {};
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [k, v] of Object.entries(obj).slice(0, MAX_FIELDS)) { const n = fieldName(k); if (n && !(n in body)) body[n] = fieldValue(v); }
    } else if (Array.isArray(obj)) body.items = fieldValue(obj);
    else if (text.trim()) body.text = text.trim().slice(0, VALUE_MAX);
    return { body, text: text.slice(0, 1000) };
}

export function hookEvent(key, parsed) {
    return {
        platform: 'bot', type: 'webhook.in', channelId: null, user: null, amount: null, currency: null,
        message: parsed.text || null, metadata: { hook: hookId(key), body: parsed.body }, raw: null, occurredAt: new Date(), dedupeKey: null,
    };
}

export const hookVars = {
    names: ['webhook.body'],
    vars: [
        { token: '{webhook.body}', description: 'Webhook received: the body as it came (JSON or text, up to 1000 characters)' },
        { token: '{args.field}', description: 'Webhook received: a top-level field of the JSON body, such as {args.title}' },
    ],
    values({ ev }) {
        if (ev?.type !== 'webhook.in') return {};
        const out = { 'webhook.body': String(ev.message || '') };
        for (const [k, v] of Object.entries(ev.metadata?.body || {})) out[`args.${k}`] = String(v);
        return out;
    },
};

export function createHookFinder({ db, prefix = 'stream_bot_' } = {}) {
    const T = (n) => `\`${prefix}${n}\``;
    return {
        async find(key) {
            if (!HOOK_KEY.test(String(key || ''))) return [];
            const [rows] = await db.query(`SELECT a.id, a.profile_id, a.trigger_config FROM ${T('automations')} a JOIN ${T('profiles')} p ON p.id = a.profile_id
                WHERE a.trigger_type = 'webhook.in' AND a.enabled = 1 AND p.enabled = 1`);
            const out = [];
            for (const r of rows) {
                let cfg = r.trigger_config;
                if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg); } catch { cfg = {}; } }
                const k = String(cfg?.hook?.key || '');
                if (k.length === String(key).length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(String(key)))) {
                    out.push({ profileId: Number(r.profile_id), automationId: Number(r.id), secret: cfg.hook.secret || null });
                }
            }
            return out;
        },
    };
}

export default { HOOK_KEY, newHookKey, validateHookOption, verifySignature, parseBody, hookEvent, hookVars, createHookFinder };
