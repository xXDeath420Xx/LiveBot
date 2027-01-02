/*
 * The takeover questionnaire, for a server owner who has no dashboard account and never will.
 *
 * SECURITY POSTURE — read this before changing anything here.
 *
 * These routes are deliberately UNAUTHENTICATED, because the person they exist for cannot log in.
 * Access is a capability URL: /owner/<43-char random token>. Knowing the link is the permission.
 * That is a real and appropriate model for a private form sent to one person, but it only holds if
 * everything below stays true:
 *
 *   • The token is the ONLY way in. There is no /owner/ index, no guild-id route, no enumeration.
 *   • An unknown or revoked token is a flat 404 — never "wrong token", which would confirm the
 *     route exists and invite guessing.
 *   • The token names the guild. The client NEVER sends a guild id; it cannot write to another
 *     server's answers even by trying.
 *   • Writes are whitelisted by core/takeover-questions.js. A key we did not author, or a value
 *     that is not one of the options we offered, is rejected. The only free text is `note`, which
 *     is length-capped and stored as text — never interpreted, never executed, escaped on render.
 *   • The token is never logged. Where a request has to be named in a log, keyTag() gives a short hash of it (utils/link-key.js).
 *   • Nothing here applies anything. These are the owner's stated intentions; a human still runs each step.
 */
import express from 'express';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { sealSecret, lookupHash } from '../../utils/secret-field.js';
import { validateAnswerFor, MAX_NOTE } from '../../core/takeover-questions.js';
import { getQuestionnaire } from '../../core/takeover-questionnaire.js';
import { keyTag } from '../../utils/link-key.js';

const router = express.Router();
const PRIVATE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'private');

/**
 * Cheap in-process throttles: so many requests in ten seconds for one name. The form autosaves, so it is chatty
 * by design; these only stop abuse.
 */
export function throttle(limit, windowMs = 10_000) {
  const hits = new Map();
  const recent = (name, now) => (hits.get(name) ?? []).filter(t => now - t < windowMs);
  return {
    /** Count one, and say whether that was one too many. */
    hit(name, now = Date.now()) {
      const bucket = recent(name, now);
      bucket.push(now);
      if (hits.size > 500) hits.clear(); // never let this grow unbounded
      hits.set(name, bucket);
      return bucket.length > limit;
    },
    /** Over the limit already, without counting this one. */
    over: (name, now = Date.now()) => recent(name, now).length > limit,
  };
}
// Per link: 40 saves in 10 s is far above human typing and far below a flood; the page and its answers are
// read the same way. Per address: requests with a key that is no link, which is what guessing looks like. A
// person with a real link never makes one of those, so nobody is slowed down by sharing an address.
/**
 * The visitor's address. The site is behind Cloudflare, so req.ip is Cloudflare's; the visitor is in
 * CF-Connecting-IP (read the same way by the other limiters, e.g. routes/stream-bot-link.js). Keyed on req.ip,
 * twenty bad keys from one visitor closed the form for everybody who arrived through the same edge.
 */
export const clientIp = (req) => req.headers?.['cf-connecting-ip'] || req.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || req.ip;
const saves = throttle(40);
const reads = throttle(40);
const misses = throttle(20);

/**
 * The server a request's link opens, or null after the request has been answered (404 for no such link, 429
 * for too many). GET and POST come through here, so a route cannot forget its limit.
 */
async function openLink(req, res, limit, asJson = true) {
  const from = `from:${clientIp(req) || 'unknown'}`;
  const refuse = (status, text) => { asJson ? res.status(status).json({ error: text }) : res.status(status).send(text === 'not found' ? 'Not found' : 'Too many requests. Try again in a moment.'); return null; };
  if (misses.over(from)) return refuse(429, 'slow down');
  const guildId = await resolveToken(req.params.token);
  if (!guildId) { misses.hit(from); return refuse(404, 'not found'); }
  if (limit.hit(keyTag(req.params.token))) {
    logger.warn(`[OwnerAnswers] too many requests on ${keyTag(req.params.token)} (guild ${guildId})`);
    return refuse(429, 'slow down');
  }
  return guildId;
}

/** Resolve a token to its guild, or null. A revoked link is indistinguishable from a wrong one. */
async function resolveToken(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const [[row]] = await pool.execute(
    // Sealed at rest, found by its hash (privacy 2026-11-22); the plain match covers rows not migrated yet.
    'SELECT guild_id FROM takeover_questionnaire_links WHERE (token_hash = ? OR token = ?) AND revoked = 0', [lookupHash(token), token]);
  return row?.guild_id ?? null;
}

// The page itself.
//
// It lives in dashboard/private/, NOT dashboard/public/. express.static is mounted at the app root
// and would happily serve /owner/index.html to anyone who typed it — no token, no check, the whole
// capability model bypassed by a path guess. Keeping the file outside the static root means this
// route is the only door.
router.get('/:token', async (req, res) => {
  const guildId = await openLink(req, res, reads, false);
  if (!guildId) return;
  res.sendFile(path.join(PRIVATE_DIR, 'takeover.html'));
});

/** Everything answered so far, so a reopened tab is never a blank form. */
/**
 * The questions THIS server's owner is actually asked.
 *
 * Generated from that server's own scan — the bots it really runs, the roles it really has spare,
 * its live security posture. This route used to serve the static list instead, which is the set
 * hand-written for the first server this tool ever touched: it asked every owner on earth about
 * Ko-fi, about a tree, and about one account's XP, and never once mentioned the bots actually
 * sitting in their server. The admin side of the dashboard has always rendered the generated set, so
 * the two halves of the same feature disagreed about what had even been asked.
 */
