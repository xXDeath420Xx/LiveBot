/*
 * Stream bot wave 4b: custom HTML widgets (parity W22: StreamElements custom widgets, Streamlabs custom HTML/CSS/JS).
 * The owner approved them on 2026-11-21. The streamer's own HTML, CSS and JavaScript run ONLY inside a sandboxed frame.
 *
 * How it fits together
 *   OBS opens the overlay page /stream/bot/overlay/widget/<overlay key> (our own code, the normal overlay page). That page
 *   ("the host", public/js/stream-bot-overlay-ext.js) holds an <iframe sandbox="allow-scripts"> whose src is
 *   /stream/bot/widget-frame/<overlay id>/<frame token> (frameRoute below; WIDGET_FRAME_ORIGIN can move it to its own host).
 *   The frame gets nothing but its document; the host passes it events, chat lines and channel values with postMessage.
 *
 * Threat model (the streamer writes or pastes the code; a pasted widget may be hostile)
 *   Cookies and the dashboard   sandbox without allow-same-origin gives the frame an opaque origin: document.cookie and
 *                               localStorage throw, it cannot touch the host page or any other CertiFried page, and every
 *                               request it makes is cross-site (the session cookie is SameSite=Lax and HttpOnly, so it is
 *                               never attached). The response also carries the CSP `sandbox allow-scripts` directive, so the
 *                               document is sandboxed even if something embeds it without the attribute or opens it directly.
 *   Talking to anything         CSP connect-src 'none' (no fetch, XHR, WebSocket, EventSource, beacon), form-action 'none',
 *                               frame-src/child-src/worker-src 'none', no allow-popups / allow-forms / allow-top-navigation /
 *                               allow-modals: it cannot send data anywhere, open windows or move the page. Images, video and
 *                               fonts load only from data:/blob: and this widget's own media path (the streamer's uploads and
 *                               chat emotes through this server), so there is no third-party request to leak data through.
 *   Phishing on our domain      the frame route answers only when the browser says it is loading an iframe
 *                               (Sec-Fetch-Dest: iframe) and only inside our overlay pages (frame-ancestors), so a link to it
 *                               shows nothing; it is never a page someone can be sent to.
 *   The host page               it accepts one message from the frame ('ready', from its own iframe's window only) and never
 *                               reads anything else from it; what it sends is plain data (structured clone), never HTML.
 *   What the frame can see      the profile's live events and chat (already public on stream), channel values ({sdb:…}) when
 *                               the streamer ticks it, its own field values and the names of the streamer's uploads. No
 *                               tokens, keys, viewer ids beyond public logins, or anything from other profiles.
 *   Abuse and load              64 000 characters of HTML, 32 000 of CSS, 64 000 of JavaScript, 128 KB in all, 20 fields
 *                               (types-wave4b.js); a runaway script only burns the OBS source it runs in.
 *   Moderation                  a super admin can switch one widget, or every widget, off at once (moderation store below,
 *                               /super-admin/widgets). Open pages reload and show nothing while it is off.
 *
 *   frameToken(keyHashHex)                  the frame's URL secret: SHA-256 of the overlay key's hash (one-way, so the frame
 *                                           cannot learn the overlay key from its own address; a new address changes it)
 *   frameCsp({ mediaBase, ancestors })      the frame's Content-Security-Policy
 *   frameDocument(cfg, { mediaBase, hostOrigins })   the HTML the frame route sends
 *   widgetEvent(ev) / widgetChat(message)   what an event or chat line looks like inside the frame
 *   createWidgetModeration({ db, prefix })  blocked(overlayId) / block / unblock / setAll / list (stream_bot_widget_moderation)
 *   widgetPlugin({ moderation, store, media, now })   the overlay service plugin for type 'widget'
 * Tested in tests/stream-bot-wave4b.test.js (CSP, document, gate, plugin) and checked in a headless browser (wave4b-report.md).
 */
import crypto from 'node:crypto';
import { parseWidgetFields, widgetBytes, WIDGET_CODE_LIMITS } from '../overlays/types-wave4b.js';

export const FRAME_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/**
 * The custom widget API (Wave D #59; documented on /studio/web/widget-api): what window.CertiFried offers inside the frame and
 * the messages it can receive. tests/wave-d-widget-api.test.js holds the bootstrap and the docs page to this list.
 */
