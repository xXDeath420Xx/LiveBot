/*
 * Stream highlights: every database read and write (tables from migrations/485_highlights_push.js).
 *
 *   createHighlightStore({ db, eventsTable = 'stream_bot_events' })
 *
 * Tables: stream_highlight_minutes (per-minute chat counts, no text, no names), stream_highlight_streams (one row per
 * broadcast of an opted-in profile, with its VOD and the PC audio job), stream_highlight_moments (the ranked moments and
 * any clip made from one). Every profile-owned query carries profile_id. Missing tables (migration not run) make
 * available() false and the reads return empty.
 */
const json = (v) => (v == null ? null : JSON.stringify(v));
const parse = (v, fb) => { if (v == null) return fb; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return fb; } };
const dt = (v) => (v == null ? null : v instanceof Date ? v : new Date(v));

export const STREAM_STATE = Object.freeze({ LIVE: 'live', ENDED: 'ended', RANKED: 'ranked', SKIPPED: 'skipped' });
export const AUDIO_STATE = Object.freeze({ NONE: 'none', QUEUED: 'queued', LEASED: 'leased', DONE: 'done', NO_RECORDING: 'no_recording', FAILED: 'failed' });
export const RANKED_EVENT_TYPES = Object.freeze(['raid', 'sub', 'resub', 'gift_sub', 'cheer', 'bits.used', 'tip', 'charity', 'hype_train.begin', 'hype_train.progress', 'hype_train.end']);

function streamRow(r) {
    if (!r) return null;
    return {
        id: Number(r.id), profileId: Number(r.profile_id), platform: r.platform, channelId: r.channel_id, channelLogin: r.channel_login || null,
        streamId: r.stream_id || null, startedAt: dt(r.started_at), endedAt: dt(r.ended_at), state: r.state, rankAfter: dt(r.rank_after),
        rankedAt: dt(r.ranked_at), notifiedAt: dt(r.notified_at), vodId: r.vod_id || null, vodUrl: r.vod_url || null,
        vodCreatedAt: dt(r.vod_created_at), vodDurationS: r.vod_duration_s == null ? null : Number(r.vod_duration_s),
        audioState: r.audio_state, audioAttempts: Number(r.audio_attempts || 0), audioSource: r.audio_source || null,
        audioPeaks: parse(r.audio_peaks, []), audioError: r.audio_error || null, audioLeaseHash: r.audio_lease_hash || null,
        audioLeasedUntil: dt(r.audio_leased_until), momentCount: r.moment_count == null ? null : Number(r.moment_count),
    };
}
function momentRow(r) {
    return {
        id: Number(r.id), streamRef: Number(r.stream_ref), profileId: Number(r.profile_id), rank: Number(r.rank_no), at: dt(r.at),
        offsetS: Number(r.offset_s), score: Number(r.score), reasons: parse(r.reasons, []),
        clipId: r.clip_id || null, clipUrl: r.clip_url || null, clipEditUrl: r.clip_edit_url || null, clipCreatedAt: dt(r.clip_created_at),
    };
}

