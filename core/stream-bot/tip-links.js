/*
 * Stream bot: "where to tip me" links (Studio Web, 2026-11-22; the StreamElements / Streamlabs tip page, without the payment).
 * CertiFried never takes, holds or forwards money and never charges anyone: this is a list of links to the streamer's OWN
 * pages on services they already use (Ko-fi, Throne, Streamlabs, StreamElements and the others). Tips paid there reach
 * CertiFried only as those services' own events (tip-feeds.js, the webhooks on the Connections page), which are counted.
 *
 * Kept in the profile's settings JSON under 'tipLinks' (store.setSettingsKey; no table):
 *   { links: [{ service, url, label }], note, public: bool, key }   key: the public page's address (/stream/bot/tips/<key>),
 *                                                                    made when the page is first switched on; New address
 *                                                                    replaces it.
 *   TIP_SERVICES                 the services, with the hosts a link may point at
 *   cleanTipLinks(input, prev)   → { ok, errors[], value }   a dashboard save (https only, the service's own host)
 *   publicView(settings, name)   what the public page shows
 *   chatLine(settings)           one line for a !tip command ("Ko-fi: https://… · Throne: https://…")
 * Tested in tests/studio-web-gaps.test.js.
 */
import crypto from 'node:crypto';

export const TIP_SERVICES = Object.freeze({
    kofi: { label: 'Ko-fi', hosts: ['ko-fi.com'], example: 'https://ko-fi.com/yourname' },
    throne: { label: 'Throne', hosts: ['throne.com', 'throne.me'], example: 'https://throne.com/yourname' },
    streamlabs: { label: 'Streamlabs tip page', hosts: ['streamlabs.com'], example: 'https://streamlabs.com/yourname/tip' },
    streamelements: { label: 'StreamElements tip page', hosts: ['streamelements.com'], example: 'https://streamelements.com/yourname/tip' },
    bmc: { label: 'Buy Me a Coffee', hosts: ['buymeacoffee.com'], example: 'https://buymeacoffee.com/yourname' },
    fourthwall: { label: 'Fourthwall', hosts: ['fourthwall.com'], subdomains: true, example: 'https://yourname.fourthwall.com' },
    tipeee: { label: 'Tipeee', hosts: ['tipeeestream.com', 'tipeee.com'], example: 'https://www.tipeeestream.com/yourname/donation' },
    patreon: { label: 'Patreon', hosts: ['patreon.com'], example: 'https://www.patreon.com/yourname' },
    paypal: { label: 'PayPal.Me', hosts: ['paypal.me', 'paypal.com'], example: 'https://paypal.me/yourname' },
    other: { label: 'Another page', hosts: null, example: 'https://example.com/support' },
});
export const TIP_LINK_LIMITS = Object.freeze({ links: 10, url: 300, label: 60, note: 300 });

const JUNK = /[\u0000-\u001f\u007f]/g;
const str = (v, max) => String(v ?? '').replace(JUNK, ' ').trim().slice(0, max);

/** The link as a clean https URL, or null when it is not one this service may use. */
export function tipUrl(service, raw) {
    const svc = TIP_SERVICES[service];
    if (!svc) return null;
    let s = str(raw, TIP_LINK_LIMITS.url);
    if (!s) return null;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s.replace(/^\/+/, '')}`;
    let u;
    try { u = new URL(s); } catch { return null; }
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (!host.includes('.') || /^[\d.]+$/.test(host) || host.endsWith('.local') || host === 'localhost') return null;
    if (svc.hosts && !svc.hosts.some((h) => host === h || (svc.subdomains && host.endsWith(`.${h}`)))) return null;
    if (/(^|\.)certifriedmultitool\.com$/.test(host)) return null;   // a link out, never back to us
    u.hash = '';
    return u.toString();
}

export function cleanTipLinks(input = {}, previous = {}) {
    const r = input && typeof input === 'object' ? input : {};
    const prev = previous && typeof previous === 'object' ? previous : {};
    const errors = [];
    const list = Array.isArray(r.links) ? r.links : [];
    if (list.length > TIP_LINK_LIMITS.links) errors.push(`At most ${TIP_LINK_LIMITS.links} links.`);
    const links = [];
    for (const [i, raw] of list.slice(0, TIP_LINK_LIMITS.links).entries()) {
        if (!raw || typeof raw !== 'object') continue;
        const service = TIP_SERVICES[raw.service] ? raw.service : null;
        if (!service) { errors.push(`Link ${i + 1}: choose where it goes.`); continue; }
        if (!str(raw.url, TIP_LINK_LIMITS.url)) continue;   // an empty row is dropped
        const url = tipUrl(service, raw.url);
        if (!url) { errors.push(`Link ${i + 1}: that is not a ${TIP_SERVICES[service].label} address (for example ${TIP_SERVICES[service].example}).`); continue; }
        if (links.some((l) => l.url === url)) continue;
        links.push({ service, url, label: str(raw.label, TIP_LINK_LIMITS.label) });
    }
    const pub = r.public === true || r.public === 'true' || r.public === 'on';
    const key = pub ? (/^[A-Za-z0-9_-]{16}$/.test(String(prev.key || '')) && !r.newKey ? prev.key : newTipKey()) : (/^[A-Za-z0-9_-]{16}$/.test(String(prev.key || '')) ? prev.key : null);
    return { ok: !errors.length, errors, value: { links, note: str(r.note, TIP_LINK_LIMITS.note), public: pub, key } };
}

export const newTipKey = () => crypto.randomBytes(12).toString('base64url');

/** What the public page shows: the streamer's name, their note and the links (never the key). */
export function publicView(settings, name) {
    const s = settings && typeof settings === 'object' ? settings : {};
    return {
        name: str(name, 60) || 'This streamer',
        note: str(s.note, TIP_LINK_LIMITS.note),
        links: (Array.isArray(s.links) ? s.links : []).filter((l) => l && TIP_SERVICES[l.service] && tipUrl(l.service, l.url))
            .map((l) => ({ url: tipUrl(l.service, l.url), label: str(l.label, TIP_LINK_LIMITS.label) || TIP_SERVICES[l.service].label, service: TIP_SERVICES[l.service].label })),
    };
}

/** One chat line listing the links, for a !tip command (at most 450 characters). */
export function chatLine(settings) {
    const v = publicView(settings, '');
    const line = v.links.map((l) => `${l.label}: ${l.url}`).join(' · ');
    return line.length > 450 ? `${line.slice(0, 449)}…` : line;
}

export default { TIP_SERVICES, TIP_LINK_LIMITS, tipUrl, cleanTipLinks, newTipKey, publicView, chatLine };
