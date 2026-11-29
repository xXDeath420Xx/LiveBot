/*
 * Giveaway prize keys and scheduled giveaways (Wave H, finishing gap #52). Same engine as every other giveaway
 * (services/certifried-bot/giveaway.js); tables tokes_giveaway_prize_keys and tokes_giveaway_schedules (migration 511).
 *
 * Prize keys
 *   - The streamer pastes keys (game keys, codes, links) into a named list. Each key is encrypted at once with the site's
 *     encryption (utils/encryption.js, AES-256-GCM) and only a label ("Key 3" or the streamer's own) is ever shown again.
 *   - When a winner is drawn the next key of the list is set aside for them and a one-time link is posted in chat. Only the sha256
 *     of the link's token is stored. The page behind it shows the key once, and only to someone signed in (the identity-only
 *     viewer sign-in, /privacy/viewer) as the winning Twitch or Kick account. After that it says it was already shown.
 *   - An unopened prize goes back into the list after LINK_DAYS (so the key is not lost). A shown key is wiped (key_enc set to
 *     NULL) WIPE_DAYS after it was shown. Keys never appear in a log, a list, an export or the activity log.
 *
 * Scheduled giveaways
 *   - Every N hours (only while live, if asked) a giveaway opens with the schedule's title and keyword, chat is told, and after
 *     open_minutes it is drawn; the winner gets the next key of the schedule's list. No keys left: nothing opens and the page says
 *     so. Switched off by default.
 *
 *   createPrizeStore({ db, encryption, now?, rand? })
 *     addKeys(channelRowId, pool, text) → { ok, added, error? }   one key per line; "label | key" or just the key
 *     list(channelRowId) → { pools: [{ pool, ready, assigned, revealed }], keys: [{ id, pool, label, status, winner, assignedAt, revealedAt }] }
 *     remove(channelRowId, id)                                    only a key that is not given out
 *     assign(channelRowId, pool, { giveawayId, platform, userId, name }) → { ok, token?, keyId?, error? }
 *     peek(token) → { id, label, status, winnerPlatform, winnerName, revealedAt, expired } | null
 *     reveal(token, accounts[{ platform, id }]) → { ok, key?, label?, error: 'not_found'|'not_winner'|'already'|'expired' }
 *     sweep() → { returned, wiped }
 *   createScheduleStore({ db, now? }) list / save / remove / due
 *   runSchedules({ schedules, prizes, giveaways, say, isLive, now }) one tick (every minute)
 * Tested in tests/wave-h-prizes.test.js.
 */
import crypto from 'node:crypto';
import { cleanGiveawayRules } from './giveaway.js';

export const LINK_DAYS = 30;
export const WIPE_DAYS = 30;
export const PRIZE_LIMITS = Object.freeze({ keysPerAdd: 200, keysPerChannel: 2000, keyLength: 400, label: 80, pool: 40, schedules: 10,
    everyHours: [1, 720], openMinutes: [1, 120], title: 200 });
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const POOL = /^[a-z0-9 _-]{1,40}$/i;
export const cleanPool = (p) => { const v = String(p ?? 'default').trim().toLowerCase().slice(0, 40) || 'default'; return POOL.test(v) ? v : null; };

/** "label | key" or just "key" per line → [{ label, key }] (blank lines skipped). */
export function parseKeyLines(text) {
    const out = [];
    for (const raw of String(text || '').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        const bar = line.indexOf(' | ');
        const label = bar > 0 ? line.slice(0, bar).trim().slice(0, PRIZE_LIMITS.label) : '';
        const key = (bar > 0 ? line.slice(bar + 3) : line).trim();
        if (key) out.push({ label, key });
    }
    return out;
}