export const WIDGET_API = Object.freeze({
    methods: Object.freeze(['on', 'off', 'field', 'value', 'media', 'handle', 'fields']),
    events: Object.freeze(['ready', 'event', 'chat', 'chat_remove', 'variable', 'alert', 'alert_end', 'goal', 'call']),
});
export const frameToken = (keyHashHex) => crypto.createHash('sha256').update(`cf-widget-frame:v1:${String(keyHashHex)}`).digest('base64url');
export const tokenMatches = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/** Where widget frames are served from: WIDGET_FRAME_ORIGIN (its own host, once set up) or the dashboard's own origin. */
export function frameOrigin(env = process.env) {
    const o = String(env.WIDGET_FRAME_ORIGIN || '').trim().replace(/\/+$/, '');
    return /^https:\/\/[a-z0-9.-]+(:\d{2,5})?$/i.test(o) ? o : '';
}
export const framePath = (overlayId, token) => `/stream/bot/widget-frame/${Number(overlayId)}/${token}`;
export const mediaPath = (overlayId, token) => `/stream/bot/widget-media/${Number(overlayId)}/${token}/`;

const csv = (list) => [...new Set(list.filter(Boolean))].join(' ');
/** mediaBase: absolute https origin + mediaPath(); ancestors: the origins allowed to frame it (the overlay host). */
export function frameCsp({ mediaBase, ancestors = [] }) {
    const media = /^https?:\/\/[^\s;,']+\/stream\/bot\/widget-media\/\d+\/[A-Za-z0-9_-]{43}\/$/.test(String(mediaBase)) ? mediaBase : '';
    const anc = ancestors.filter((a) => /^https?:\/\/[a-z0-9.-]+(:\d{2,5})?$/i.test(a));
    return [
        'sandbox allow-scripts',
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline'",
        `img-src ${csv(['data:', 'blob:', media])}`,
        `media-src ${csv(['data:', 'blob:', media])}`,
        'font-src data:',
        "connect-src 'none'", "frame-src 'none'", "child-src 'none'", "worker-src 'none'", "object-src 'none'", "manifest-src 'none'",
        "base-uri 'none'", "form-action 'none'",
        `frame-ancestors ${anc.length ? anc.join(' ') : "'none'"}`,
    ].join('; ');
}
export const FRAME_HEADERS = Object.freeze({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), bluetooth=(), payment=(), clipboard-read=(), clipboard-write=(), display-capture=(), fullscreen=(), midi=(), publickey-credentials-get=(), screen-wake-lock=(), xr-spatial-tracking=()',
});
/** The browser says it is loading a frame. Everything else (a link opened directly, an <img>, a fetch) gets nothing. */
export const isFrameRequest = (headers = {}) => String(headers['sec-fetch-dest'] || '').toLowerCase() === 'iframe';

// The script the frame starts with: window.CertiFried. It trusts messages only from its parent window and the host origin.
const BOOTSTRAP = `(function(){'use strict';
var H=__HOSTS__,F=__FIELDS__,B=__MEDIA__,L={},N={},D={fields:{},values:{},media:[]},R=false;
F.forEach(function(f){D.fields[f.name]=f.value;});
function emit(t,d){(L[t]||[]).slice().forEach(function(fn){try{fn(d);}catch(e){setTimeout(function(){throw e;});}});}
function abs(src){src=String(src||'');return /^img\\/[a-z0-9-]{2,20}\\/[A-Za-z0-9_.\\/-]{1,300}$/.test(src)?B+src:'';}
window.CertiFried=Object.freeze({
 on:function(t,fn){if(typeof fn==='function'){(L[t]=L[t]||[]).push(fn);if(t==='ready'&&R)fn(D);}return this;},
 off:function(t,fn){L[t]=(L[t]||[]).filter(function(x){return x!==fn;});return this;},
 field:function(n){return Object.prototype.hasOwnProperty.call(D.fields,n)?D.fields[n]:'';},
 value:function(k){return Object.prototype.hasOwnProperty.call(D.values,k)?D.values[k]:'';},
 media:function(n){n=String(n||'').toLowerCase();for(var i=0;i<D.media.length;i++){if(D.media[i].name.toLowerCase()===n)return B+'media/'+D.media[i].id;}return '';},
 handle:function(n,fn){if(typeof n==='string'&&/^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(n)){if(typeof fn==='function')N[n]=fn;else delete N[n];}return this;},
 get fields(){return Object.assign({},D.fields);}
});
window.addEventListener('message',function(e){
 if(e.source!==window.parent||H.indexOf(e.origin)<0)return;
 var m=e.data;if(!m||m.cf!==1||typeof m.kind!=='string')return;
 if(m.kind==='hello'){D.values=m.values||{};D.media=Array.isArray(m.media)?m.media:[];R=true;emit('ready',D);return;}
 if(m.kind==='variable'){D.values[m.key]=m.value;emit('variable',{key:m.key,value:m.value});return;}
 if(m.kind==='chat'&&m.chat&&Array.isArray(m.chat.parts)){m.chat.parts.forEach(function(p){if(p.src)p.src=abs(p.src);});}
 if(m.kind==='call'&&m.call&&typeof m.call.name==='string'&&Object.prototype.hasOwnProperty.call(N,m.call.name)){try{N[m.call.name](m.call.value);}catch(x){setTimeout(function(){throw x;});}}
 if(m.kind==='alert'&&m.alert&&m.alert.media){var ms=String(m.alert.media.src||'');m.alert.media.src=/^media\\/[0-9a-f]{16}$/.test(ms)?B+ms:'';}
 emit(m.kind,m[m.kind]!==undefined?m[m.kind]:m);
});
try{window.parent.postMessage({cf:1,kind:'ready'},'*');}catch(e){}
})();`;

const LS = String.fromCharCode(0x2028); const PS = String.fromCharCode(0x2029);
const BS = String.fromCharCode(92);   // a backslash: JSON escapes written into the frame's own script
const json = (v) => JSON.stringify(v).split('<').join(`${BS}u003c`).split(LS).join(`${BS}u2028`).split(PS).join(`${BS}u2029`);

/** The frame's document: our bootstrap first, then the streamer's CSS, HTML and JavaScript as they wrote them. */
export function frameDocument(cfg = {}, { mediaBase = '', hostOrigins = [], metaCsp = null } = {}) {
    const fields = parseWidgetFields(cfg.fields);
    const boot = BOOTSTRAP.replace('__HOSTS__', json(hostOrigins)).replace('__FIELDS__', json(fields)).replace('__MEDIA__', json(mediaBase));
    const csp = metaCsp ? `<meta http-equiv="Content-Security-Policy" content="${String(metaCsp).replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)}">` : '';
    return `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">${csp}<meta name="referrer" content="no-referrer">`
        + '<style>html,body{margin:0;width:1920px;height:1080px;overflow:hidden;background:transparent}</style>'
        + `<script>${boot}</script>`
        + `<style>${String(cfg.css || '')}</style></head><body>${String(cfg.html || '')}`
        + `<script>${String(cfg.js || '')}\n</script></body></html>`;
}
/**
 * The alert editor's "Preview my code" (Studio Web gaps part 3): the same document as the real frame, for UNSAVED code, to be
 * shown in <iframe sandbox="allow-scripts" srcdoc> on the editor page. A srcdoc frame has no response headers, so the frame's
 * policy goes in a <meta> instead (everything but sandbox and frame-ancestors, which the sandbox attribute and the editor
 * page itself cover). The editor feeds it one sample alert with postMessage, as the overlay page does; nothing is saved
 * and nothing reaches the live overlay.
 */
export function previewMetaCsp(mediaBase = '') {
    return frameCsp({ mediaBase }).split('; ').filter((d) => !/^(sandbox|frame-ancestors)\b/.test(d)).join('; ');
}
export function codePreviewDocument(code = {}, { mediaBase = '', hostOrigins = [] } = {}) {
    const c = { html: String(code?.html || ''), css: String(code?.css || ''), js: String(code?.js || '') };
    return frameDocument(c, { mediaBase, hostOrigins, metaCsp: previewMetaCsp(mediaBase) });
}
/** What the streamer's code gets for one alert: the overlay page's codedAlert (public/js/stream-bot-overlay.js), server side. */
export function codedAlertView(a = {}) {
    return {
        id: String(a.id || ''), key: String(a.key || ''), label: String(a.label || ''), title: String(a.title || ''), name: a.name ? String(a.name) : null,
        detail: String(a.detail || ''), message: String(a.message || ''), layout: String(a.layout || ''), animation: String(a.animation || ''), exit: String(a.exit || ''),
        durationMs: Number(a.durationMs) || 6000, amount: a.amount == null ? null : Number(a.amount), variation: a.variation == null ? null : Number(a.variation),
        test: !!a.test, replay: !!a.replay, media: a.media && a.media.src ? { kind: a.media.kind === 'video' ? 'video' : 'image', src: String(a.media.src) } : null,
    };
}

/** A blank, harmless document (widget switched off, too large, unknown). */
export const BLANK_FRAME = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><style>html,body{margin:0;background:transparent}</style></head><body></body></html>';

