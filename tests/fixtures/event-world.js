/*
 * A server with two channels and the tables of the event cards (core/event-cards.js), the date polls (core/event-date-polls.js) and the
 * calendar link (core/event-calendar.js), kept in memory with what their queries do. Shared by tests/event-cards.test.js and
 * tests/event-dates.test.js. No database, no Discord.
 */
import assert from 'node:assert/strict';
import * as E from '../../core/event-cards.js';

export const G = '200000000000000001', CH = '400000000000000001', OTHER = '400000000000000002', ROLE = '500000000000000001', ADMIN = '300000000000000009', HELPER = '300000000000000008';
export const [ANA, BEN, CLEO, DAN] = [1, 2, 3, 4].map((n) => `30000000000000000${n}`);
export const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const now = Date.UTC(2026, 11, 29, 12);
const no = (code, message = 'Discord said no') => Object.assign(new Error(message), { code });
export const discordTime = (at, style) => `<t:${at / 1000}:${style}>`;

export function world() {
    const w = { nights: [], answers: [], polls: [], votes: [], links: [], posts: [], refuse: null, tick: 0, slowDiscord: null };
    const card = (id) => w.nights.find((n) => n.id === id);
    const answer = (night, user) => w.answers.find((a) => a.night_id === night && a.discord_user_id === user);
    const open = (n) => n && n.title !== null && n.closed_at === null;
    const poll = (id) => w.polls.find((x) => x.id === id);
    const eventOf = (id) => w.nights.find((n) => n.poll_id === id);
    const change = (rows, values) => { for (const r of rows) Object.assign(r, values); return [{ affectedRows: rows.length }]; };
    const inOrder = (list) => [...list].sort((a, b) => a.updated_at - b.updated_at).map((a) => ({ ...a, id: a.discord_user_id }));
    /** The queries of core/event-date-polls.js and core/event-calendar.js. */
    const byTime = (list) => [...list].sort((a, b) => a.said_at - b.said_at).map((v) => ({ ...v, id: v.discord_user_id }));
    const free = (x, before) => x && !x.closed_at && (!x.choosing_at || x.choosing_at <= before);
    function pollSql(s, p) {
        if (/^INSERT INTO event_date_polls/.test(s)) {
            const names = /\(([^)]+)\) VALUES/.exec(s)[1].split(', ');
            const id = Math.max(0, ...w.polls.map((x) => x.id)) + 1;
            w.polls.push({ id, message_id: null, stopped_at: null, host_told_at: null, choosing_at: null, chosen: null, closed_at: null, cancelled: 0, voters_told_at: null, settled_at: null, problem: null, ...Object.fromEntries(names.map((n, i) => [n, p[i]])) });
            return [{ affectedRows: 1, insertId: id }];
        }
        if (/^INSERT INTO event_date_votes/.test(s)) {
            const [user, id, at, before] = p, x = poll(id);
            if (!x || x.closed_at || x.stopped_at || !(x.closes_at > at) || (x.choosing_at && x.choosing_at > before) || eventOf(id)) return [{ affectedRows: 0 }];
            w.tick++;
            for (const [, place, can] of s.matchAll(/SELECT (\d+) AS nr, (\d) AS says/g)) {
                const had = w.votes.find((v) => v.poll_id === id && v.discord_user_id === user && v.place === Number(place));
                if (!had) w.votes.push({ poll_id: id, discord_user_id: user, place: Number(place), can: Number(can), said_at: w.tick });
                else if (had.can !== Number(can)) Object.assign(had, { can: Number(can), said_at: w.tick });
            }
            return [{ affectedRows: 1 }];
        }
        if (/^INSERT IGNORE INTO steam_game_night_rsvps/.test(s)) {
            const [night, id, place] = p;
            for (const v of w.votes) if (v.poll_id === id && v.place === place && v.can && !answer(night, v.discord_user_id)) w.answers.push({ night_id: night, discord_user_id: v.discord_user_id, status: 'in', waited: 0, updated_at: v.said_at });
            return [{ affectedRows: 1 }];
        }
        if (/^SELECT discord_user_id AS id, place/.test(s)) return [byTime(w.votes.filter((v) => v.poll_id === p[0]))];
        if (/^SELECT place, can FROM event_date_votes/.test(s)) return [w.votes.filter((v) => v.poll_id === p[0] && v.discord_user_id === p[1]).map((v) => ({ ...v }))];
        if (/^SELECT poll_id, discord_user_id AS id/.test(s)) return [byTime(w.votes.filter((v) => p[0].includes(v.poll_id)))];
        if (/^SELECT DISTINCT p\.id FROM event_date_votes/.test(s)) return [w.polls.filter((x) => x.guild_id === p[1] && !x.closed_at && w.votes.some((v) => v.poll_id === x.id && v.discord_user_id === p[0])).map((x) => ({ id: x.id }))];
        if (/^SELECT \* FROM steam_game_nights WHERE poll_id = \?/.test(s)) return [[eventOf(p[0])].filter(Boolean).map((n) => ({ ...n }))];
        if (/^SELECT \* FROM event_date_polls WHERE id = \?/.test(s)) return [w.polls.filter((x) => x.id === p[0] && x.guild_id === p[1] && !(x.closed_at && /closed_at IS NULL/.test(s))).map((x) => ({ ...x }))];
        if (/^SELECT \* FROM event_date_polls WHERE guild_id = \?/.test(s)) return [w.polls.filter((x) => x.guild_id === p[0] && !x.closed_at).map((x) => ({ ...x }))];
        if (/^SELECT p\.\*, n\.id AS event_id/.test(s)) {
            return [w.polls.filter((x) => !x.settled_at && (x.closed_at || eventOf(x.id) || x.last_at <= p[0] || (x.closes_at <= p[1] && (!x.stopped_at || !x.host_told_at)) || (!x.message_id && (!x.tried_at || x.tried_at <= p[2])))).map((x) => ({ ...x, event_id: eventOf(x.id)?.id ?? null }))];
        }
        if (/^DELETE FROM event_date_votes/.test(s)) { w.votes = w.votes.filter((v) => v.poll_id !== p[0] || v.discord_user_id !== p[1]); return [{ affectedRows: 1 }]; }
        if (/^DELETE FROM event_date_polls WHERE id = \? AND message_id IS NULL/.test(s)) { w.polls = w.polls.filter((x) => x.id !== p[0] || x.message_id); return [{ affectedRows: 1 }]; }
        if (/^DELETE FROM steam_game_night_rsvps WHERE night_id = \?$/.test(s)) { w.answers = w.answers.filter((a) => a.night_id !== p[0]); return [{ affectedRows: 1 }]; }
        if (/^UPDATE steam_game_nights SET revision/.test(s)) { const n = card(p[1]); return change([n], { revision: n.revision + 1, changed_at: p[0] }); }
        if (/SET message_id = \?, problem = \?, tried_at = \? WHERE id = \?/.test(s) && /event_date_polls/.test(s)) return change([poll(p[3])], { message_id: p[0], problem: p[1], tried_at: p[2] });
        if (/SET choosing_at = \?, chosen = COALESCE/.test(s)) return change([poll(p[2])].filter((x) => free(x, p[3])), { choosing_at: p[0], chosen: p[1] ?? poll(p[2]).chosen });
        if (/SET choosing_at = NULL, chosen = \?/.test(s)) return change([poll(p[1])].filter((x) => !x.closed_at), { choosing_at: null, chosen: p[0] });
        if (/SET closed_at = \?, stopped_at = COALESCE/.test(s)) return change([poll(p[2])].filter((x) => !x.closed_at), { closed_at: p[0], stopped_at: poll(p[2]).stopped_at ?? p[1], choosing_at: null, problem: null });
        if (/SET closed_at = \?, cancelled = 1 .*NOT EXISTS/.test(s) && /event_date_polls/.test(s)) return change([poll(p[1])].filter((x) => !x.closed_at && !eventOf(x.id)), { closed_at: p[0], cancelled: 1 });
        if (/^UPDATE event_date_polls SET closed_at = \?, choosing_at = NULL/.test(s)) return change([poll(p[1])].filter((x) => free(x, p[2])), { closed_at: p[0], choosing_at: null });
        if (/SET (host_told_at|voters_told_at) = \?/.test(s)) { const name = /SET (\w+)/.exec(s)[1]; return change([poll(p[1])].filter((x) => !x[name] && !(x.closed_at && /closed_at IS NULL/.test(s))), { [name]: p[0] }); }
        if (/SET settled_at = \?/.test(s)) return change([poll(p[1])], { settled_at: p[0] });
        if (/SET stopped_at = \?, problem = \?, host_told_at = \?/.test(s)) return change([poll(p[3])].filter((x) => !x.stopped_at && !x.closed_at), { stopped_at: p[0], problem: p[1], host_told_at: p[2] });
        if (/^SELECT id FROM steam_game_nights WHERE poll_id = \? AND message_id IS NULL/.test(s)) return [[eventOf(p[0])].filter((n) => n && !n.message_id).map((n) => ({ id: n.id }))];
        if (/^DELETE FROM steam_game_nights WHERE id = \? AND message_id IS NULL AND \(problem/.test(s)) {
            const n = card(p[0]), goes = n && !n.message_id && (n.problem || !n.tried_at || n.tried_at <= p[1]);
            if (goes) w.nights = w.nights.filter((x) => x !== n);
            return [{ affectedRows: goes ? 1 : 0 }];
        }
        if (/^SELECT left_at FROM guilds/.test(s)) return [[{ left_at: w.leftAt ?? null }]];
        if (/^UPDATE event_date_polls SET problem = \?/.test(s)) return change([poll(p[1])], { problem: p[0] });
        if (/^SELECT token FROM event_calendar_links/.test(s)) return [w.links.filter((l) => l.guild_id === p[0])];
        if (/^SELECT guild_id FROM event_calendar_links/.test(s)) return [w.links.filter((l) => l.token_hash === p[0])];
        if (/^INSERT INTO event_calendar_links/.test(s)) { w.links = [...w.links.filter((l) => l.guild_id !== p[0]), { guild_id: p[0], token: p[1], token_hash: p[2] }]; return [{ affectedRows: 1 }]; }
        if (/^DELETE FROM event_calendar_links/.test(s)) { w.links = w.links.filter((l) => l.guild_id !== p[0]); return [{ affectedRows: 1 }]; }
        if (/revision, changed_at, created_at FROM steam_game_nights/.test(s)) return [w.nights.filter((n) => n.guild_id === p[0] && n.title !== null && n.starts_at > p[1]).map((n) => ({ ...n })).sort((a, b) => b.starts_at - a.starts_at || b.id - a.id)];
        return null;
    }
    w.db = { execute: async (sql, p = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (p.includes(undefined)) throw new Error(`undefined in ${s}`);
        assert.equal((s.match(/\?/g) ?? []).length, p.length, s);
        if (w.old && /title|closed_at|waited/.test(s)) throw no('ER_BAD_FIELD_ERROR');
        if ((w.old || w.before792) && /event_date_|event_calendar|poll_id|revision/.test(s)) throw no('ER_NO_SUCH_TABLE');
        const polled = pollSql(s, p);
        if (polled) return polled;
        if (/^INSERT IGNORE INTO steam_game_nights/.test(s)) {
            const [guild_id, channel_id, host_id, title, note, image_url, seats, starts_at, remind_minutes, reminded_at, ping_role_id, repeat_rule, prev_id, tried_at, poll_id = null] = p;
            if ((prev_id && w.nights.some((n) => n.prev_id === prev_id)) || (poll_id && eventOf(poll_id))) return [{ affectedRows: 0, insertId: 0 }];
            const id = Math.max(0, ...w.nights.map((n) => n.id)) + 1;
            w.nights.push({ id, guild_id, channel_id, message_id: null, host_id, app_id: null, when_text: null, starts_at, note, title, image_url, seats, remind_minutes, reminded_at, ping_role_id, repeat_rule, prev_id, closed_at: null, cancelled: 0, tried_at, problem: null, poll_id, revision: 0, changed_at: null, created_at: new Date(now) });
            return [{ affectedRows: 1, insertId: id }];
        }
        if (/^INSERT INTO steam_game_night_rsvps/.test(s)) {
            const had = answer(p[0], p[1]); w.tick++;
            if (!had) w.answers.push({ night_id: p[0], discord_user_id: p[1], status: p[2], waited: 0, updated_at: w.tick });
            else if (had.status !== p[2]) { if (/waited = IF/.test(s)) had.waited = 0; had.status = p[2]; had.updated_at = w.tick; }
            return [{ affectedRows: 1 }];
        }
        if (/SELECT n\.\* FROM steam_game_night_rsvps r JOIN/.test(s)) return [w.nights.filter((n) => open(n) && n.guild_id === p[1] && answer(n.id, p[0])).map((n) => ({ ...n }))];
        if (/^SELECT night_id, .* WHERE night_id IN \(\?\)/.test(s)) return [inOrder(w.answers.filter((a) => p[0].includes(a.night_id)))];
        if (/FROM steam_game_night_rsvps WHERE night_id = \?/.test(s) && /^SELECT/.test(s)) return [inOrder(w.answers.filter((a) => a.night_id === p[0]))];
        if (/SET waited = \?, updated_at = updated_at/.test(s)) return change([answer(p[1], p[2])].filter((a) => a?.waited === p[3]), { waited: p[0] });
        if (/^DELETE FROM steam_game_night_rsvps/.test(s)) { w.answers = w.answers.filter((a) => a !== answer(p[0], p[1])); return [{ affectedRows: 1 }]; }
        if (/^DELETE FROM steam_game_nights WHERE id = \? AND message_id IS NULL/.test(s)) { w.nights = w.nights.filter((n) => n.id !== p[0] || n.message_id); return [{ affectedRows: 1 }]; }
        if (/^SELECT \* FROM steam_game_nights WHERE id = \? AND guild_id = \?/.test(s)) return [w.nights.filter((n) => open(n) && n.id === p[0] && n.guild_id === p[1]).map((n) => ({ ...n }))];
        if (/^SELECT \* FROM steam_game_nights WHERE id = \?/.test(s)) return [w.nights.filter((n) => n.id === p[0]).map((n) => ({ ...n }))];
        if (/^SELECT \* FROM steam_game_nights WHERE guild_id = \?/.test(s)) return [w.nights.filter((n) => open(n) && n.guild_id === p[0]).map((n) => ({ ...n }))];
        if (/^SELECT \* FROM steam_game_nights WHERE closed_at IS NULL AND title IS NOT NULL/.test(s)) {
            return [w.nights.filter((n) => open(n) && (n.starts_at <= p[0] || (!n.message_id && (!n.tried_at || n.tried_at <= p[1]))
                || (!n.reminded_at && n.remind_minutes && n.starts_at > p[2] && n.starts_at - n.remind_minutes * MIN <= p[3]))).map((n) => ({ ...n }))];
        }
        if (/^UPDATE steam_game_nights SET tried_at = \?, problem = NULL/.test(s)) return change([card(p[1])].filter((n) => open(n) && !n.message_id && (p.length === 2 || !n.tried_at || n.tried_at <= p[2])), { tried_at: p[0], problem: null });
        if (/SET message_id = \?, problem = \?, tried_at = \?/.test(s)) return change([card(p[3])], { message_id: p[0], problem: p[1], tried_at: p[2] });
        if (/SET channel_id = \?, title = \?/.test(s)) {
            const [channel_id, title, note, image_url, seats, starts_at, remind_minutes, reminded_at, ping_role_id, repeat_rule, id] = p;
            return change([card(id)].filter(open), { channel_id, title, note, image_url, seats, starts_at, remind_minutes, reminded_at, ping_role_id, repeat_rule, problem: null });
        }
        if (/SET channel_id = \?, message_id = \?, problem = NULL/.test(s)) return change([card(p[2])], { channel_id: p[0], message_id: p[1], problem: null });
        if (/SET reminded_at = NULL WHERE id = \?/.test(s)) return change([card(p[0])], { reminded_at: null });
        if (/SET reminded_at = \?, problem = \? WHERE id = \? AND reminded_at IS NULL/.test(s)) return change([card(p[2])].filter((n) => !n.reminded_at), { reminded_at: p[0], problem: p[1] });
        if (/SET problem = \? WHERE id = \?/.test(s)) return change([card(p[1])], { problem: p[0] });
        if (/SET closed_at = \?/.test(s)) return change([card(p[1])].filter(open), { closed_at: p[0], ...(/cancelled = 1/.test(s) ? { cancelled: 1 } : {}) });
        if (/^SELECT/.test(s)) return [[]];
        throw new Error('unexpected SQL: ' + s);
    } };
    w.db.query = w.db.execute;
    const channel = (id, name) => ({
        id, name, isTextBased: () => true, permissionsFor: () => ({ has: () => !w.readOnly?.includes(id) }),
        send: async (m) => { await w.meanwhile?.(); if (w.refuse || w.refuseIn === id) throw no(w.refuse || 50013); const post = { id: String(900000000000000000n + BigInt(w.posts.length + 1)), in: id, ...m }; w.posts.push(post); return post; },
        messages: {
            fetch: async ({ message }) => { if (w.slowDiscord) throw no(w.slowDiscord); if (!w.posts.some((m) => m.id === message && !m.deleted)) throw no(10008); return {}; },
            edit: async (mid, m) => { const post = w.posts.find((x) => x.id === mid && !x.deleted); if (!post) throw no(10008); Object.assign(post, m, { edits: (post.edits ?? 0) + 1 }); },
            delete: async (mid) => { w.posts.find((x) => x.id === mid).deleted = true; },
        },
    });
    const cache = new Map([[CH, channel(CH, 'events')], [OTHER, channel(OTHER, 'general')]]);
    const people = { [ANA]: 'Ana', [BEN]: 'Ben', [CLEO]: 'Cleo', [DAN]: 'Dan', [ADMIN]: 'Ada' };
    // HELPER may manage the server, but not mention every role
    const helper = { id: HELPER, permissions: { has: (bit) => bit !== 8n && bit !== 1n << 17n }, roles: { highest: { position: 5 } } };
    w.guild = {
        id: G, name: 'Test server', ownerId: ADMIN, client: null, roles: { cache: new Map([[ROLE, { id: ROLE, name: 'Raiders', mentionable: false }]]) },
        channels: { cache, fetch: async (id) => { if (!cache.has(id)) throw no(10003); return cache.get(id); } },
        members: { cache: new Map(Object.entries(people).map(([id, displayName]) => [id, { id, displayName, user: { id, username: displayName.toLowerCase() } }])), me: { permissions: { has: () => true } }, fetch: async (asked) => { const id = asked?.user ?? asked; return id === HELPER ? helper : w.guild.members.cache.get(id); } },
    };
    w.create = (input = {}, userId = ADMIN, at = now) => E.createEvent({ guild: w.guild, userId, input: { title: 'Raid night', start: '2027-01-15 20:00', timezone: 'Europe/Berlin', channel_id: CH, ...input }, db: w.db, now: at });
    w.edit = (id, input, { userId = ADMIN, at = now, tellThem = false } = {}) => { const n = card(id); return E.editEvent({ guild: w.guild, userId, id, tellThem, db: w.db, now: at, input: { ...n, start: `<t:${n.starts_at / 1000}>`, timezone: 'UTC', repeat: E.repeatOf(n.repeat_rule), ...input } }); };
    w.run = (at, botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, w.guild]]) } }) }) => E.runEventCards({ db: w.db, now: at, botManager });
    /** Somebody presses a button. Returns what only they see. */
    w.press = async (userId, status, id = 1) => {
        const night = { ...card(id) }; const said = [];
        const post = w.posts.find((m) => m.id === night.message_id);
        await E.answerEvent({ guild: w.guild, user: { id: userId }, deferUpdate: async () => {}, editReply: async (m) => { Object.assign(post, m); }, followUp: async (m) => { said.push(m.content); } }, night, status, { db: w.db });
        return said;
    };
    w.look = (n = 0) => { const e = w.posts[n].embeds[0].toJSON(); return { title: e.title, footer: e.footer?.text, ...Object.fromEntries(e.fields.map((f) => [f.name, f.value.replace(/\]\(https:\/\/discord\.com\/users\/\d+\)/g, '').replace(/\[/g, '')])), buttons: w.posts[n].components.flatMap((r) => r.toJSON().components.map((b) => b.label)) }; };
    return w;
}
export const start = Date.UTC(2027, 0, 15, 19);   // 20:00 in Berlin
