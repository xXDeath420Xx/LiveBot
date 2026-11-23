/*
 * Wave A: Twitch channel tools for Studio Web and the automation steps: stream tags, the stream schedule, and whispers.
 * All through the existing Helix client (helix.js call(): the streamer's own Stream bot grant, refreshed before use).
 *
 *   tags                  GET /helix/channels (tags), PATCH /helix/channels { tags }            channel:manage:broadcast (already granted)
 *   schedule              GET /helix/schedule (app or user token, no scope to read)
 *                         POST / PATCH / DELETE /helix/schedule/segment                        channel:manage:schedule (new in wave A)
 *                         PATCH /helix/schedule/settings (vacation)                            channel:manage:schedule
 *   whisper               POST /helix/whispers from the streamer to a viewer                    user:manage:whispers (new in wave A).
 *                         Twitch needs a verified phone number on the sending account and rate-limits whispers.
 *
 *   cleanTags(input)                      → { ok, errors[], value: string[] }   Twitch's rules: at most 10, 1-25 letters/digits, no spaces
 *   cleanSegment(input, { partial })      → { ok, errors[], value }             a schedule segment from the page
 *   createChannelTools({ helix })         → { getTags, setTags, schedule, addSegment, editSegment, deleteSegment, vacation, whisper }
 * Tested in tests/wave-a-basics.test.js against a fake Helix.
 */
export const SCOPE = Object.freeze({ broadcast: 'channel:manage:broadcast', schedule: 'channel:manage:schedule', whispers: 'user:manage:whispers' });