router.get('/:token/answers', async (req, res) => {
  const guildId = await openLink(req, res, reads);
  if (!guildId) return;

  const [rows] = await pool.execute(
    'SELECT item_key, value, note, updated_at FROM takeover_questionnaire WHERE guild_id = ?', [guildId]);

  const answers = {};
  for (const r of rows) answers[r.item_key] = { value: r.value, note: r.note, updatedAt: r.updated_at };

  const set = await getQuestionnaire(guildId);
  res.json({
    questions: set.decisions,
    catalogue: set.catalogue,
    // A server nobody has scanned has nothing to be asked ABOUT. Saying so beats presenting a
    // generic form and calling it their audit.
    scanned: set.scanned !== false,
    answers,
    // Sent back with every save: a page opened before the questions were made again is told so.
    set: set.id ?? null,
    maxNote: MAX_NOTE,
  });
});

const timeOf = (v) => { const t = v ? new Date(v).getTime() : NaN; return Number.isFinite(t) ? t : 0; };
const same = (a, b) => (a || null) === (b || null);

/**
 * Autosave. One question at a time — a half-finished form is a first-class state, not an error.
 *
 * Body: { key, value?, note?, seen?, set? }. Only the fields that are sent are written: two people on one
 * link each change their own part, and a choice no longer takes the other person's note with it. `seen` is
 * when the stored answer was last changed as far as the page knows; when the stored one is newer and differs
 * in what is being written, the answer says what it was (`replaced`: the fields that held another answer), and the page shows that. `set` is the id
 * of the questions the page shows; when they were made again since, nothing is written (409).
 */
router.post('/:token/save', async (req, res) => {
  const guildId = await openLink(req, res, saves);
  if (!guildId) return;

  const body = req.body ?? {};
  const { key } = body;
  const hasValue = Object.hasOwn(body, 'value');
  const hasNote = Object.hasOwn(body, 'note');
  if (!hasValue && !hasNote) return res.status(400).json({ error: 'nothing to save' });
  const value = hasValue ? (body.value ?? null) : null;
  const note = hasNote ? (body.note ?? null) : null;

  // Validate against the SAME set the page was served. Anything else either rejects the questions
  // this owner was actually asked, or accepts keys they were never shown.
  const set = await getQuestionnaire(guildId);
  const isFeature = (set?.catalogue ?? []).some(c => c.key === key);
  const problem = validateAnswerFor(set, key, value, note);
  // The menu is the same after every scan; the questions are not. A page that shows an older set of them, or
  // asks about something that is not asked any more, is told to load them again.
  const stale = !isFeature && ((typeof body.set === 'string' && set?.id && body.set !== set.id) || problem === 'unknown question');
  if (stale) {
    logger.info(`[OwnerAnswers] ${guildId}: a page with older questions tried to save "${String(key).slice(0, 60)}"; nothing was written`);
    return res.status(409).json({ error: 'the questions changed', changed: true });
  }
  if (problem) {
    logger.warn(`[OwnerAnswers] rejected a write to "${String(key).slice(0, 60)}" on guild ${guildId}: ${problem}`);
    return res.status(400).json({ error: problem });
  }

  const [[stored]] = await pool.execute(
    'SELECT value, note, updated_at FROM takeover_questionnaire WHERE guild_id = ? AND item_key = ?', [guildId, key]);
  // Somebody's answer is replaced when the stored one is newer than the page knew, holds something in a field
  // that is being written, and that something is another answer. An empty field written to is nobody's answer
  // lost: the other person changed the other field. Only the fields that were replaced are named.
  const newer = stored && timeOf(stored.updated_at) > timeOf(body.seen);
  const lost = {};
  if (newer && hasValue && stored.value && !same(stored.value, value)) lost.value = stored.value;
  if (newer && hasNote && stored.note && !same(stored.note, note)) lost.note = stored.note;
  const replaced = Object.keys(lost).length ? { ...lost, updatedAt: stored.updated_at } : null;

  await pool.execute(
    `INSERT INTO takeover_questionnaire (guild_id, item_key, value, note) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE value = IF(?, VALUES(value), value), note = IF(?, VALUES(note), note)`,
    [guildId, key, value || null, note || null, hasValue ? 1 : 0, hasNote ? 1 : 0]);
  const [[now]] = await pool.execute(
    'SELECT value, note, updated_at FROM takeover_questionnaire WHERE guild_id = ? AND item_key = ?', [guildId, key]);

  logger.info(`[OwnerAnswers] ${guildId} answered "${key}"${hasValue ? ` = ${value ?? '(cleared)'}` : ''}${hasNote ? ' (note)' : ''}${replaced ? ', over a newer answer' : ''}`);
  res.json({
    ok: true, savedAt: new Date().toISOString(),
    answer: { value: now?.value ?? null, note: now?.note ?? null, updatedAt: now?.updated_at ?? null },
    replaced,
  });
});

/**
 * Mint a link. NOT a route — there is deliberately no HTTP way to create one, because an endpoint
 * that hands out capability URLs is a public key-cutting machine. Call it from a script.
 */
export async function createLink(guildId, label = null) {
  const token = crypto.randomBytes(32).toString('base64url'); // 43 chars, 256 bits
  await pool.execute(
    'INSERT INTO takeover_questionnaire_links (token, token_hash, guild_id, label) VALUES (?, ?, ?, ?)',
    [await sealSecret(token), lookupHash(token), guildId, label]);
  return token;
}

export default router;
