/*
 * Domains that must never be flagged as phishing, and the host normalisation
 * both detectors share.
 *
 * The community feeds (mitchellkrogza/Phishing.Database, nikolaischunk's
 * discord-phishing-links) are bulk lists ~390k entries deep. They are good at
 * the thing they are for and bad at one specific thing: any domain that
 * deliberately *resembles* a big platform's domain looks exactly like a
 * typosquat to an automated lister. That is how `kkinstagram.com` — the embed
 * fixer people use to make an Instagram reel actually play inside Discord —
 * ended up on the list and got members' meme links deleted as phishing.
 *
 * So this list is not "domains we like", it is "domains a bulk lister will get
 * wrong". Two groups:
 *
 *   1. Platforms whose own domain is in the feeds because some subdomain or
 *      path was abused once.
 *   2. Embed fixers — third-party proxies that serve nothing but OpenGraph tags
 *      and a video file so a link unfurls properly in Discord. They never ask
 *      for credentials; resembling the platform's domain is the entire point of
 *      the product.
 *
 * Caveat worth knowing before adding to group 2: a lapsed fixer domain can be
 * re-registered by someone else, and an entry here suppresses detection for
 * every guild. Only list fixers that are actively maintained and widely used,
 * and pull one the moment it goes dark.
 *
 * Pure and DB-free so both the Discord manager and the Kick defender can share
 * one copy instead of maintaining two that drift, and so it is unit-testable.
 *
 * Disputes (core/domain-reports.js): when the bot owner approves a dispute of a
 * blocked domain, the domain goes on the global allow list (link_policy_domains
 * rows with guild_id '0', kind 'allow') and PhishingDetectionManager hands that
 * list to setOverrideSafeDomains() each time it loads the phishing list. From then
 * on it is treated exactly like an entry above, for every guild, until removed.
 *
 * Shared hosts (SHARED_HOSTS below) are a different case: page builders, paste
 * sites, link pages, shorteners and file hosts really do carry scam pages, and the
 * feeds then list the whole site. The site's name says nothing about the one page
 * somebody linked, so it is never enough to remove a message: matchListed() reports
 * it as `shared`, and the caller asks a human instead.
 */
import { SOCIAL_PLATFORMS, MEDIA_HOSTS, MONETISATION_HOSTS, BLOCKED_HOSTS } from './link-policy.js';

export const SAFE_DOMAINS = new Set([
    // Discord's own plumbing — flagging these breaks the client itself.
    'discord.com',
    'discordapp.com',
    'cdn.discordapp.com',
    'cdn.discord.com',
    'media.discordapp.net',
    'images-ext-1.discordapp.net',
    'images-ext-2.discordapp.net',
    'discord.gg',
    'discord.media',
    'discordstatus.com',

    // Platforms.
    'twitch.tv',
    'kick.com',
    'youtube.com',
    'youtu.be',
    'twitter.com',
    'x.com',
    'instagram.com',
    'tiktok.com',
    'reddit.com',
    'redd.it',
    'bsky.app',
    'steamcommunity.com',
    'store.steampowered.com',
    'github.com',
    'tenor.com',
    'giphy.com',
    'klipy.com',            // what Discord's own GIF picker sends
    'imgur.com',
    'counter-strike.net',
    'garena.com',
    'gravatar.com',
    'nflxvideo.net',
    'amazon.ie',
    'mercadolibre.com.ar',
    'mercadolibre.cl',
    'mercadolibre.com.uy',
    'mercadolibre.com.bo',

    // Embed fixers. Look-alike by design; see the note above.
    'kkinstagram.com',      // Instagram (successor to ddinstagram)
    'ddinstagram.com',      // Instagram (legacy, still linked in old messages)
    'instagramez.com',      // Instagram
    'vxtwitter.com',        // Twitter/X
    'fxtwitter.com',        // Twitter/X
    'fixupx.com',           // Twitter/X
    'fixvx.com',            // Twitter/X
    'vxtiktok.com',         // TikTok
    'tnktok.com',           // TikTok
    'tiktxk.com',           // TikTok
    'rxddit.com',           // Reddit
    'vxreddit.com',         // Reddit
    'fxbsky.app',           // Bluesky
    'bskx.app',             // Bluesky
    'phixiv.net',           // Pixiv
    'fxdeviantart.com',     // DeviantArt
]);

/**
 * Sites where anybody can put a page, a file or a redirect, beyond the platforms link-policy.js already names.
 * Exact host names: a site somebody made there (evil.weebly.com) is a host of its own and is matched as usual.
 * Not here on purpose: IP loggers (grabify.link, iplogger.org and the like), which exist to catch people.
 */
export const SHARED_HOSTS = new Set([
    // page builders, blogs and free hosting
    'sites.google.com', 'docs.google.com', 'drive.google.com', 'forms.gle', 'script.google.com', 'appengine.google.com',
    'appspot.com', 'web.app', 'firebaseapp.com', 'blogspot.com', 'blogger.com', 'github.io', 'gitlab.io', 'pages.dev',
    'workers.dev', 'r2.dev', 'vercel.app', 'netlify.app', 'herokuapp.com', 'onrender.com', 'fly.dev', 'railway.app',
    'surge.sh', 'glitch.me', 'repl.co', 'replit.app', 'replit.dev', 'lovable.app', 'azurewebsites.net',
    'azurestaticapps.net', 'cloudfront.net', 'weebly.com', 'weeblysite.com', 'wixsite.com', 'filesusr.com',
    'webflow.io', 'framer.app', 'framer.website', 'square.site', 'squarespace.com', 'godaddysites.com',
    'myshopify.com', 'jimdosite.com', 'jimdofree.com', 'strikingly.com', 'yolasite.com', 'webnode.page', 'site123.me',
    'im-creator.com', 'unbouncepages.com', '000webhostapp.com', 'altervista.org', 'swtest.ru', 'hoster-test.ru', 'ct8.pl', 'plesk.page',
    'preview-domain.com', 'hostingersite.com', 'nxcli.io', 'edgeone.app', '4everland.io', '4everland.app',
    'wordpress.com', 'medium.com', 'substack.com', 'livejournal.com', 'neocities.org', 'geocities.ws', 'angelfire.com',
    'tripod.com', 'notion.site', 'notion.so', 'gitbook.io', 'blog.naver.com', 'canva.site', 'microsoft.design',
    'miricanvas.com', 'typeform.com', 'jotform.com', '123formbuilder.com', 'opinionstage.com', 'itch.io',
    // names handed out to home connections and test tunnels
    'duckdns.org', 'ddns.net', 'hopto.org', 'serveuser.com', 'ngrok.io', 'ngrok-free.app', 'ngrok.app',
    'trycloudflare.com', 'loca.lt', 'bore.pub',
    // paste sites
    'pastebin.com', 'paste.ee', 'pastelink.net', 'pastehtml.com', 'telegra.ph', 'graph.org', 'rentry.co', 'rentry.org',
    'hastebin.com', 'justpaste.it', 'controlc.com', 'dpaste.com', 'dpaste.org', 'write.as', 'codepen.io', 'cdpn.io',
    'jsfiddle.net',
    // link pages
    'bio.link', 'lnk.bio', 'msha.ke', 'hoo.be', 'solo.to', 'campsite.bio', 'tap.bio', 'taplink.cc', 'linkr.bio',
    'linklist.bio', 'link.me', 'direct.me', 'snipfeed.co', 'stan.store', 'guns.lol', 'ffm.to', 'ffm.bio', 'lnk.to',
    'fanlink.to', 'fanlink.tv', 'hypeddit.com', 'smarturl.it', 'orcd.co', 'song.link', 'album.link', 'push.fm', 'found.ee',
    'biolink.info', 'biolink.website', 'biolinky.co', 'allbio.link', 'allmy.bio', 'zaap.bio', 'lynk.id', 'mez.ink',
    'link.space', 'mssg.me', 'mylink.la', 'blinq.me', 'saweria.co', 'rekonise.com', 'keepo.io', 'openinapp.co',
    'openinapp.link', 'appurl.io', 'planoly.store', 'kontactr.com', 'user.fm',
    // shorteners and QR links
    'bitly.com', 'bitly.net', 'bitly.ws', 'bityli.com', 'j.mp', 'bit.do', 'v.gd', 'cutt.us', 'shorturl.asia', 'surl.li',
    'surl.lu', 't.ly', 'tiny.cc', 's.id', 'clck.ru', 'vk.cc', 'gg.gg', 'wn.nr', 'bl.ink', 'short.io', 'lnkd.in', 'amzn.to',
    'a.co', 'x.co', 'ouo.io', 'sh.st', 'bc.vc', 'linkbucks.com', 'loot-link.com', '0rz.tw', 'me2.do', 'inlnk.ru', 'u.to',
    'goo.su', 'urly.it', 'ap.lc', 'bom.to', 'lnk.ua', 'did.li', 'jii.li', '2ly.link', 'zzb.bz', 'buly.kr', 'chilp.it',
    'beam.to', 'abrir.link', 'expry.it', 'pxlme.me', 'qrco.de', 'qrfy.io', 'qr1.be', 'qr.codes', 'qr.link', 'q-r.to',
    't.me', 'wa.me', 'page.link', 'app.link', 'onelink.me',
    // file and picture hosts
    'dropbox.com', 'mega.nz', 'mediafire.com', 'wetransfer.com', 'we.tl', 'transfer.sh', 'gofile.io', 'pixeldrain.com',
    'catbox.moe', 'files.catbox.moe', 'litter.catbox.moe', 'uguu.se', 'file.io', 'workupload.com', 'krakenfiles.com',
    'filedn.com', 'filedn.eu', 'rgho.st', 'alfafile.net', 'streamable.com', 'gyazo.com', 'prnt.sc', 'postimg.cc', 'ibb.co',
    'docdroid.net', 'archive.org', 'storage.googleapis.com', 'firebasestorage.googleapis.com', 'storage.yandexcloud.net',
    'blob.core.windows.net', 'digitaloceanspaces.com', 'stackpathcdn.com', 'b-cdn.net', 'cdn.ampproject.org',
    // IPFS and the like
    'ipfs.io', 'dweb.link', 'cf-ipfs.com', 'cloudflare-ipfs.com', 'infura-ipfs.io', 'nftstorage.link', 'w3s.link',
    'arweave.net', 'mypinata.cloud', 'gateway.pinata.cloud',
    // lists of Discord servers and bots
    'discordservers.com', 'discords.com', 'discord.me', 'disboard.org', 'top.gg', 'discadia.com', 'dsc.gg',
]);

