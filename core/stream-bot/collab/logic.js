/*
 * Who the streamer is playing with (2026-12-14, Maple: "let chat know who I'm collabing with", detected by itself). Pure.
 *
 *   sharedPartners(lastEvent)   the channels in the current Twitch Shared Chat as { name, login }: the newest shared_chat.* event when
 *                               it is a begin or an update (an end, or none, means no session). Twitch lists every channel, the
 *                               streamer's own too. Events stored before 2026-12-28 have no logins: a name that is a login stands in.
 *   titleMentions(title)        the @names in the stream title, in order ("REPO w/ @Hazelwren and @pine_quill")
 *   collabPartners({ shared, mentioned, own })   both lists as { name, login }, without the streamer's own channels, each once (any case)
 *   collabValues(partners, { streamer })   { 'collab.names', 'collab.links', 'collab.channels', 'collab.count', 'collab.text' }
 *
 * 2026-12-28 (owner: "show the name of the streamer plus the link to their channel"): each name now carries its own link in
 * {collab.text} and {collab.channels} ("Otterglen: https://twitch.tv/otterglen and DJ_Bramble: https://twitch.tv/dj_bramble"), where the links used
 * to trail all together after the names. "Name: link" (owner, same day), not brackets, so Twitch never takes a ")" into the address.
 * Full https:// addresses (owner, same day: "an actual hyperlink"), so every chat, overlay and app makes them clickable.
 */
const LOGIN = /^[A-Za-z0-9_]{3,25}$/;

/** A name or { name, login } as { name, login }; login is '' when there is no valid one (a display name in another script). */
function asPartner(x) {
    const name = String((x && typeof x === 'object' ? x.name || x.login : x) || '').trim();
    const raw = String((x && typeof x === 'object' ? x.login : '') || '').trim();
    const login = LOGIN.test(raw) ? raw : LOGIN.test(name) ? name : '';
    return { name, login };
}

export function sharedPartners(lastEvent) {
    if (!lastEvent || !['shared_chat.begin', 'shared_chat.update'].includes(lastEvent.type)) return [];
    const md = typeof lastEvent.metadata === 'string' ? safeJson(lastEvent.metadata) : lastEvent.metadata || {};
    const logins = Array.isArray(md.logins) ? md.logins : [];
    return (Array.isArray(md.channels) ? md.channels : []).slice(0, 20)
        .map((name, i) => asPartner({ name, login: logins[i] }))
        .filter((p) => p.name);
}

export function titleMentions(title) {
    const out = [];
    const re = /(^|[^A-Za-z0-9_@/])@([A-Za-z0-9_]{3,25})(?![A-Za-z0-9_])/g;
    let m;
    while ((m = re.exec(String(title || ''))) && out.length < 10) out.push(m[2]);
    return out;
}

export function collabPartners({ shared = [], mentioned = [], own = [] } = {}) {
    const mine = new Set(own.map((x) => String(x || '').toLowerCase()).filter(Boolean));
    const seen = new Set();
    const out = [];
    for (const p of [...shared, ...mentioned].map(asPartner)) {
        const keys = [p.name, p.login].map((k) => k.toLowerCase()).filter(Boolean);
        if (!keys.length || keys.some((k) => mine.has(k) || seen.has(k))) continue;
        keys.forEach((k) => seen.add(k));
        out.push(p);
    }
    return out;
}

const andList = (a) => (a.length <= 1 ? a.join('') : a.length === 2 ? `${a[0]} and ${a[1]}` : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
const linkOf = (p) => (p.login ? `https://twitch.tv/${p.login.toLowerCase()}` : '');

export function collabValues(partners, { streamer = 'The streamer' } = {}) {
    const list = (partners || []).map(asPartner).filter((p) => p.name);
    const channels = andList(list.map((p) => (p.login ? `${p.name}: ${linkOf(p)}` : p.name)));
    return {
        'collab.names': andList(list.map((p) => p.name)),
        'collab.links': list.map(linkOf).filter(Boolean).join(' '),
        'collab.channels': channels,
        'collab.count': String(list.length),
        'collab.text': list.length ? `${streamer} is playing with ${channels}` : `${streamer} isn't in a collab right now.`,
    };
}

function safeJson(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }
