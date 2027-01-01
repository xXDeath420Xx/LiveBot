/*
 * Stream bot import: Firebot and Streamer.bot variables → CertiFried template syntax.
 *
 * Two CertiFried syntaxes are targets:
 *   - stream bot templates (core/custom-command-vars.js through core/stream-bot/render.js): {user.name}, {args},
 *     {arg1}..{arg9}, {random:1-6}, {sdb:get:deaths}, {api:https://…}, {amount}, {reward} …
 *   - Twitch/Kick channel commands and timers (services/certifried-bot/template-processor.js): {{username}},
 *     {{args}}, {{channel_name}}, {{random_number}} … — toChannelCommand() converts a stream bot template when
 *     every token in it has an equivalent there, else says no.
 *
 *   translateFirebot(text, ctx)    → { text, unsupported: [name], changes: [note] }
 *   translateStreamerbot(text, ctx)→ same
 *   translateNightbot, translateStreamElements, translateMoobot(text, ctx) → same
 *   translateMixItUp(text, ctx)    → same (ctx: counters, args; Mix It Up special identifiers, $name)
 *   mixItUpNames(ctx)              → the names of one ctx as a tree of letters, made once for that ctx object
 *   translateAny(text, ctx)        → same, for a text whose bot is not known (typed-list.js)
 *   toChannelCommand(template)     → { ok, text } | { ok: false, missing: [token] }
 * ctx: { counterKey(name) → key | null }   (Firebot $counter[Name] → {sdb:get:key})
 *
 * Unsupported variables stay in the text as written, so the streamer sees them, and are listed in the report.
 * Tested in tests/stream-bot-import.test.js.
 */

import { bracketPairs } from '../../custom-command-vars.js';

/** Firebot variable → CertiFried token (no arguments). */
const FB_SIMPLE = Object.freeze({
    user: '{user.name}', username: '{user.name}', userDisplayName: '{user.name}', displayName: '{user.name}',
    allArgs: '{args}', cheerBitsAmount: '{amount}', bitsCheered: '{amount}', cheerMessage: '{message}', chatMessage: '{message}',
    messageText: '{message}', raidViewerCount: '{viewers}', subMonths: '{months}', totalMonths: '{months}', subType: '{tier}',
    giftCount: '{count}', giftSubCount: '{count}', rewardName: '{reward}', rewardMessage: '{message}', streamer: '{channel.name}',
    target: '{arg1}', bitsAmount: '{amount}',
    // stream info (core/stream-bot/stream-info.js, design §7.4)
    streamTitle: '{stream.title}', category: '{stream.category}', game: '{stream.category}', uptime: '{stream.uptime}', viewerCount: '{stream.viewers}',
});
/** What changes in meaning when one of these is translated. */
const FB_NOTES = Object.freeze({ target: '$target became {arg1}, which keeps a leading @ when the viewer types one' });

/** Streamer.bot argument → CertiFried token. */
const SB_SIMPLE = Object.freeze({
    user: '{user.name}', username: '{user.name}', userName: '{user.name}', displayName: '{user.name}', rawInput: '{args}',
    rawInputEscaped: '{query}', rawInputUrlEncoded: '{query}', targetUser: '{arg1}', targetUserName: '{arg1}', bits: '{amount}',
    message: '{message}', viewers: '{viewers}', viewerCount: '{viewers}', tier: '{tier}', monthsSubscribed: '{months}',
    cumulative: '{months}', cumulativeMonths: '{months}', gifts: '{count}', rewardName: '{reward}', rewardPrompt: '{reward}',
    broadcastUser: '{channel.name}', broadcastUserName: '{channel.name}', broadcaster: '{channel.name}',
    game: '{stream.category}', gameName: '{stream.category}', streamTitle: '{stream.title}', uptime: '{stream.uptime}',
});

const FB_NAME = /^\$([A-Za-z][A-Za-z0-9_]*)/;

/** Split `a, b, c` at top-level commas (brackets nest). */
function splitArgs(s) {
    const out = [];
    let depth = 0, cur = '';
    for (const ch of s) {
        if (ch === '[') depth++;
        if (ch === ']') depth--;
        if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
        cur += ch;
    }
    if (cur.trim() || out.length) out.push(cur.trim());
    return out;
}