const TAG = /^[\p{L}\p{N}]{1,25}$/u;
export function cleanTags(input) {
    const raw = Array.isArray(input) ? input : String(input ?? '').split(/[\s,]+/);
    const errors = [];
    const out = [];
    for (const t of raw.map((x) => String(x ?? '').trim().replace(/^#/, '')).filter(Boolean)) {
        if (!TAG.test(t)) { errors.push(`"${t.slice(0, 30)}" is not a Twitch tag: 1 to 25 letters or numbers, no spaces or symbols.`); continue; }
        if (!out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t);
    }
    if (out.length > 10) errors.push('Twitch allows at most 10 tags.');
    return { ok: !errors.length, errors, value: out.slice(0, 10) };
}

const ZONE_OK = (z) => { try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return true; } catch { return false; } };
export function cleanSegment(b = {}, { partial = false } = {}) {
    const errors = [];
    const v = {};
    if (!partial || b.startTime !== undefined) {
        const t = Date.parse(String(b.startTime || ''));
        if (!Number.isFinite(t)) errors.push('Pick a start date and time.');
        else v.start_time = new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
    }
    if (!partial || b.timezone !== undefined) {
        const z = String(b.timezone || '').trim();
        if (!z || !ZONE_OK(z)) errors.push('Pick a time zone.'); else v.timezone = z;
    }
    if (!partial || b.durationMin !== undefined) {
        const d = Math.round(Number(b.durationMin));
        if (!Number.isFinite(d) || d < 30 || d > 1380) errors.push('A stream on the schedule is 30 minutes to 23 hours long.'); else v.duration = String(d);
    }
    if (!partial) v.is_recurring = b.recurring === true || b.recurring === 'true';
    if (b.title !== undefined) v.title = String(b.title || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 140);
    if (b.categoryId !== undefined && b.categoryId !== '' && b.categoryId !== null) {
        if (!/^\d{1,20}$/.test(String(b.categoryId))) errors.push('Pick a category from the list.'); else v.category_id = String(b.categoryId);
    }
    if (partial && b.canceled !== undefined) v.is_canceled = b.canceled === true || b.canceled === 'true';
    return { ok: !errors.length, errors, value: v };
}

const segView = (s) => ({ id: String(s.id), startTime: s.start_time, endTime: s.end_time || null, title: s.title || '', recurring: !!s.is_recurring,
    canceledUntil: s.canceled_until || null, category: s.category ? { id: String(s.category.id), name: s.category.name } : null });

export function createChannelTools({ helix }) {
    const call = (pid, method, path, o) => helix.call(pid, method, path, o);
    return {
        async getTags(pid) {
            const { data } = await call(pid, 'GET', '/channels', { query: (me) => ({ broadcaster_id: me.userId }) });
            const ch = data?.data?.[0] || {};
            return { tags: Array.isArray(ch.tags) ? ch.tags.map(String) : [], title: ch.title || '', category: ch.game_name || '' };
        },
        async setTags(pid, tags) {
            const v = cleanTags(tags);
            if (!v.ok) throw Object.assign(new Error(v.errors[0]), { code: 'bad_tags', status: 400 });
            await call(pid, 'PATCH', '/channels', { query: (me) => ({ broadcaster_id: me.userId }), body: { tags: v.value }, need: [SCOPE.broadcast] });
            return { tags: v.value };
        },
        /** The next segments (up to 25) and the vacation, if any. A channel with no schedule yet: empty list (Twitch answers 404). */
        async schedule(pid) {
            try {
                const { data } = await call(pid, 'GET', '/schedule', { query: (me) => ({ broadcaster_id: me.userId, first: 25 }) });
                const d = data?.data || {};
                return { segments: (d.segments || []).map(segView), vacation: d.vacation ? { start: d.vacation.start_time, end: d.vacation.end_time } : null };
            } catch (err) {
                if (err?.status === 404) return { segments: [], vacation: null };
                throw err;
            }
        },
        async addSegment(pid, input) {
            const v = cleanSegment(input);
            if (!v.ok) throw Object.assign(new Error(v.errors[0]), { code: 'bad_segment', status: 400, errors: v.errors });
            const { data } = await call(pid, 'POST', '/schedule/segment', { query: (me) => ({ broadcaster_id: me.userId }), body: v.value, need: [SCOPE.schedule] });
            const s = data?.data?.segments?.[0];
            return s ? segView(s) : null;
        },
        async editSegment(pid, id, input) {
            if (!/^[A-Za-z0-9+/=_-]{1,300}$/.test(String(id || ''))) throw Object.assign(new Error('That is not a schedule entry.'), { code: 'bad_id', status: 400 });
            const v = cleanSegment(input, { partial: true });
            if (!v.ok) throw Object.assign(new Error(v.errors[0]), { code: 'bad_segment', status: 400, errors: v.errors });
            const { data } = await call(pid, 'PATCH', '/schedule/segment', { query: (me) => ({ broadcaster_id: me.userId, id: String(id) }), body: v.value, need: [SCOPE.schedule] });
            const s = data?.data?.segments?.[0];
            return s ? segView(s) : null;
        },
        async deleteSegment(pid, id) {
            if (!/^[A-Za-z0-9+/=_-]{1,300}$/.test(String(id || ''))) throw Object.assign(new Error('That is not a schedule entry.'), { code: 'bad_id', status: 400 });
            await call(pid, 'DELETE', '/schedule/segment', { query: (me) => ({ broadcaster_id: me.userId, id: String(id) }), need: [SCOPE.schedule] });
            return { deleted: true };
        },
        /** { on, start, end, timezone }: a vacation hides the schedule's segments in that window. */
        async vacation(pid, { on, start = null, end = null, timezone = 'UTC' }) {
            const query = (me) => {
                const qy = { broadcaster_id: me.userId, is_vacation_enabled: on ? 'true' : 'false' };
                if (on) {
                    const a = Date.parse(String(start || '')); const b = Date.parse(String(end || ''));
                    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) throw Object.assign(new Error('Pick when the break starts and ends.'), { code: 'bad_vacation', status: 400 });
                    Object.assign(qy, { vacation_start_time: new Date(a).toISOString(), vacation_end_time: new Date(b).toISOString(), timezone: ZONE_OK(timezone) ? timezone : 'UTC' });
                }
                return qy;
            };
            await call(pid, 'PATCH', '/schedule/settings', { query, need: [SCOPE.schedule] });
            return { on: !!on };
        },
        /** A whisper from the streamer's account. toUserId: a Twitch user id. */
        async whisper(pid, toUserId, message) {
            const to = String(toUserId || '');
            if (!/^\d{1,20}$/.test(to)) throw Object.assign(new Error('That is not a Twitch user.'), { code: 'bad_user', status: 400 });
            const m = String(message || '').trim().slice(0, 500);
            if (!m) throw Object.assign(new Error('The whisper is empty.'), { code: 'empty', status: 400 });
            await call(pid, 'POST', '/whispers', { query: (me) => ({ from_user_id: me.userId, to_user_id: to }), body: { message: m }, need: [SCOPE.whispers] });
            return { to, message: m };
        },
    };
}

export default { cleanTags, cleanSegment, createChannelTools, SCOPE };