export function createPrizeStore({ db, encryption, now = () => Date.now(), rand = () => crypto.randomBytes(24).toString('base64url'), prefix = 'tokes_' } = {}) {
    const T = `\`${prefix}giveaway_prize_keys\``;
    const enc = (s) => JSON.stringify(encryption.encrypt(String(s)));
    const dec = (s) => encryption.decrypt(JSON.parse(s));
    const view = (r) => ({ id: Number(r.id), pool: r.pool, label: r.label, status: r.status, winner: r.winner_name || null, winnerPlatform: r.winner_platform || null,
        assignedAt: r.assigned_at || null, revealedAt: r.revealed_at || null, revealUntil: r.reveal_until || null });
    const store = {
        async addKeys(channelRowId, pool, text) {
            const p = cleanPool(pool);
            if (!p) return { ok: false, error: 'A list name uses letters, numbers, spaces, - or _.' };
            const lines = parseKeyLines(text);
            if (!lines.length) return { ok: false, error: 'Paste at least one key, one per line.' };
            if (lines.length > PRIZE_LIMITS.keysPerAdd) return { ok: false, error: `Add up to ${PRIZE_LIMITS.keysPerAdd} keys at a time.` };
            if (lines.some((l) => l.key.length > PRIZE_LIMITS.keyLength)) return { ok: false, error: `A key can be ${PRIZE_LIMITS.keyLength} characters long at most.` };
            const [[n]] = await db.query(`SELECT COUNT(*) AS n FROM ${T} WHERE channel_id = ? AND status IN ('ready', 'assigned')`, [Number(channelRowId)]);
            if (Number(n?.n || 0) + lines.length > PRIZE_LIMITS.keysPerChannel) return { ok: false, error: `A channel can hold ${PRIZE_LIMITS.keysPerChannel} keys waiting to be won.` };
            const [[m]] = await db.query(`SELECT COUNT(*) AS n FROM ${T} WHERE channel_id = ? AND pool = ?`, [Number(channelRowId), p]);
            let k = Number(m?.n || 0);
            for (const l of lines) {
                k += 1;
                await db.query(`INSERT INTO ${T} (channel_id, pool, label, key_enc, status) VALUES (?, ?, ?, ?, 'ready')`, [Number(channelRowId), p, l.label || `Key ${k}`, enc(l.key)]);
            }
            return { ok: true, added: lines.length, pool: p };
        },
        async list(channelRowId) {
            const [rows] = await db.query(`SELECT id, pool, label, status, winner_name, winner_platform, assigned_at, revealed_at, reveal_until FROM ${T}
                WHERE channel_id = ? AND status <> 'void' ORDER BY pool, id LIMIT 3000`, [Number(channelRowId)]);
            const pools = new Map();
            for (const r of rows) {
                const x = pools.get(r.pool) || { pool: r.pool, ready: 0, assigned: 0, revealed: 0 };
                if (x[r.status] != null) x[r.status] += 1;
                pools.set(r.pool, x);
            }
            return { pools: [...pools.values()], keys: rows.map(view) };
        },
        async remove(channelRowId, id) {
            const [r] = await db.query(`UPDATE ${T} SET status = 'void', key_enc = NULL, wiped_at = ? WHERE id = ? AND channel_id = ? AND status = 'ready'`, [new Date(now()), Number(id), Number(channelRowId)]);
            return { ok: r.affectedRows > 0 };
        },
        async readyCount(channelRowId, pool) {
            const [[n]] = await db.query(`SELECT COUNT(*) AS n FROM ${T} WHERE channel_id = ? AND pool = ? AND status = 'ready'`, [Number(channelRowId), cleanPool(pool) || 'default']);
            return Number(n?.n || 0);
        },
        /** Set the next ready key of the list aside for the winner. The token is returned once (for the chat link) and never stored. */
        async assign(channelRowId, pool, { giveawayId = null, platform, userId, name }) {
            if (!['twitch', 'kick'].includes(platform) || !/^\d{1,20}$/.test(String(userId))) return { ok: false, error: 'bad_winner' };
            const token = rand();
            const at = new Date(now());
            const [r] = await db.query(`UPDATE ${T} SET status = 'assigned', giveaway_id = ?, winner_platform = ?, winner_user_id = ?, winner_name = ?, reveal_hash = ?, assigned_at = ?, reveal_until = ?
                WHERE channel_id = ? AND pool = ? AND status = 'ready' ORDER BY id LIMIT 1`,
                [giveawayId, platform, String(userId), String(name || '').slice(0, 100), sha(token), at, new Date(now() + LINK_DAYS * 86_400_000), Number(channelRowId), cleanPool(pool) || 'default']);
            if (!r.affectedRows) return { ok: false, error: 'no_keys' };
            const [[row]] = await db.query(`SELECT id FROM ${T} WHERE reveal_hash = ?`, [sha(token)]);
            return { ok: true, token, keyId: Number(row?.id) };
        },
        async peek(token) {
            if (!/^[A-Za-z0-9_-]{20,64}$/.test(String(token || ''))) return null;
            const [[r]] = await db.query(`SELECT id, label, status, winner_platform, winner_name, revealed_at, reveal_until FROM ${T} WHERE reveal_hash = ?`, [sha(token)]);
            if (!r) return null;
            return { id: Number(r.id), label: r.label, status: r.status, winnerPlatform: r.winner_platform, winnerName: r.winner_name, revealedAt: r.revealed_at,
                expired: r.status === 'assigned' && r.reveal_until && new Date(r.reveal_until).getTime() < now() };
        },
        /** Show the key once, to the winning account only. */
        async reveal(token, accounts = []) {
            if (!/^[A-Za-z0-9_-]{20,64}$/.test(String(token || ''))) return { ok: false, error: 'not_found' };
            const [[r]] = await db.query(`SELECT id, label, status, winner_platform, winner_user_id, key_enc, reveal_until FROM ${T} WHERE reveal_hash = ?`, [sha(token)]);
            if (!r) return { ok: false, error: 'not_found' };
            const mine = (accounts || []).some((a) => a && a.platform === r.winner_platform && String(a.id) === String(r.winner_user_id));
            if (!mine) return { ok: false, error: 'not_winner' };
            if (r.status === 'revealed') return { ok: false, error: 'already' };
            if (r.status !== 'assigned' || !r.key_enc) return { ok: false, error: 'not_found' };
            if (r.reveal_until && new Date(r.reveal_until).getTime() < now()) return { ok: false, error: 'expired' };
            const [u] = await db.query(`UPDATE ${T} SET status = 'revealed', revealed_at = ? WHERE id = ? AND status = 'assigned'`, [new Date(now()), r.id]);
            if (!u.affectedRows) return { ok: false, error: 'already' };
            return { ok: true, key: dec(r.key_enc), label: r.label };
        },
        async sweep() {
            const t = new Date(now());
            const [a] = await db.query(`UPDATE ${T} SET status = 'ready', giveaway_id = NULL, winner_platform = NULL, winner_user_id = NULL, winner_name = NULL, reveal_hash = NULL,
                assigned_at = NULL, reveal_until = NULL WHERE status = 'assigned' AND reveal_until < ?`, [t]);
            const [w] = await db.query(`UPDATE ${T} SET key_enc = NULL, wiped_at = ?, reveal_hash = NULL WHERE status = 'revealed' AND key_enc IS NOT NULL AND revealed_at < ?`,
                [t, new Date(now() - WIPE_DAYS * 86_400_000)]);
            return { returned: a.affectedRows || 0, wiped: w.affectedRows || 0 };
        },
    };
    return store;
}

