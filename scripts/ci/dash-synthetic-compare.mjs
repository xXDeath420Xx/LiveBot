#!/usr/bin/env node
/*
 * scripts/ci/dash-synthetic-compare.mjs: the synthetic half of the cf-dashboard shadow comparison (reliability phase 3).
 *
 * Real signed-in traffic on the dashboard is too sparse to prove cf-dashboard by the edge's shadow copies alone. This
 * replays GET requests, as a signed-in test session, to BOTH dashboard backends on STAGING (the in-process dashboard
 * of the staging bot, and a cf-dashboard instance fed by the staging bot bridge) and compares status, redirect target,
 * content type and body shape. Every outcome is appended to the log scripts/dash-flip-check.sh reads, as a path
 * template (no query strings, cookies or bodies), tagged with the commit both backends ran.
 *
 *   node scripts/ci/dash-synthetic-compare.mjs --env /srv/staging/certifried/.env \
 *        --a http://127.0.0.1:13001 --b http://127.0.0.1:13013 --fixture /srv/staging/certifried/data/offline-fixture.json \
 *        --sha <commit> --log /home/death/CertiFriedUtility/logs/dash-synthetic.log [--max 400] [--rps 4]
 *
 * The test session is a row in the STAGING session table (tokes_web_sessions) for the fixture's session user, signed
 * with staging's SESSION_SECRET, deleted again at the end. Refuses any database whose name does not look like
 * staging's, and any backend that is not on 127.0.0.1. GET only; links that look like actions are never followed.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { BOT_ONLY } from '../../services/edge/edge.js';   // routes cf-edge never sends to cf-dashboard: not compared

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };

// ------------------------------------------------------------------ pure helpers (tests/dash-synthetic-compare.test.js)
export const ACTION_WORDS = /(^|\/)(logout|log-out|signout|sign-out|auth|oauth|callback|login|delete|remove|unlink|disconnect|revoke|leave|reset|purge|kick|ban|unban|clear|toggle|enable|disable|approve|deny|reject|install|uninstall|invite|connect|link|subscribe|unsubscribe|claim|redeem|run|trigger|test|send|post|restart|refresh|sync|import|export|download|downloads|switch|impersonate|stop|start)(\/|$|-)/i;
const ASSET = /\.(css|js|mjs|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|mp3|mp4|webm|json|txt|xml|zip|exe|yml)$/i;
const ASSET_DIR = /^\/(img|icons|fonts|backgrounds|uploads|css|js|vendor|static|assets|media|sounds|widgets|overlay|overlays)(\/|$)/;

/** "/manage/123456789012345678/streams" -> "/manage/:guildId/streams" (the log never holds ids or queries). */
const PAGE_PARAM = /[?&]page=([a-z0-9-]{1,60})(?:&|#|$)/i;   // /manage/:guildId?page=<name>: one page per name
const pageOf = (p) => String(p).match(PAGE_PARAM)?.[1] || null;

export function templateOf(p, guildIds = []) {
    const page = pageOf(p);
    let t = String(p).split('?')[0].split('#')[0];
    if (page) return templateOf(t, guildIds) + `?page=${page}`;
    for (const g of guildIds) t = t.split(`/${g}`).join('/:guildId');
    return t.replace(/\/\d{15,21}(?=\/|$)/g, '/:id').replace(/\/[0-9a-f]{12,}(?=\/|$)/gi, '/:hex').replace(/\/\d+(?=\/|$)/g, '/:n');
}

/** Same-origin GET links worth replaying from a page. */
export function linksIn(html, { base = '/' } = {}) {
    const out = new Set();
    for (const m of String(html).matchAll(/href\s*=\s*"(\/[^"#?\s]*)([^"]*)"/gi)) {
        const p = m[1];
        if (p.startsWith('//') || ASSET.test(p) || ASSET_DIR.test(p) || ACTION_WORDS.test(p)) continue;
        const page = pageOf(m[2].replace(/&amp;/g, '&'));
        const base = p.replace(/\/+$/, '') || '/';
        out.add(page && !ACTION_WORDS.test(`/${page}`) ? `${base}?page=${page}` : base);
    }
    return [...out];
}

/** /api/... GET literals in a page's inline scripts; `${…}` inside a guild path becomes that guild. */
export function apiLiteralsIn(html, guildId = null) {
    const out = new Set();
    for (const m of String(html).matchAll(/['"`](\/api\/[A-Za-z0-9_\-/${}.]+)['"`]/g)) {
        let p = m[1];
        if (p.includes('${')) {
            if (!guildId) continue;
            p = p.replace(/\$\{[^}]*\}/, guildId);
            if (p.includes('${')) continue;
        }
        if (ACTION_WORDS.test(p) || ASSET.test(p)) continue;
        out.add(p.replace(/\/+$/, ''));
    }
    return [...out];
}

const count = (html, re) => (String(html).match(re) || []).length;
/** What two answers must share: tag counts within tolerance, same title; JSON: same top-level keys. */
export function shapeOf(body, type) {
    if (/json/.test(type)) {
        try {
            const j = JSON.parse(body);
            if (Array.isArray(j)) return { kind: 'json-array', len: j.length };
            return { kind: 'json', keys: Object.keys(j || {}).sort().join(',') };
        } catch { return { kind: 'json-invalid' }; }
    }
    if (/html/.test(type)) {
        const title = (String(body).match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim();
        return {
            kind: 'html', title,
            forms: count(body, /<form\b/gi), inputs: count(body, /<(input|select|textarea)\b/gi), buttons: count(body, /<button\b/gi),
            headings: count(body, /<h[1-3]\b/gi), tables: count(body, /<table\b/gi), links: count(body, /<a\b/gi),
        };
    }
    return { kind: 'other' };
}
const near = (a, b, pct = 0.1, abs = 3) => Math.abs(a - b) <= Math.max(abs, Math.max(a, b) * pct);

/** match | status | redirect | type | shape | size, the edge's vocabulary plus redirect/shape. */
export function compareAnswers(a, b) {
    if (a.error || b.error) return { outcome: 'error', detail: a.error || b.error };
    if (a.status !== b.status) return { outcome: 'status' };
    if (a.status >= 300 && a.status < 400 && (a.location || '') !== (b.location || '')) return { outcome: 'redirect', detail: `${a.location} vs ${b.location}` };
    const ta = (a.type || '').split(';')[0], tb = (b.type || '').split(';')[0];
    if (ta !== tb) return { outcome: 'type', detail: `${ta} vs ${tb}` };
    const sa = shapeOf(a.body, ta), sb = shapeOf(b.body, tb);
    if (sa.kind === 'html') {
        if (sa.title !== sb.title) return { outcome: 'shape', detail: `title "${sa.title}" vs "${sb.title}"` };
        for (const k of ['forms', 'inputs', 'buttons', 'headings', 'tables', 'links']) {
            if (!near(sa[k], sb[k])) return { outcome: 'shape', detail: `${k} ${sa[k]} vs ${sb[k]}` };
        }
    } else if (sa.kind === 'json' && sa.keys !== sb.keys) return { outcome: 'shape', detail: `keys ${sa.keys} vs ${sb.keys}` };
    else if (sa.kind === 'json-array' && !near(sa.len, sb.len, 0.15, 2)) return { outcome: 'shape', detail: `length ${sa.len} vs ${sb.len}` };
    const la = Buffer.byteLength(a.body || ''), lb = Buffer.byteLength(b.body || '');
    if (Math.abs(la - lb) > Math.max(2048, Math.max(la, lb) * 0.15)) return { outcome: 'size', detail: `${la} vs ${lb}` };
    return { outcome: 'match' };
}

/** The value of the express-session cookie for a session id (cookie-signature, HMAC-SHA256, no padding). */
export function signedSid(sid, secret) {
    const mac = crypto.createHmac('sha256', secret).update(sid).digest('base64').replace(/=+$/, '');
    return encodeURIComponent(`s:${sid}.${mac}`);
}

// ------------------------------------------------------------------ the run
async function main() {
    const envFile = opt('--env', '/srv/staging/certifried/.env');
    const A = opt('--a', 'http://127.0.0.1:13001'), B = opt('--b', 'http://127.0.0.1:13013');
    const fixture = JSON.parse(fs.readFileSync(opt('--fixture', '/srv/staging/certifried/data/offline-fixture.json'), 'utf8'));
    const logFile = opt('--log', 'logs/dash-synthetic.log');
    const sha = opt('--sha', 'unknown');
    const max = Number(opt('--max', 400)), rps = Number(opt('--rps', 4));
    for (const u of [A, B]) if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(u)) throw new Error(`backends must be 127.0.0.1: ${u}`);

    const env = Object.fromEntries(fs.readFileSync(envFile, 'utf8').split('\n').map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].replace(/^["']|["']$/g, '')]));
    if (!/stag/i.test(env.DB_NAME || '') && env.CF_STAGING !== '1') throw new Error('not a staging database: refusing');
    const { default: mysql } = await import('mysql2/promise');
    const db = await mysql.createConnection({ host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 3306), user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME, jsonStrings: true });
    const [[dbName]] = await db.query('SELECT DATABASE() AS n');
    if (!/stag/i.test(dbName.n)) { await db.end(); throw new Error(`database ${dbName.n} is not staging's: refusing`); }

    const guildIds = fixture.guilds.map((g) => g.id);
    const u = fixture.sessionUser;
    const profile = {
        id: u.id, username: u.username, global_name: u.global_name, discriminator: '0', avatar: null, provider: 'discord', accessToken: 'synthetic',
        guilds: fixture.guilds.map((g) => ({ id: g.id, name: g.name, icon: null, owner: true, permissions: 2147483647, permissions_new: '2251799813685247', features: [] })),
    };
    const sid = `synthetic-${crypto.randomBytes(12).toString('hex')}`;
    const expires = new Date(Date.now() + 2 * 3600_000);
    const data = { cookie: { originalMaxAge: 7200000, expires: expires.toISOString(), secure: false, httpOnly: true, path: '/', sameSite: 'lax' }, passport: { user: profile }, lastActivity: Date.now() };
    await db.query('INSERT INTO tokes_web_sessions (session_id, user_id, data, user_agent, ip_address, expires_at, last_activity) VALUES (?, ?, ?, ?, ?, ?, NOW())',
        [sid, u.id, JSON.stringify(data), 'cf-synthetic-compare', '127.0.0.1', expires]);
    const cookie = `certifried.sid=${signedSid(sid, env.SESSION_SECRET)}`;

    async function get(base, p) {
        const t0 = Date.now();
        try {
            const r = await fetch(base + p, { redirect: 'manual', headers: { cookie, 'user-agent': 'cf-synthetic-compare', accept: 'text/html,application/json;q=0.9,*/*;q=0.8' }, signal: AbortSignal.timeout(30_000) });
            const type = r.headers.get('content-type') || '';
            const body = /html|json|text/.test(type) ? await r.text() : (await r.arrayBuffer(), '');
            return { status: r.status, type, body, location: (r.headers.get('location') || '').replace(/^https?:\/\/[^/]+/, '').split('?')[0], ms: Date.now() - t0 };
        } catch (err) { return { error: err.name === 'TimeoutError' ? 'timeout' : err.message, ms: Date.now() - t0 }; }
    }
    const pause = () => new Promise((r) => setTimeout(r, 1000 / rps));

    const seeds = ['/', '/dashboard', '/servers', '/commands', '/docs', '/status', '/profile', '/settings', '/account', '/bot-management', '/super-admin', '/features', '/guides',
        ...guildIds.flatMap((g) => [`/manage/${g}`, `/dashboard/${g}`, `/api/guilds/${g}`])];
    const queue = [...seeds], seen = new Set(), perTemplate = new Map();
    const counts = {}; const bad = [];
    let n = 0;
    while (queue.length && n < max) {
        const p = queue.shift();
        if (seen.has(p) || BOT_ONLY.test(p)) continue;
        seen.add(p);
        const tpl = templateOf(p, guildIds);
        if ((perTemplate.get(tpl) || 0) >= 2) continue;
        perTemplate.set(tpl, (perTemplate.get(tpl) || 0) + 1);
        let a = await get(A, p); await pause();
        let b = await get(B, p); await pause();
        let c = compareAnswers(a, b);
        if (c.outcome !== 'match') {      // once more: a first visit (onboarding, warm caches) may differ by itself
            a = await get(A, p); await pause();
            b = await get(B, p); await pause();
            c = compareAnswers(a, b);
        }
        n++;
        counts[c.outcome] = (counts[c.outcome] || 0) + 1;
        const line = { at: new Date().toISOString(), source: 'synthetic', sha, path: tpl, outcome: c.outcome, primary: { status: a.status ?? null, ms: a.ms }, shadow: { status: b.status ?? null, ms: b.ms }, detail: c.detail || undefined };
        fs.appendFileSync(logFile, JSON.stringify(line) + '\n');
        if (c.outcome !== 'match') bad.push(`${c.outcome} ${tpl} bot=${a.status ?? '-'} dash=${b.status ?? '-'}${c.detail ? ` (${c.detail})` : ''}`);
        if (a.status === 200 && /html/.test(a.type || '')) {
            const gid = guildIds.find((g) => p.includes(g)) || null;
            for (const l of [...linksIn(a.body), ...apiLiteralsIn(a.body, gid)]) if (!seen.has(l)) queue.push(l);
        }
    }
    await db.query('DELETE FROM tokes_web_sessions WHERE session_id = ?', [sid]).catch(() => {});
    await db.end();
    console.log(`synthetic comparison at ${sha.slice(0, 7)}: ${n} path(s), ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ')}`);
    for (const b of bad) console.log(`  ${b}`);
    return counts;
}

if (import.meta.url === `file://${process.argv[1]}`) {
    main().then((c) => process.exit(c.status || c.error || c.timeout ? 1 : 0)).catch((err) => { console.error(`dash-synthetic-compare: ${err.message}`); process.exit(2); });
}