const SHARED = new Set([...SHARED_HOSTS, ...SOCIAL_PLATFORMS, ...MEDIA_HOSTS, ...MONETISATION_HOSTS, ...BLOCKED_HOSTS]);

// Storage buckets: one name per region, thousands of owners behind each.
const SHARED_STORAGE = [
    /^s3(?:[.-][a-z0-9.-]*)?\.amazonaws\.com$/,
    /^[a-z]{3}\d\.digitaloceanspaces\.com$/,
    /^objectstorage\.[a-z0-9-]+\.oraclecloud\.com$/,
    /^[a-z]{2}(?:-[a-z]+)+-\d\.linodeobjects\.com$/,
    /^s3\.[a-z0-9-]+\.cloud-object-storage\.appdomain\.cloud$/,
    /^s3\.[a-z0-9-]+\.scw\.cloud$/,
];

/** Can anybody publish under this exact host name? (sites.google.com yes, one site made there no.) */
export function isSharedHost(host) {
    const h = normalizeHost(host);
    return !!h && (SHARED.has(h) || SHARED_STORAGE.some((re) => re.test(h)));
}

/** A link's page as a list entry names it: 'bit.ly/2abc', lower case, no query and no closing slash; '' for the site itself. */
function pageKey(host, url) {
    try {
        const path = new URL(url.includes('://') ? url : `http://${url}`).pathname.replace(/\/+$/, '').toLowerCase();
        return path ? `${host}${path}` : '';
    } catch { return ''; }
}

/**
 * One line of a scam list as we keep it: the bare host, or 'host/page' when the line names one page of a shared
 * host. Dropping that page turned a single bad bit.ly link into "all of bit.ly is phishing".
 */
export function listEntry(line) {
    const raw = String(line || '').toLowerCase().trim();
    const host = normalizeHost(raw);
    if (!host) return '';
    return (raw.includes('/') && isSharedHost(host) && pageKey(host, raw)) || host;
}

// "co.uk", "com.br": what a country hands out, not a site. One such line in a feed must not cover a whole country.
const COUNTRY_SUFFIX = /^(?:co|com|org|net|gov|gob|go|edu|ac|or|ne|sch|mil|info|biz)\.[a-z]{2}$/;

/** Every name a list may hold for a host: the host itself, then the sites it is part of (login.evil.example, evil.example). */
export function listNames(host, url = '') {
    const h = normalizeHost(host);
    if (!h) return [];
    const parts = h.split('.');
    const names = [h];
    for (let i = 1; i < parts.length - 1; i++) {
        const above = parts.slice(i).join('.');
        if (!COUNTRY_SUFFIX.test(above)) names.push(above);
    }
    const page = url && isSharedHost(h) ? pageKey(h, url) : '';
    return page ? [page, ...names] : names;
}

/**
 * Does a scam list cover this host? One rule for the bots, the website and the Kick defender. `has(name)` says whether
 * a name is on the list; `url` (optional) lets a listed page of a shared host be recognised.
 * @returns {{ listed:string|null, shared:string|null }} listed: the name that covers it. shared: only the shared host
 *          it is on is listed, which says nothing about this page.
 */
export function matchListed(host, has, url = '') {
    const h = normalizeHost(host);
    if (!h || isSafeDomain(h)) return { listed: null, shared: null };
    const listed = listNames(h, url).find((name) => has(name) && !overrideSafe.has(name) && (name.includes('/') || !isSharedHost(name))) ?? null;
    return { listed, shared: !listed && isSharedHost(h) && has(h) ? h : null };
}

// Global allow-list overrides from approved disputes (see the note at the top).
let overrideSafe = new Set();

/** Replace the dispute overrides (normalised hosts, or 'host/page' for one page of a shared host). */
export function setOverrideSafeDomains(list) {
    const next = new Set();
    for (const d of list || []) {
        const h = listEntry(d);
        if (h) next.add(h);
    }
    overrideSafe = next;
}

export function overrideSafeDomains() {
    return [...overrideSafe];
}

/**
 * Bare lowercase hostname from a URL, a bare domain, or a host with a port.
 * Returns '' for anything that has no host to speak of.
 */
export function normalizeHost(input) {
    let h = String(input || '').toLowerCase().trim();
    if (!h) return '';
    // Accept a pasted URL. Someone typing an allowlist entry copies the address
    // bar, so "https://www.kkinstagram.com/" has to mean the same thing as
    // "kkinstagram.com" — otherwise the entry silently never matches.
    if (h.includes('://') || h.includes('/') || h.includes('?')) {
        try {
            h = new URL(h.includes('://') ? h : `http://${h}`).hostname;
        } catch {
            h = h.replace(/^[a-z]+:\/\//, '').split(/[/?#]/)[0];
        }
    }
    h = h.split('@').pop();          // strip any userinfo
    h = h.replace(/:\d+$/, '');      // strip port
    h = h.replace(/\.+$/, '');       // strip the root-zone trailing dot
    if (h.startsWith('www.')) h = h.slice(4);
    return h;
}

/**
 * Is this host on the never-flag list, either exactly or as a subdomain of one?
 *
 * Subdomains count because the fixers use them (`d.ddinstagram.com` serves the
 * video for `ddinstagram.com`), and because a platform's CDN subdomain landing
 * in a feed should not take the platform down with it.
 */
export function isSafeDomain(host) {
    return safeSource(host) !== null;
}

/**
 * Why a host is never flagged: 'builtin' (the list above), 'override' (an approved
 * dispute), or null when it is not.
 */
export function safeSource(host) {
    const h = normalizeHost(host);
    if (!h) return null;
    if (SAFE_DOMAINS.has(h)) return 'builtin';
    if (overrideSafe.has(h)) return 'override';
    const parts = h.split('.');
    // Walk parents: a.b.example.com → b.example.com → example.com. Bounded by
    // label count, so this stays cheap enough to run per row on a 390k-row load.
    for (let i = 1; i < parts.length - 1; i++) {
        const parent = parts.slice(i).join('.');
        if (SAFE_DOMAINS.has(parent)) return 'builtin';
        if (overrideSafe.has(parent)) return 'override';
    }
    return null;
}

export default {
    SAFE_DOMAINS, SHARED_HOSTS, normalizeHost, isSafeDomain, isSharedHost, listEntry, listNames, matchListed, safeSource,
    setOverrideSafeDomains, overrideSafeDomains,
};