export function createHighlightStore({ db, eventsTable = 'stream_bot_events' } = {}) {
    if (!db) throw new Error('createHighlightStore needs a db pool');
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    let ready = null;

    return {
        async available() {
            if (ready === true) return true;
            try { await q('SELECT 1 FROM stream_highlight_streams LIMIT 0'); ready = true; } catch { ready = false; }
            return ready;
        },

        /** Add one finished minute of counts (additive, so a second writer for the same minute adds up). */
        async addMinute({ profileId, platform, channelId, minute, lines, chatters, emotes, laugh, hype, caps, clip, topRepeat }) {
            await q(`INSERT INTO stream_highlight_minutes (profile_id, platform, channel_id, minute, \`lines\`, chatters, emotes, laugh, hype, caps, clip, top_repeat)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE \`lines\` = \`lines\` + VALUES(\`lines\`), chatters = GREATEST(chatters, VALUES(chatters)),
                         emotes = emotes + VALUES(emotes), laugh = laugh + VALUES(laugh), hype = hype + VALUES(hype), caps = caps + VALUES(caps),
                         clip = clip + VALUES(clip), top_repeat = GREATEST(top_repeat, VALUES(top_repeat))`,
            [profileId, platform, String(channelId), new Date(minute), lines, chatters, emotes, laugh, hype, caps, clip, topRepeat]);
        },
        async minutesFor(profileId, platform, channelId, from, to) {
            const rows = await q(`SELECT minute, \`lines\`, chatters, emotes, laugh, hype, caps, clip, top_repeat FROM stream_highlight_minutes
                                   WHERE profile_id = ? AND platform = ? AND channel_id = ? AND minute BETWEEN ? AND ? ORDER BY minute`,
            [profileId, platform, String(channelId), dt(from), dt(to)]);
            return rows.map((r) => ({ minute: dt(r.minute), lines: Number(r.lines), chatters: Number(r.chatters), emotes: Number(r.emotes), laugh: Number(r.laugh),
                hype: Number(r.hype), caps: Number(r.caps), clip: Number(r.clip), topRepeat: Number(r.top_repeat) }));
        },
        async lastMinute(profileId, platform, channelId) {
            const [r] = await q('SELECT MAX(minute) AS m FROM stream_highlight_minutes WHERE profile_id = ? AND platform = ? AND channel_id = ?', [profileId, platform, String(channelId)]);
            return dt(r?.m);
        },

        /** Open a broadcast row; a second online for the same channel while one is open returns the open one. */
        async openStream({ profileId, platform, channelId, channelLogin = null, streamId = null, startedAt }) {
            const key = `${profileId}:${platform}:${channelId}`;
            await q(`INSERT INTO stream_highlight_streams (profile_id, platform, channel_id, channel_login, stream_id, started_at, state, open_key)
                     VALUES (?, ?, ?, ?, ?, ?, 'live', ?)
                     ON DUPLICATE KEY UPDATE stream_id = COALESCE(stream_id, VALUES(stream_id)), channel_login = COALESCE(VALUES(channel_login), channel_login)`,
            [profileId, platform, String(channelId), channelLogin, streamId, dt(startedAt), key]);
            const [r] = await q('SELECT * FROM stream_highlight_streams WHERE open_key = ?', [key]);
            return streamRow(r);
        },
        async openStreamFor(profileId, platform, channelId) {
            const [r] = await q('SELECT * FROM stream_highlight_streams WHERE open_key = ?', [`${profileId}:${platform}:${channelId}`]);
            return streamRow(r);
        },
        async closeStream(id, { endedAt, rankAfter }) {
            await q(`UPDATE stream_highlight_streams SET ended_at = ?, rank_after = ?, state = 'ended', open_key = NULL WHERE id = ? AND state = 'live'`,
                [dt(endedAt), dt(rankAfter), id]);
        },
        /** Broadcasts left open (an offline the bot missed): open, started over `minAgeMs` ago. */
        async openStreams() {
            return (await q("SELECT * FROM stream_highlight_streams WHERE state = 'live' LIMIT 200")).map(streamRow);
        },
        async dueForRanking(now) {
            return (await q("SELECT * FROM stream_highlight_streams WHERE state = 'ended' AND rank_after <= ? ORDER BY rank_after LIMIT 10", [dt(now)])).map(streamRow);
        },
        async streamById(id) {
            const [r] = await q('SELECT * FROM stream_highlight_streams WHERE id = ?', [id]);
            return streamRow(r);
        },
        async listStreams(profileId, { limit = 30 } = {}) {
            return (await q(`SELECT s.*, (SELECT COUNT(*) FROM stream_highlight_moments m WHERE m.stream_ref = s.id) AS moment_count
                               FROM stream_highlight_streams s WHERE s.profile_id = ? ORDER BY s.started_at DESC LIMIT ?`, [profileId, Math.min(100, limit)])).map(streamRow);
        },
        async updateStream(id, patch) {
            const cols = {
                vodId: 'vod_id', vodUrl: 'vod_url', vodCreatedAt: 'vod_created_at', vodDurationS: 'vod_duration_s', state: 'state', rankedAt: 'ranked_at',
                notifiedAt: 'notified_at', audioState: 'audio_state', audioSource: 'audio_source', audioError: 'audio_error', audioLeaseHash: 'audio_lease_hash',
                audioLeasedUntil: 'audio_leased_until', audioAttempts: 'audio_attempts', audioPeaks: 'audio_peaks', rankAfter: 'rank_after',
            };
            const sets = [];
            const params = [];
            for (const [k, v] of Object.entries(patch)) {
                if (!cols[k]) continue;
                sets.push(`${cols[k]} = ?`);
                params.push(k === 'audioPeaks' ? json(v) : v instanceof Date ? v : v);
            }
            if (!sets.length) return;
            await q(`UPDATE stream_highlight_streams SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
        },

        // ── audio jobs (the owner's PC) ──
        async nextAudioJob(since) {
            const [r] = await q("SELECT * FROM stream_highlight_streams WHERE audio_state = 'queued' AND ended_at >= ? ORDER BY ended_at LIMIT 1", [dt(since)]);
            return streamRow(r);
        },
        async leaseAudio(id, { tokenHash, until }) {
            const r = await q("UPDATE stream_highlight_streams SET audio_state = 'leased', audio_lease_hash = ?, audio_leased_until = ?, audio_attempts = audio_attempts + 1 WHERE id = ? AND audio_state = 'queued'",
                [tokenHash, dt(until), id]);
            return Number(r?.affectedRows || 0) === 1;
        },
        async expiredAudioLeases(now) {
            return (await q("SELECT * FROM stream_highlight_streams WHERE audio_state = 'leased' AND audio_leased_until < ?", [dt(now)])).map(streamRow);
        },

        // ── moments ──
        async momentsFor(streamRef) {
            return (await q('SELECT * FROM stream_highlight_moments WHERE stream_ref = ? ORDER BY rank_no', [streamRef])).map(momentRow);
        },
        async momentById(profileId, id) {
            const [r] = await q('SELECT * FROM stream_highlight_moments WHERE id = ? AND profile_id = ?', [id, profileId]);
            return r ? momentRow(r) : null;
        },
        async replaceMoments(streamRef, profileId, moments) {
            const conn = typeof db.getConnection === 'function' ? await db.getConnection() : null;
            const run = async (sql, p) => (conn ? (await conn.query(sql, p))[0] : q(sql, p));
            try {
                if (conn) await conn.beginTransaction();
                await run('DELETE FROM stream_highlight_moments WHERE stream_ref = ?', [streamRef]);
                for (const [i, m] of moments.entries()) {
                    await run(`INSERT INTO stream_highlight_moments (stream_ref, profile_id, rank_no, at, offset_s, score, reasons, clip_id, clip_url, clip_edit_url, clip_created_at)
                               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [streamRef, profileId, i + 1, dt(m.at), m.offsetS, m.score, json(m.reasons || []), m.clipId || null, m.clipUrl || null, m.clipEditUrl || null, m.clipCreatedAt ? dt(m.clipCreatedAt) : null]);
                }
                if (conn) await conn.commit();
            } catch (err) {
                if (conn) await conn.rollback().catch(() => {});
                throw err;
            } finally { conn?.release?.(); }
        },
        async setClip(profileId, momentId, { clipId, clipUrl, clipEditUrl }) {
            await q('UPDATE stream_highlight_moments SET clip_id = ?, clip_url = ?, clip_edit_url = ?, clip_created_at = NOW() WHERE id = ? AND profile_id = ?',
                [clipId, clipUrl, clipEditUrl || null, momentId, profileId]);
        },

        /** The stream bot events that can make a moment, in [from, to]. Test events never count. */
        async eventsBetween(profileId, from, to) {
            const rows = await q(`SELECT type, amount, currency, metadata, occurred_at FROM \`${eventsTable}\`
                                   WHERE profile_id = ? AND occurred_at BETWEEN ? AND ? AND is_test = 0 AND type IN (?) ORDER BY occurred_at LIMIT 5000`,
            [profileId, dt(from), dt(to), RANKED_EVENT_TYPES]);
            return rows.map((r) => ({ type: r.type, amount: r.amount == null ? null : Number(r.amount), currency: r.currency, metadata: parse(r.metadata, {}), at: dt(r.occurred_at) }));
        },

        /** /privacy export for a streamer's profile (no audio, nothing about viewers). */
        async exportProfile(profileId) {
            const streams = await q(`SELECT id, platform, channel_login, stream_id, started_at, ended_at, state, vod_id, vod_url, audio_state, audio_source, audio_peaks
                                      FROM stream_highlight_streams WHERE profile_id = ? ORDER BY started_at DESC LIMIT 500`, [profileId]);
            const moments = await q('SELECT stream_ref, rank_no, at, offset_s, score, reasons, clip_url FROM stream_highlight_moments WHERE profile_id = ? ORDER BY id DESC LIMIT 5000', [profileId]);
            const minutes = await q('SELECT platform, minute, `lines`, chatters, emotes, laugh, hype, caps, clip, top_repeat FROM stream_highlight_minutes WHERE profile_id = ? ORDER BY minute DESC LIMIT 20000', [profileId]);
            return { streams, moments, minutes };
        },
    };
}

export default { createHighlightStore, STREAM_STATE, AUDIO_STATE, RANKED_EVENT_TYPES };