/** Firebot variables: $name or $name[args] (args may nest brackets). */
export function translateFirebot(text, ctx = {}) {
    const src = String(text ?? '');
    const unsupported = new Set();
    const changes = new Set();
    const closes = bracketPairs(src, '[', ']');
    let out = '';
    let i = 0;
    while (i < src.length) {
        const m = src[i] === '$' ? src.slice(i).match(FB_NAME) : null;
        if (!m) { out += src[i++]; continue; }
        const name = m[1];
        let j = i + m[0].length;
        let args = null;
        if (src[j] === '[') {
            const k = closes[j];
            if (k > 0) { args = src.slice(j + 1, k); j = k + 1; }
        }
        const whole = src.slice(i, j);
        const rep = firebotToken(name, args, ctx, changes);
        if (rep == null) { unsupported.add(`$${name}`); out += whole; } else out += rep;
        i = j;
    }
    return { text: out, unsupported: [...unsupported], changes: [...changes] };
}

function firebotToken(name, args, ctx, changes) {
    if (args == null && Object.hasOwn(FB_SIMPLE, name)) {
        if (FB_NOTES[name]) changes.add(FB_NOTES[name]);
        return FB_SIMPLE[name];
    }
    const a = args == null ? [] : splitArgs(args);
    switch (name) {
        case 'arg': {
            if (a.length === 1 && /^[1-9]$/.test(a[0])) return `{arg${a[0]}}`;
            if (a.length === 2 && a[0] === '1' && (a[1] === '-1' || a[1] === 'last')) return '{args}';
            if (a.length === 1 && a[0] === 'all') return '{args}';
            return null;
        }
        case 'randomNumber': {
            if (a.length === 2 && /^-?\d{1,9}$/.test(a[0]) && /^-?\d{1,9}$/.test(a[1])) return `{random:${a[0]}-${a[1]}}`;
            return null;
        }
        case 'counter': {
            if (a.length !== 1) return null;
            const key = ctx.counterKey ? ctx.counterKey(a[0]) : null;
            return key ? `{sdb:get:${key}}` : null;
        }
        case 'customVariable': {
            if (a.length < 1) return null;
            const key = slugKey(a[0]);
            if (!key) return null;
            changes.add('$customVariable became a channel value ({sdb:get:…}); Firebot custom variables can expire, these do not');
            return `{sdb:get:${key}}`;
        }
        case 'readApi': {
            if (!a.length || !/^https:\/\//i.test(a[0]) || /[{}$]/.test(a[0])) return null;
            if (a.length === 1) return `{api:${a[0]}}`;
            if (a.length === 2 && /^[A-Za-z0-9_.[\]]{1,100}$/.test(a[1])) return `{api.json:${a[0]}|${a[1]}}`;
            return null;
        }
        default: return null;
    }
}

/**
 * Streamer.bot arguments: %name%, and ~name~ for a saved global variable. ctx: args (Map: lower-case argument name → the token that shows
 * it, for arguments set earlier in the same action), globals (Set of the storage keys of the globals the file uses: ~name~ is only
 * read as one of those, so a decorative ~word~ stays as written).
 */
export function translateStreamerbot(text, ctx = {}) {
    const src = String(text ?? '');
    const unsupported = new Set();
    const changes = new Set();
    const out = src.replace(/~([A-Za-z][A-Za-z0-9_. -]{0,60})~/g, (whole, name) => {
        const key = slugKey(name);
        if (!key || !ctx.globals?.has(key)) return whole;
        changes.add('a Streamer.bot global became a channel value ({sdb:get:…})');
        return `{sdb:get:${key}}`;
    }).replace(/%([A-Za-z][A-Za-z0-9_.]{0,60})%/g, (whole, name) => {
        const own = ctx.args?.get(name.toLowerCase());
        if (own) return own;
        if (Object.hasOwn(SB_SIMPLE, name)) return SB_SIMPLE[name];
        const input = name.match(/^input([0-8])$/);
        if (input) return `{arg${Number(input[1]) + 1}}`;
        if (ctx.globalKey) {
            const k = ctx.globalKey(name);
            if (k) { changes.add('a Streamer.bot global became a channel value ({sdb:get:…})'); return `{sdb:get:${k}}`; }
        }
        unsupported.add(`%${name}%`);
        return whole;
    });
    return { text: out, unsupported: [...unsupported], changes: [...changes] };
}

/*
 * Nightbot $(name args) and StreamElements ${name args} (Wave H, gap #24). The stream bot template engine already reads
 * $(user), $(urlfetch …), ${customapi.…} and similar spellings as aliases (core/custom-command-vars.js), but an import writes
 * CertiFried's own tokens so the text reads the same as everything else on the page and can become a channel command.
 * ctx: { countKey: 'count_<command>' } turns $(count) / ${count} into {sdb:incr:<key>} (the use count, kept as a channel value),
 * and a count of the person named, ${count ${touser}} / $(count $(touser)), into {tdb:incr:<key>} (one counter per person named,
 * core/stream-bot/render.js).
 */
const touserCountNote = (key) => `a count of \${touser} became a counter for the person named ({tdb:incr:${key}}): it goes up by one for whoever is named after the command, or whoever used it`;
const NB_SIMPLE = Object.freeze({
    user: '{user.name}', touser: '{touser}', query: '{args}', querystring: '{query}', channel: '{channel.name}',
    uptime: '{stream.uptime}', game: '{stream.category}', title: '{stream.title}', viewers: '{stream.viewers}',
});
const SE_SIMPLE = Object.freeze({
    user: '{user.name}', 'user.name': '{user.name}', sender: '{user.name}', 'sender.name': '{user.name}', touser: '{touser}', channel: '{channel.name}',
    'channel.name': '{channel.name}', uptime: '{stream.uptime}', game: '{stream.category}', title: '{stream.title}', 'channel.viewers': '{stream.viewers}',
    '1:': '{args}', queryescape: '{query}', pathescape: '{query}',
});

/** Find `open … )` (Nightbot) or `open … }` (StreamElements) with nesting; returns [inner, endIndex] or null. */
function readBalanced(src, start, closes) {
    return closes[start] > 0 ? [src.slice(start + 1, closes[start]), closes[start] + 1] : null;
}

function nightbotToken(body, ctx, changes) {
    const m = body.trim().match(/^([A-Za-z0-9_.]+)(?:\s+([\s\S]*))?$/);
    if (!m) return null;
    const name = m[1].toLowerCase();
    const arg = (m[2] || '').trim();
    if (!arg && Object.hasOwn(NB_SIMPLE, name)) {
        if (name === 'touser') changes.add('$(touser) became {touser}: the first name typed after the command, or whoever used it');
        return NB_SIMPLE[name];
    }
    if (/^[1-9]$/.test(name) && !arg) return `{arg${name}}`;
    if (name === 'count' && /^\$\(\s*touser\s*\)$/i.test(arg) && ctx.countKey) {
        changes.add(touserCountNote(ctx.countKey));
        return `{tdb:incr:${ctx.countKey}}`;
    }
    if (name === 'count' && !arg && ctx.countKey) {
        changes.add(`$(count) became a channel counter ({sdb:incr:${ctx.countKey}}) that goes up by one each time the command runs`);
        return `{sdb:incr:${ctx.countKey}}`;
    }
    if ((name === 'urlfetch' || name === 'customapi') && /^https:\/\/\S+$/i.test(arg) && !/[{}$]/.test(arg)) return `{api:${arg}}`;
    return null;
}

function seToken(body, ctx, changes) {
    const b = body.trim();
    if (Object.hasOwn(SE_SIMPLE, b)) {
        if (b === 'touser') changes.add('${touser} became {touser}: the first name typed after the command, or whoever used it');
        return SE_SIMPLE[b];
    }
    const lower = b.toLowerCase();
    if (/^[1-9]$/.test(b)) return `{arg${b}}`;
    if (/^count\s+\$\{\s*touser\s*\}$/.test(lower) && ctx.countKey) {
        changes.add(touserCountNote(ctx.countKey));
        return `{tdb:incr:${ctx.countKey}}`;
    }
    if (lower === 'count' && ctx.countKey) {
        changes.add(`\${count} became a channel counter ({sdb:incr:${ctx.countKey}}) that goes up by one each time the command runs`);
        return `{sdb:incr:${ctx.countKey}}`;
    }
    let m = b.match(/^random\.(\d{1,9})-(\d{1,9})$/);
    if (m) return `{random:${m[1]}-${m[2]}}`;
    m = b.match(/^random\.pick\s+([\s\S]+)$/);
    if (m) {
        const opts = [...m[1].matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map((x) => (x[1] ?? x[2] ?? x[3] ?? '').trim()).filter((o) => o && !/[|{}]/.test(o));
        if (opts.length) return `{choice:${opts.join('|')}}`;
        return null;
    }
    m = b.match(/^customapi\.(https:\/\/\S+)$/i);
    if (m && !/[{}$]/.test(m[1])) return `{api:${m[1]}}`;
    return null;
}

function translateWith(text, opener, openCh, closeCh, tokenFn, prefix, ctx) {
    const src = String(text ?? '');
    const unsupported = new Set();
    const changes = new Set();
    const closes = bracketPairs(src, openCh, closeCh);
    let out = '';
    let i = 0;
    while (i < src.length) {
        if (src[i] === opener && src[i + 1] === openCh) {
            const hit = readBalanced(src, i + 1, closes);
            if (hit) {
                const [inner, end] = hit;
                const rep = tokenFn(inner, ctx, changes);
                const whole = src.slice(i, end);
                if (rep == null) { unsupported.add(`${prefix}${openCh}${inner.trim().split(/\s+/)[0]}${closeCh}`); out += whole; } else out += rep;
                i = end;
                continue;
            }
        }
        out += src[i++];
    }
    return { text: out, unsupported: [...unsupported], changes: [...changes] };
}

/** Nightbot $(…) variables → CertiFried tokens. */
export function translateNightbot(text, ctx = {}) { return translateWith(text, '$', '(', ')', nightbotToken, '$', ctx); }
/** StreamElements ${…} variables → CertiFried tokens. */
export function translateStreamElements(text, ctx = {}) { return translateWith(text, '$', '{', '}', seToken, '$', ctx); }

/** Moobot <tag> variables → CertiFried tokens (same targets as StreamElements). Any other <word> is kept as written and reported. */
const MOOBOT_TAGS = Object.freeze({
    uptime: '{stream.uptime}', user: '{user.name}', sender: '{user.name}', channel: '{channel.name}', game: '{stream.category}', title: '{stream.title}',
});
export function translateMoobot(text) {
    const unsupported = new Set();
    const out = String(text ?? '').replace(/<([A-Za-z][A-Za-z0-9_.:-]*)>/g, (whole, tag) => {
        const key = tag.toLowerCase();
        if (Object.hasOwn(MOOBOT_TAGS, key)) return MOOBOT_TAGS[key];
        unsupported.add(whole);
        return whole;
    });
    return { text: out, unsupported: [...unsupported], changes: [] };
}

/**
 * Mix It Up special identifiers ($name). Mix It Up swaps them as plain text without regard to case, so "$usernames" is the name and
 * an s (Util/SpecialIdentifierStringBuilder.cs in its public source); the same is done here, the longest name first.
 * ctx: counters (Map: lower-case counter name → storage key, for the counters the command's own steps use), args (Map: lower-case
 * argument name → its place, from an Arguments requirement that names its arguments).
 * A $word that starts like one of Mix It Up's identifiers and has no equal here stays as written and is reported. Any other $word
 * stays too, with a line saying it may be a counter or identifier that is not in the file. "$5" is a price and is left alone.
 */
const MIU_SIMPLE = Object.freeze({
    username: '{user.name}', userdisplayname: '{user.name}', targetusername: '{touser}', targetuserdisplayname: '{touser}',
    streamerusername: '{channel.name}', streameruserdisplayname: '{channel.name}', allargs: '{args}', message: '{message}',
    streamtitle: '{stream.title}', streamgamename: '{stream.category}', streamgame: '{stream.category}', streamviewercount: '{stream.viewers}',
    streamuptimetotal: '{stream.uptime}',
});
const MIU_TARGET_NOTE = 'Mix It Up\'s target became {touser}: the first person mentioned or the first word typed after the command, or whoever used it. Mix It Up only took that word when it was the name of a viewer it could find';
const MIU_NOTES = Object.freeze({
    targetusername: MIU_TARGET_NOTE, targetuserdisplayname: MIU_TARGET_NOTE,
    streamuptimetotal: '$streamuptimetotal became {stream.uptime}, which is not written the way Mix It Up wrote it (hours:minutes)',
});
/** How Mix It Up's other identifiers start: user details, arguments, top lists, quotes, donations, dates and so on. */
const MIU_HEADS = Object.freeze(['user', 'arg', 'streamer', 'bot', 'target', 'random', 'stream', 'top', 'quote', 'gamequeue', 'donation', 'patreon', 'twitch', 'youtube',
    'latest', 'musicplayer', 'datetime', 'date', 'time', 'dayoftheweek', 'linebreak', 'commandname', 'commandid', 'unicode', 'donordrive', 'tiltify', 'pulsoid']);
const MIU_RANGE = /\$randomnumber(\d{1,9}):(\d{1,9})/iy;
const MIU_RANDOM = /\$randomnumber(\d{1,9})/iy;
const MIU_ARG_RANGE = /\$arg\d{1,3}:\d{1,3}text/iy;
const MIU_ARG = /\$arg(\d{1,3})(text|username|userdisplayname)/iy;
const MIU_WORD = /\$([A-Za-z][A-Za-z0-9]*)/y;

/** A tree of letters: every name ends at a node that holds [token, note, length]. The first one to claim a name keeps it. */
function miuTree(entries) {
    const root = new Map();
    for (const [name, token, note] of entries) {
        if (!name) continue;
        let node = root;
        for (const ch of name) {
            let next = node.get(ch);
            if (!next) { next = new Map(); node.set(ch, next); }
            node = next;
        }
        if (!node.hit) node.hit = [token, note, name.length];
    }
    return root;
}
const miuSimple = () => Object.entries(MIU_SIMPLE).map(([name, token]) => [name, token, MIU_NOTES[name] || null]);
const MIU_PLAIN = miuTree(miuSimple());
const MIU_TREES = new WeakMap();

/**
 * The names a text may hold for one command (its counters, its named arguments, then the fixed identifiers), as one tree. It is
 * made once for a ctx object and kept with it, so a command with thousands of steps does not make it thousands of times; a text
 * is then read in one pass, and each "$" costs no more than the longest name.
 */
export function mixItUpNames(ctx) {
    if (!ctx || typeof ctx !== 'object' || (!ctx.counters?.size && !ctx.args?.size)) return MIU_PLAIN;
    const kept = MIU_TREES.get(ctx);
    if (kept) return kept;
    const entries = [];
    for (const [name, key] of ctx.counters || []) {
        entries.push([`${name}display`, `{sdb:get:${key}}`, `$${name}display became {sdb:get:${key}}: the number without Mix It Up's separators between the thousands`], [name, `{sdb:get:${key}}`, null]);
    }
    for (const [name, place] of ctx.args || []) entries.push([name, `{arg${place}}`, `$${name} became {arg${place}}: the word in that place after the command`]);
    const tree = miuTree([...entries, ...miuSimple()]);
    MIU_TREES.set(ctx, tree);
    return tree;
}

export function translateMixItUp(text, ctx = {}) {
    const src = String(text ?? '');
    const unsupported = new Set();
    const changes = new Set();
    const tree = mixItUpNames(ctx);
    /** The longest name that starts right after the "$" at i, without regard to case. */
    const longest = (i) => {
        let node = tree;
        let hit = null;
        for (let j = i + 1; j < src.length; j++) {
            node = node.get(src[j].toLowerCase());
            if (!node) break;
            if (node.hit) hit = node.hit;
        }
        return hit;
    };
    const at = (re, i) => { re.lastIndex = i; return re.exec(src); };
    const keep = (m) => { unsupported.add(m[0]); return m[0]; };
    let out = '';
    let i = 0;
    while (i < src.length) {
        if (src[i] !== '$') { out += src[i++]; continue; }
        let m = at(MIU_RANGE, i);
        if (m) {
            // $randomnumber1:6 is 1 to 6, both ends included; Mix It Up leaves it alone when the second number is the smaller one.
            out += Number(m[2]) >= Number(m[1]) ? `{random:${Number(m[1])}-${Number(m[2])}}` : keep(m);
            i += m[0].length;
            continue;
        }
        m = at(MIU_RANDOM, i);
        if (m) {
            out += Number(m[1]) >= 1 ? `{random:1-${Number(m[1])}}` : keep(m);
            i += m[0].length;
            continue;
        }
        m = at(MIU_ARG_RANGE, i);
        if (m) { out += keep(m); i += m[0].length; continue; }
        m = at(MIU_ARG, i);
        if (m) {
            const n = Number(m[1]);
            const what = m[2].toLowerCase();
            if (n >= 1 && n <= 9) {
                out += `{arg${n}}`;
                if (what !== 'text') changes.add(`$arg${n}${what} became {arg${n}}: the word as it was typed, with the @ when the viewer types one`);
            } else out += keep(m);
            i += m[0].length;
            continue;
        }
        const hit = longest(i);
        if (hit) {
            out += hit[0];
            if (hit[1]) changes.add(hit[1]);
            i += 1 + hit[2];
            continue;
        }
        m = at(MIU_WORD, i);
        if (m) {
            const low = m[1].toLowerCase();
            if (MIU_HEADS.some((h) => low.startsWith(h))) unsupported.add(m[0]);
            else if (m[1].length > 1) changes.add(`"${m[0]}" was kept as written. If it was a counter, a currency or an identifier of your own in Mix It Up, it is not in the file`);
            out += m[0];
            i += m[0].length;
            continue;
        }
        out += src[i++];
    }
    return { text: out, unsupported: [...unsupported], changes: [...changes] };
}

/**
 * A text whose bot nobody told us: Nightbot's $(…), StreamElements' ${…}, Moobot's <user>, and the variables of Streamlabs Cloudbot that
 * are not the same here ({user.name} and {channel.name} are). A <word> that is none of Moobot's is just text, so nothing is said about it.
 */
export function translateAny(text, ctx = {}) {
    const nb = translateNightbot(text, ctx);
    const se = translateStreamElements(nb.text, ctx);
    const changes = new Set([...nb.changes, ...se.changes]);
    const out = translateMoobot(se.text).text.replace(/\{\s{0,9}(touser\.name|uptime|getcount\s{1,9}[^{}]{1,60}?)\s{0,9}\}/gi, (whole, body) => {
        const b = body.toLowerCase();
        if (b === 'uptime') return '{stream.uptime}';
        if (b === 'touser.name') { changes.add('{touser.name} became {touser}: the first name typed after the command, or whoever used it'); return '{touser}'; }
        const key = slugKey(body.replace(/^getcount\s+/i, ''));
        if (!key) return whole;
        changes.add(`${whole} became the channel value "${key}" ({sdb:get:${key}}), which starts empty`);
        return `{sdb:get:${key}}`;
    });
    return { text: out, unsupported: [...nb.unsupported, ...se.unsupported], changes: [...changes] };
}

/** A storage key for a name: lower case, [a-z0-9_.-], at most 64 characters. */
export function slugKey(name) {
    const k = String(name ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
        .replace(/[^a-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
    return k || null;
}

/** Stream bot template → the channel-command syntax ({{username}} …), when every token has an equivalent. */
const TO_CHANNEL = Object.freeze({
    '{user.name}': '{{username}}', '{sender}': '{{username}}', '{args}': '{{args}}', '{channel.name}': '{{channel_name}}',
    '{random:1-100}': '{{random_number}}',
});
export function toChannelCommand(template) {
    const src = String(template ?? '');
    const missing = [];
    if (/\{\{|\}\}/.test(src)) missing.push('{{…}}');
    const text = src.replace(/\{[^{}]*\}/g, (tok) => {
        if (Object.hasOwn(TO_CHANNEL, tok)) return TO_CHANNEL[tok];
        missing.push(tok);
        return tok;
    });
    return missing.length ? { ok: false, missing } : { ok: true, text };
}

export default { translateFirebot, translateStreamerbot, translateNightbot, translateStreamElements, translateMoobot, translateMixItUp, mixItUpNames, translateAny, toChannelCommand, slugKey };
