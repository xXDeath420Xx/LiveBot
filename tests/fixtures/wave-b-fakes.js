/*
 * Fakes for the Wave B moderation tests (tests/wave-b-attach.test.js, tests/wave-b-routes.test.js): an in-memory moderation store
 * with createModStore's methods, and a stream bot "box" whose Twitch, Kick, YouTube, chat and engine calls only record what they
 * were asked. Nothing here reaches a network, a database or a real chat.
 */
import { createFeed } from '../../core/stream-bot/feed.js';

export function memModStore() {
    const s = { logs: [], chat: [], members: [], shared: [], matches: [] };
    const logRow = (r) => ({ ...r });
    return {
        s,
        available: async () => true,
        addLog: async (pid, row) => { const id = s.logs.length + 1; s.logs.push({ id, profileId: pid, kind: row.kind, action: row.action, platform: row.platform || null, target: row.target || null, detail: row.detail || {}, undo: row.undo || null, actor: row.actor || null, undoneAt: null, expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null, expiredAt: null, createdAt: new Date().toISOString() }); return id; },
        getLog: async (pid, id) => { const r = s.logs.find((x) => x.profileId === pid && x.id === Number(id)); return r ? logRow(r) : null; },
        listLog: async (pid, { kind = '', limit = 50 } = {}) => s.logs.filter((x) => x.profileId === pid && (!kind || x.kind === kind)).slice().reverse().slice(0, limit).map(logRow),
        addUndo: async (pid, id, more) => { const r = s.logs.find((x) => x.id === id); r.undo = { ...(r.undo || {}), timeouts: [...(r.undo?.timeouts || []), ...more] }; },
        markUndone: async (pid, id, result) => { const r = s.logs.find((x) => x.id === id); r.undoneAt = new Date().toISOString(); r.detail = { ...r.detail, undoResult: result }; },
        dueExpiries: async () => s.logs.filter((x) => x.expiresAt && Date.parse(x.expiresAt) <= Date.now() && !x.expiredAt && !x.undoneAt).map(logRow),
        markExpired: async (id) => { s.logs.find((x) => x.id === id).expiredAt = new Date().toISOString(); },
        addChat: async (pid, l) => { s.chat.push({ id: s.chat.length + 1, profileId: pid, platform: l.platform, channelId: l.channelId, messageId: l.messageId, user: l.user, text: l.text, removed: null, at: new Date(l.at).toISOString() }); },
        markChatRemoved: async (pid, ids, by) => { let n = 0; for (const c of s.chat) if (c.profileId === pid && ids.includes(c.messageId) && !c.removed) { c.removed = by; n++; } return n; },
        searchChat: async (pid, { text = '', user = '' } = {}) => s.chat.filter((c) => c.profileId === pid && (!text || c.text.toLowerCase().includes(text.toLowerCase())) && (!user || c.user?.login === user)).slice().reverse(),
        chatAround: async (pid, id) => s.chat.filter((c) => c.profileId === pid && Math.abs(c.id - id) <= 25),
        chatCount: async (pid) => s.chat.filter((c) => c.profileId === pid).length,
        clearChat: async (pid) => { const n = s.chat.filter((c) => c.profileId === pid).length; s.chat = s.chat.filter((c) => c.profileId !== pid); return n; },
        members: async (pid) => s.members.filter((m) => m.profileId === pid).map((m) => ({ ...m })),
        setMember: async (pid, m) => { const i = s.members.findIndex((x) => x.profileId === pid && x.platform === m.platform); const v = { profileId: pid, ...m }; if (i >= 0) s.members[i] = v; else s.members.push(v); },
        addShared: async (pid, b) => { if (!s.shared.some((x) => x.pid === pid && x.platform === b.platform && x.userId === String(b.userId))) s.shared.push({ id: s.shared.length + 1, pid, ...b, userId: String(b.userId) }); },
        removeShared: async (pid, platform, userId) => { const n = s.shared.length; s.shared = s.shared.filter((x) => !(x.pid === pid && x.platform === platform && x.userId === String(userId))); return n - s.shared.length; },
        findShared: async (platform, userId, except) => s.shared.filter((b) => b.platform === platform && b.userId === String(userId) && b.pid !== except && s.members.some((m) => m.profileId === b.pid && m.platform === platform && m.share)).map((b) => ({ ...b, source: `chan${b.pid}` })),
        listShared: async ({ mineOf = null } = {}) => s.shared.filter((b) => !mineOf || b.pid === mineOf).map((b) => ({ ...b })),
        addMatch: async (pid, b) => { if (s.matches.some((m) => m.pid === pid && m.banId === b.id)) return false; s.matches.push({ id: s.matches.length + 1, pid, banId: b.id, platform: b.platform, userId: b.userId, login: b.login, status: 'pending' }); return true; },
        listMatches: async (pid) => s.matches.filter((m) => m.pid === pid && m.status === 'pending'),
        getMatch: async (pid, id) => s.matches.find((m) => m.pid === pid && m.id === Number(id)) || null,
        resolveMatch: async (pid, id, status) => { s.matches.find((m) => m.id === Number(id)).status = status; },
        decidedMatch: async (pid, banId) => s.matches.find((m) => m.pid === pid && m.banId === banId && m.status !== 'pending')?.status || null,
    };
}

export const OWNER = '100000000000000888';

/** A stream bot box for attachModeration with recording fakes. grantScopes: the Stream bot grant's scopes. */
export function fakeBox({ grantScopes = ['moderator:manage:banned_users', 'moderator:manage:chat_messages', 'moderator:manage:chat_settings', 'moderator:manage:shield_mode', 'moderator:manage:automod', 'moderator:manage:blocked_terms'], live = true } = {}) {
    const calls = [];
    const profile = { id: 7, enabled: true, ownerDiscordId: OWNER, displayName: 'Maple Hollow', settings: {} };
    const chans = [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv', display_name: 'MapleHollow_TV' }, { platform: 'kick', platform_user_id: '700', login: 'maplehollow', display_name: 'maplehollow' }];
    const store = {
        prefix: 'stream_bot_',
        ensureProfile: async () => profile,
        getProfile: async (id) => (Number(id) === 7 ? profile : null),
        getProfileByOwner: async (o) => (o === OWNER ? profile : null),
        listChannels: async () => chans,
        profilesForChannel: async (pl, id) => (chans.some((c) => c.platform === pl && c.platform_user_id === String(id)) ? [{ profileId: 7 }] : []),
        getTwitchGrant: async () => ({ twitch_user_id: '900000001', twitch_login: 'maplehollow_tv', status: 'active', scopes: grantScopes }),
        setSettingsKey: async (pid, k, v) => { profile.settings[k] = v == null ? null : JSON.parse(JSON.stringify(v)); },
        enabledAutomationsFor: async () => [{ id: 31, name: 'Read it out', trigger_type: 'chat', trigger_config: { match: { mode: 'contains', text: '!tts' } }, conditions: [], actions: [{ type: 'tts.say' }] }],
    };
    const need = (scope) => { if (!grantScopes.includes(scope)) throw Object.assign(new Error(`missing ${scope}`), { code: 'missing_scope', missing: [scope] }); };
    const helix = {
        call: async (pid, method, p, o = {}) => {
            for (const s of o.need || []) need(s);
            calls.push(['helix', method, p.split('?')[0], typeof o.body === 'function' ? o.body({ userId: '900000001' }) : o.body || null]);
            if (method === 'GET' && p === '/chat/settings') return { data: { data: [{ follower_mode: false, slow_mode: false }] } };
            if (method === 'GET' && p === '/moderation/shield_mode') return { data: { data: [{ is_active: false }] } };
            if (method === 'POST' && p === '/moderation/blocked_terms') return { data: { data: [{ id: 'term-1' }] } };
            return { data: { data: [] } };
        },
        deleteChat: async (pid, id) => { need('moderator:manage:chat_messages'); calls.push(['twitch.delete', id]); },
        banUser: async (pid, o) => { need('moderator:manage:banned_users'); calls.push(['twitch.ban', o.userId, o.seconds ?? null, o.reason || '']); return o; },
        userByLogin: async (pid, login) => ({ id: '555', login, name: login }),
    };
    const kick = { deleteMessage: async (ch, id) => { calls.push(['kick.delete', ch, id]); }, ban: async (ch, uid, o) => { calls.push(['kick.ban', ch, uid, o?.seconds ?? null]); } };
    const feed = createFeed();
    const raised = [];
    const ingest = { internal: async (pid, ev) => { raised.push(ev); feed.publish(pid, { ...ev, occurredAt: new Date().toISOString() }); return 1; }, allowInternal: () => {} };
    let runGate = null;
    const box = {
        store, feed, logger: null, pool: { execute: async () => [[]], query: async () => [[]] }, helix, kick, ingest,
        io: { channelsFor: async () => chans, sendChat: async (m) => { calls.push(['chat', m.platform, m.text]); return { ok: true }; }, streamInfo: async () => ({ live }) },
        engine: { setRunGate: (fn) => { runGate = fn; } },
        control: { queues: { gate: (p, a, start) => start() }, kick: { unban: async (ch, uid) => calls.push(['kick.unban', ch, uid]), userIdBySlug: async (ch, slug) => ({ id: '808', login: slug }) },
            twitch: { userInfo: async () => ({ createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString() }) } },
        viewers: { vstore: { byAccount: async () => null } },
        youtube: null,
    };
    return { box, calls, profile, raised, get runGate() { return runGate; } };
}

/** Publish an event and let the async hook finish. */
export async function publish(box, ev) {
    box.feed.publish(7, { occurredAt: new Date().toISOString(), metadata: {}, ...ev });
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}