const s = (v, max) => (v == null ? null : String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max));
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
/** An event as the frame sees it: public stream data only (no raw payload, no internal ids). */
export function widgetEvent(ev, text = '') {
    const m = ev?.metadata || {};
    return {
        type: s(ev?.type, 40), platform: s(ev?.platform, 16), text: s(text, 300) || '',
        user: ev?.user ? { name: s(ev.user.name, 60), login: s(ev.user.login, 60), roles: Array.isArray(ev.user.roles) ? ev.user.roles.filter((r) => /^[a-z_]{1,20}$/.test(r)).slice(0, 8) : [] } : null,
        amount: num(ev?.amount), currency: s(ev?.currency, 12), message: s(ev?.message, 500),
        tier: s(m.tier, 10), months: num(m.months), count: num(m.count), reward: s(m.reward, 100), viewers: num(m.viewers),
        at: new Date(ev?.occurredAt || Date.now()).toISOString(), test: !!ev?.test,
    };
}
/** A chat line as the frame sees it: name, colour, roles, and text and emote parts (emote pictures through this server). */
export function widgetChat(msg) {
    return {
        id: s(msg?.id, 80), platform: s(msg?.platform, 16), name: s(msg?.name, 60), login: s(msg?.login, 60), color: /^#[0-9a-f]{6}$/i.test(String(msg?.color || '')) ? msg.color : null,
        roles: Array.isArray(msg?.badges) ? [...new Set(msg.badges.map((b) => b?.role).filter((r) => /^[a-z_]{1,20}$/.test(String(r || ''))))].slice(0, 8) : [],
        text: s((msg?.parts || []).map((p) => (p.t === 'text' ? p.v || p.text || '' : p.alt || '')).join(''), 600) || s(msg?.text, 600) || '',
        parts: (msg?.parts || []).slice(0, 80).map((p) => (p.t === 'emote' ? { t: 'emote', alt: s(p.alt, 60), src: /^img\/[a-z0-9-]{2,20}\//.test(String(p.src || '')) ? String(p.src).slice(0, 300) : '' } : { t: 'text', v: s(p.v ?? p.text, 600) || '' })),
    };
}

export function createWidgetModeration({ db, prefix = 'stream_bot_', now = () => Date.now(), cacheMs = 15_000 } = {}) {
    if (!/^[a-z0-9_]{1,30}$/.test(prefix)) throw new Error('bad table prefix');
    const T = `\`${prefix}widget_moderation\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    let snap = null;   // { at, map: Map(overlayId -> row) }
    async function load() {
        if (snap && now() - snap.at < cacheMs) return snap.map;
        let rows = [];
        try { rows = await q(`SELECT overlay_id, blocked_by, reason, blocked_at FROM ${T}`); } catch { rows = []; }
        snap = { at: now(), map: new Map(rows.map((r) => [Number(r.overlay_id), { by: r.blocked_by, reason: r.reason || '', at: r.blocked_at }])) };
        return snap.map;
    }
    const clean = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').trim().slice(0, 300);
    return {
        /** { all, row } when the widget is switched off (or every widget is), else null. */
        async blocked(overlayId) {
            const m = await load();
            if (m.has(0)) return { all: true, ...m.get(0) };
            return m.has(Number(overlayId)) ? { all: false, ...m.get(Number(overlayId)) } : null;
        },
        /** Synchronous view of the last snapshot (pageConfig): true while blocked as far as is known. */
        blockedNow(overlayId) { const m = snap?.map; return !!(m && (m.has(0) || m.has(Number(overlayId)))); },
        async block(overlayId, by, reason) {
            await q(`INSERT INTO ${T} (overlay_id, blocked_by, reason) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE blocked_by = VALUES(blocked_by), reason = VALUES(reason), blocked_at = CURRENT_TIMESTAMP`,
                [Number(overlayId), String(by).slice(0, 32), clean(reason)]);
            snap = null;
        },
        async unblock(overlayId) { await q(`DELETE FROM ${T} WHERE overlay_id = ?`, [Number(overlayId)]); snap = null; },
        async list() { return [...(await load()).entries()].map(([id, r]) => ({ overlayId: id, ...r })); },
        refresh() { snap = null; return load(); },
    };
}

/** The code an alert box runs (general.code) when it is switched on, else null. */
export function alertCodeOf(config) {
    const code = config?.general?.code;
    return code && typeof code === 'object' && (code.enabled === true || code.enabled === 'true') ? { html: String(code.html || ''), css: String(code.css || ''), js: String(code.js || '') } : null;
}

/** Every custom widget, and every alert box with its own code switched on (super-admin page): profile, name, sizes, when saved, switched off or not. */
export async function listWidgets(db, prefix = 'stream_bot_', { limit = 500 } = {}) {
    const [rows] = await db.query(`SELECT o.id, o.profile_id, o.type, o.name, o.config, o.updated_at, o.last_seen_at, p.display_name, p.owner_discord_id
        FROM \`${prefix}overlays\` o JOIN \`${prefix}profiles\` p ON p.id = o.profile_id WHERE o.type IN ('widget', 'alerts') ORDER BY o.updated_at DESC LIMIT ${Math.min(2000, Math.max(1, Number(limit) || 500))}`);
    return rows.flatMap((r) => {
        let c = {};
        try { c = typeof r.config === 'string' ? JSON.parse(r.config) : (r.config || {}); } catch { c = {}; }
        if (r.type === 'alerts') { c = alertCodeOf(c); if (!c) return []; }
        return [{ id: Number(r.id), profileId: Number(r.profile_id), profileName: r.display_name || null, ownerId: r.owner_discord_id ? String(r.owner_discord_id) : null, name: r.name,
            kind: r.type === 'alerts' ? 'alerts' : 'widget',
            bytes: widgetBytes(c), html: String(c.html || ''), css: String(c.css || ''), js: String(c.js || ''), updatedAt: r.updated_at, lastSeenAt: r.last_seen_at }];
    });
}

/**
 * The overlay row and its key hash for the frame and media routes: a widget, or an alert box (its custom code, Studio Web hub
 * 2026-11-22), of an enabled profile. `type` says which; the frame route reads the code from the right place.
 */
export async function widgetRow(db, overlayId, prefix = 'stream_bot_') {
    const [rows] = await db.query(`SELECT o.id, o.profile_id, o.type, o.key_hash, o.config FROM \`${prefix}overlays\` o JOIN \`${prefix}profiles\` p ON p.id = o.profile_id
        WHERE o.id = ? AND o.type IN ('widget', 'alerts') AND p.enabled = 1 LIMIT 1`, [Number(overlayId)]);
    const r = rows[0];
    if (!r) return null;
    let config = {};
    try { config = typeof r.config === 'string' ? JSON.parse(r.config) : (r.config || {}); } catch { config = {}; }
    return { id: Number(r.id), profileId: Number(r.profile_id), type: r.type === 'alerts' ? 'alerts' : 'widget', keyHash: String(r.key_hash), config, token: frameToken(r.key_hash) };
}

const SAMPLE = { platform: 'twitch', type: 'cheer', user: { id: '100000001', login: 'maplefan_88', name: 'MapleFan_88', roles: ['subscriber'] }, amount: 500, currency: 'bits', message: 'Good luck on the boss', metadata: {}, test: true };

export function widgetPlugin({ moderation, store = null, media = null, describe = (ev) => ev?.type || '' } = {}) {
    let svc = null;
    const open = (pid) => (svc ? svc.forProfile(pid).filter((e) => e.overlay.type === 'widget' && e.clients.size) : []);
    const post = (e, msg) => { if (!moderation?.blockedNow(e.overlay.id)) svc.sendAll(e, 'ext', msg); };
    return {
        types: ['widget'],
        bind(service) { svc = service; moderation?.refresh?.().catch?.(() => {}); },
        /** The host page never receives the code itself: it loads the frame by URL. */
        pageConfig(o, cfg) {
            delete cfg.html; delete cfg.css; delete cfg.js; delete cfg.fields;
            cfg.blocked = !!moderation?.blockedNow(o.id);
            cfg.bytes = widgetBytes(o.config || {});
        },
        async initialState(o) {
            const blocked = moderation ? await moderation.blocked(o.id) : null;
            if (blocked) return { blocked: true };
            const out = { blocked: false, values: {}, media: [] };
            if (o.config?.variables && store?.listVariables) {
                try { for (const v of await store.listVariables(o.profileId, { owner: 'server', limit: 100 })) out.values[String(v.key_name)] = String(v.value_text ?? '').slice(0, 500); } catch { /* none */ }
            }
            if (media) { try { out.media = (await media.list(o.profileId)).slice(0, 200).map((m) => ({ name: m.name, id: m.id, kind: m.kind })); } catch { /* none */ } }
            return out;
        },
        test() { return { cf: 1, kind: 'event', event: widgetEvent(SAMPLE, describe(SAMPLE)) }; },
        onEvent(pid, ev) {
            const list = open(pid);
            if (!list.length || !ev || ev.test) return;
            for (const e of list) {
                const c = e.overlay.config || {};
                if (ev.type === 'variable.changed') {
                    if (c.variables && ev.metadata?.scope === 'channel') post(e, { cf: 1, kind: 'variable', key: String(ev.metadata.key || '').slice(0, 64), value: String(ev.metadata.value ?? '').slice(0, 500) });
                } else if (ev.type !== 'chat' && c.events) post(e, { cf: 1, kind: 'event', event: widgetEvent(ev, describe(ev)) });
            }
        },
        /** Wave D: a goal moved (the overlay service's onGoal hook): widgets that take events get its progress and tiers. */
        onGoal(pid, g) {
            if (!g) return;
            const goal = { id: Number(g.id) || 0, title: s(g.config?.title, 80) || '', current: num(g.current) ?? 0, target: num(g.config?.target) ?? 0,
                tiers: (Array.isArray(g.config?.tiers) ? g.config.tiers : []).slice(0, 10).map((t) => ({ at: num(t.at) ?? 0, label: s(t.label, 40) || '', reached: (num(g.current) ?? 0) >= (num(t.at) ?? 0) })) };
            for (const e of open(pid)) if (e.overlay.config?.events) post(e, { cf: 1, kind: 'goal', goal });
        },
        wantsChat() { return !!svc && svc.all().some((e) => e.overlay.type === 'widget' && e.clients.size && e.overlay.config?.chat); },
        onChat(pid, r) {
            const list = open(pid).filter((e) => e.overlay.config?.chat);
            if (!list.length || !r) return;
            let msg = null;
            if (r.kind === 'message') msg = { cf: 1, kind: 'chat', chat: widgetChat(r.message) };
            else if (r.kind === 'delete') msg = { cf: 1, kind: 'chat_remove', chat_remove: { id: String(r.id || '').slice(0, 80) } };
            else if (r.kind === 'clear_user') msg = { cf: 1, kind: 'chat_remove', chat_remove: { platform: r.platform, userId: String(r.userId || '').slice(0, 40) } };
            else if (r.kind === 'clear') msg = { cf: 1, kind: 'chat_remove', chat_remove: { all: true } };
            if (msg) for (const e of list) post(e, msg);
        },
    };
}

export const WIDGET_LIMITS = WIDGET_CODE_LIMITS;
export default { WIDGET_API, frameToken, tokenMatches, frameOrigin, framePath, mediaPath, frameCsp, frameDocument, BLANK_FRAME, FRAME_HEADERS, isFrameRequest, widgetEvent, widgetChat,
    createWidgetModeration, listWidgets, widgetRow, widgetPlugin, alertCodeOf, WIDGET_LIMITS };