// ── schedules ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
const intIn = (v, [lo, hi], d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

export function cleanSchedule(input = {}) {
    const r = input && typeof input === 'object' ? input : {};
    const errors = [];
    const title = String(r.title ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, PRIZE_LIMITS.title);
    if (!title) errors.push('Give the scheduled giveaway a title, such as the prize.');
    const keyword = String(r.keyword ?? 'join').trim().replace(/^[!?.#$%&*~+-]+/, '').toLowerCase();
    if (!/^[a-z0-9_]{1,30}$/.test(keyword)) errors.push('The keyword may use 1 to 30 letters, numbers or _.');
    const pool = cleanPool(r.pool);
    if (!pool) errors.push('Pick a key list.');
    const rules = cleanGiveawayRules({ ...(r.rules || {}), mode: r.rules?.mode === 'chatters' ? 'chatters' : 'keyword', claimSeconds: 0 });
    const value = { title, keyword, pool, rules, everyHours: intIn(r.everyHours, PRIZE_LIMITS.everyHours, 24), openMinutes: intIn(r.openMinutes, PRIZE_LIMITS.openMinutes, 10),
        onlyLive: r.onlyLive !== false, enabled: r.enabled === true };
    return { ok: !errors.length, errors, value };
}

export function createScheduleStore({ db, now = () => Date.now(), prefix = 'tokes_' } = {}) {
    const T = `\`${prefix}giveaway_schedules\``;
    const view = (r) => ({ id: Number(r.id), channelRowId: Number(r.channel_id), title: r.title, keyword: r.keyword, pool: r.pool, rules: (() => { try { return JSON.parse(r.rules || '{}'); } catch { return {}; } })(),
        everyHours: Number(r.every_hours), openMinutes: Number(r.open_minutes), onlyLive: Number(r.only_live) === 1, enabled: Number(r.enabled) === 1,
        nextRunAt: r.next_run_at, lastRunAt: r.last_run_at, lastGiveawayId: r.last_giveaway_id == null ? null : Number(r.last_giveaway_id), lastResult: r.last_result || null });
    return {
        async list(channelRowId) { const [rows] = await db.query(`SELECT * FROM ${T} WHERE channel_id = ? ORDER BY id`, [Number(channelRowId)]); return rows.map(view); },
        async get(channelRowId, id) { const [rows] = await db.query(`SELECT * FROM ${T} WHERE channel_id = ? AND id = ?`, [Number(channelRowId), Number(id)]); return rows[0] ? view(rows[0]) : null; },
        async save(channelRowId, id, v) {
            if (!id) {
                const [[n]] = await db.query(`SELECT COUNT(*) AS n FROM ${T} WHERE channel_id = ?`, [Number(channelRowId)]);
                if (Number(n?.n || 0) >= PRIZE_LIMITS.schedules) return { ok: false, error: `A channel can have ${PRIZE_LIMITS.schedules} scheduled giveaways.` };
                const [r] = await db.query(`INSERT INTO ${T} (channel_id, title, keyword, rules, pool, every_hours, open_minutes, only_live, enabled, next_run_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [Number(channelRowId), v.title, v.keyword, JSON.stringify(v.rules), v.pool, v.everyHours, v.openMinutes, v.onlyLive ? 1 : 0, v.enabled ? 1 : 0, new Date(now() + 60_000)]);
                return { ok: true, id: Number(r.insertId) };
            }
            const [r] = await db.query(`UPDATE ${T} SET title = ?, keyword = ?, rules = ?, pool = ?, every_hours = ?, open_minutes = ?, only_live = ?, enabled = ?,
                next_run_at = IF(? = 1 AND (next_run_at IS NULL OR enabled = 0), ?, next_run_at) WHERE channel_id = ? AND id = ?`,
                [v.title, v.keyword, JSON.stringify(v.rules), v.pool, v.everyHours, v.openMinutes, v.onlyLive ? 1 : 0, v.enabled ? 1 : 0, v.enabled ? 1 : 0, new Date(now() + 60_000), Number(channelRowId), Number(id)]);
            return { ok: r.affectedRows > 0, id: Number(id) };
        },
        async remove(channelRowId, id) { const [r] = await db.query(`DELETE FROM ${T} WHERE channel_id = ? AND id = ?`, [Number(channelRowId), Number(id)]); return { ok: r.affectedRows > 0 }; },
        async due() { const [rows] = await db.query(`SELECT * FROM ${T} WHERE enabled = 1 AND (next_run_at <= ? OR last_giveaway_id IS NOT NULL) LIMIT 200`, [new Date(now())]); return rows.map(view); },
        async mark(id, fields) {
            const sets = []; const params = [];
            for (const [k, col] of [['nextRunAt', 'next_run_at'], ['lastRunAt', 'last_run_at'], ['lastGiveawayId', 'last_giveaway_id'], ['lastResult', 'last_result']]) {
                if (fields[k] !== undefined) { sets.push(`${col} = ?`); params.push(k === 'lastResult' && fields[k] ? String(fields[k]).slice(0, 200) : fields[k]); }
            }
            if (sets.length) await db.query(`UPDATE ${T} SET ${sets.join(', ')} WHERE id = ?`, [...params, Number(id)]);
        },
    };
}

/**
 * One tick. deps: schedules (createScheduleStore), prizes (createPrizeStore), giveaways (makeGiveaways: open, get, close, draw),
 * say(channelRowId, text) → posts in that channel's chat, isLive(channelRowId) → true/false/null, platformOf(channelRowId) → 'twitch'|'kick',
 * linkFor(token) → URL, now.
 */
export async function runSchedules({ schedules, prizes, giveaways, say, isLive, platformOf, linkFor, now = () => Date.now(), logger = null }) {
    const done = [];
    for (const s of await schedules.due()) {
        try {
            const t = now();
            if (s.lastGiveawayId) {
                const opened = s.lastRunAt ? new Date(s.lastRunAt).getTime() : t;
                if (t - opened < s.openMinutes * 60_000) continue;
                const g = await giveaways.get(s.channelRowId, s.lastGiveawayId);
                if (!g || g.status === 'drawn') { await schedules.mark(s.id, { lastGiveawayId: null }); continue; }
                const r = await giveaways.draw(s.channelRowId, s.lastGiveawayId);
                if (!r.ok) {
                    await giveaways.close(s.channelRowId, s.lastGiveawayId).catch(() => {});
                    await schedules.mark(s.id, { lastGiveawayId: null, lastResult: r.error === 'no_entries' || r.error === 'nobody_chatting' ? 'Nobody entered.' : 'No winner could be drawn.' });
                    await say(s.channelRowId, `Nobody won ${s.title} this time.`);
                    done.push({ id: s.id, result: 'no_winner' });
                    continue;
                }
                const platform = await platformOf(s.channelRowId);
                const a = await prizes.assign(s.channelRowId, s.pool, { giveawayId: s.lastGiveawayId, platform, userId: r.winner.userId, name: r.winner.name });
                if (a.ok) {
                    await say(s.channelRowId, `@${r.winner.name} won ${s.title}! Open ${linkFor(a.token)} signed in as this ${platform === 'kick' ? 'Kick' : 'Twitch'} account to see your prize. It shows once, only to you.`);
                    await schedules.mark(s.id, { lastGiveawayId: null, lastResult: `${r.winner.name} won; their prize link was posted.` });
                } else {
                    await say(s.channelRowId, `@${r.winner.name} won ${s.title}! The streamer will get your prize to you.`);
                    await schedules.mark(s.id, { lastGiveawayId: null, lastResult: `${r.winner.name} won, but the key list was empty; give the prize by hand.` });
                }
                done.push({ id: s.id, result: 'drawn' });
                continue;
            }
            if (!s.nextRunAt || new Date(s.nextRunAt).getTime() > t) continue;
            const later = (ms, why) => schedules.mark(s.id, { nextRunAt: new Date(t + ms), lastResult: why });
            if (s.onlyLive && (await isLive(s.channelRowId)) !== true) { await later(10 * 60_000, 'Waiting: the channel is not live.'); continue; }
            if ((await prizes.readyCount(s.channelRowId, s.pool)) < 1) { await later(s.everyHours * 3600_000, `Skipped: the "${s.pool}" key list is empty.`); continue; }
            const o = await giveaways.open(s.channelRowId, { title: s.title, keyword: s.keyword, rules: { ...s.rules, claimSeconds: 0 } }, 'schedule');
            if (!o.ok) { await later(10 * 60_000, 'Waiting: another giveaway is open on this channel.'); continue; }
            await schedules.mark(s.id, { lastGiveawayId: o.id, lastRunAt: new Date(t), nextRunAt: new Date(t + s.everyHours * 3600_000), lastResult: 'Open now.' });
            const how = s.rules?.mode === 'chatters' ? 'Everyone who chats is in the draw.' : `Type !${s.keyword} to enter.`;
            await say(s.channelRowId, `Giveaway: ${s.title}. ${how} The winner is drawn in ${s.openMinutes} minute${s.openMinutes === 1 ? '' : 's'}.`);
            done.push({ id: s.id, result: 'opened' });
        } catch (err) {
            try { logger?.warn?.('[GiveawaySchedules] a schedule failed', { id: s.id, error: err?.message }); } catch { /* ignore */ }
        }
    }
    return done;
}

export default { createPrizeStore, createScheduleStore, runSchedules, cleanSchedule, parseKeyLines, cleanPool, LINK_DAYS, WIPE_DAYS, PRIZE_LIMITS };
