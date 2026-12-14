/*
 * Who the streamer is playing with (2026-12-14, Crispy: "let chat know who I'm collabing with", detected by itself). Pure.
 *
 *   sharedPartners(lastEvent)   the channels in the current Twitch Shared Chat: the newest shared_chat.* event when it is a begin or
 *                               an update (an end, or none, means no session). Twitch lists every channel, the streamer's own too.
 *   titleMentions(title)        the @names in the stream title, in order ("REPO w/ @Wolfzgangz and @ace_squall")
 *   collabPartners({ shared, mentioned, own })   both lists, without the streamer's own channels, each name once (any case)
 *   collabValues(partners, { streamer })   { 'collab.names', 'collab.links', 'collab.count', 'collab.text' } for templates
 */
const LOGIN = /^[A-Za-z0-9_]{3,25}$/;

export function sharedPartners(lastEvent) {
    if (!lastEvent || !['shared_chat.begin', 'shared_chat.update'].includes(lastEvent.type)) return [];
    const md = typeof lastEvent.metadata === 'string' ? safeJson(lastEvent.metadata) : lastEvent.metadata || {};
    return (Array.isArray(md.channels) ? md.channels : []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 20);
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
    for (const name of [...shared, ...mentioned]) {
        const k = String(name).toLowerCase();
        if (!k || mine.has(k) || seen.has(k)) continue;
        seen.add(k);
        out.push(String(name));
    }
    return out;
}

const andList = (a) => (a.length <= 1 ? a.join('') : a.length === 2 ? `${a[0]} and ${a[1]}` : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);

export function collabValues(partners, { streamer = 'The streamer' } = {}) {
    const names = andList(partners);
    // A link only for a name that is also a Twitch login (display names in other scripts have none we can build).
    const links = partners.filter((p) => LOGIN.test(p)).map((p) => `twitch.tv/${p.toLowerCase()}`).join(' ');
    return {
        'collab.names': names,
        'collab.links': links,
        'collab.count': String(partners.length),
        'collab.text': partners.length
            ? `${streamer} is playing with ${names}${links ? ` · ${links}` : ''}`
            : `${streamer} isn't in a collab right now.`,
    };
}

function safeJson(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }
