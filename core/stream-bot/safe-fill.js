/*
 * Stream bot: filling variables into text that a program reads (JSON, a web address, a console), so that what a viewer types can never
 * change what a step does. A step's field asks for it with `fill` ('json', 'url', 'console' or 'line') next to its kind; actions.js
 * clientParams() does the rest.
 *
 *   fillJson(text, render)   the text is read as JSON first; variables are filled in inside its string values only, never in a field
 *                            name and never outside quotes → JSON text. No value can close a string or add a field.
 *   fillUrl(text, render)    the site (https://name) is used as written; every value after it is URL-encoded → the address. No value
 *                            can pick another site, scheme or folder.
 *   fillConsole(text, render)   a command for a game server: a value is plain text in its place. No value can end a text in quotes, start
 *                            a second command, or name everybody (Minecraft's @a, @e). A command that begins with a variable is the
 *                            viewer's own command, because the streamer asked for that: it goes as typed, on one line.
 *   fillLine(text, render)   text for a device that reads line by line: no value brings a line of its own.
 *   jsonProblem(text), urlProblem(text)   why it would not work, in plain words, or null: asked when a step is saved, imported or added
 *                            from a pack, and again before it is filled in (a step may be older than the rule).
 *
 * render(text, { encodeUrl, clean }) is the engine's renderer for the run (render.js). Both throw an Error with a plain sentence, which becomes
 * the step's line in the run log. Tested in tests/stream-bot-safe-fill.test.js.
 */
import net from 'node:net';
import { isBlockedHost } from '../../utils/safe-fetch.js';

const VARIABLE = /\$[{(]|\{/;   // where a variable starts, in every spelling core/custom-command-vars.js reads
const DOTS = /(?:^|\/)(?:\.|%2e){1,2}(?=\/|\\|\?|#|$)/i;

export function jsonProblem(text) {
    const t = String(text ?? '').trim();
    if (!t) return null;
    let v;
    try { v = JSON.parse(t); } catch {
        return VARIABLE.test(t.slice(1)) ? 'the data must be JSON, with every variable inside quotes, such as {"text":"{user.name}"}.' : 'the data must be JSON, such as {"sceneName":"Live"}.';
    }
    return v && typeof v === 'object' && !Array.isArray(v) ? null : 'the data must be a JSON object, such as {"sceneName":"Live"}.';
}

export async function fillJson(text, render) {
    const t = String(text ?? '').trim();
    if (!t) return '';
    const bad = jsonProblem(t);
    if (bad) throw new Error(bad);
    const fill = async (node) => {
        for (const k of Object.keys(node)) {
            const v = node[k];
            if (typeof v === 'string') { if (VARIABLE.test(v)) node[k] = await render(v); } else if (v && typeof v === 'object') await fill(v);
        }
        return node;
    };
    return JSON.stringify(await fill(JSON.parse(t)));
}

/** Pages CertiFried Studio serves on the streamer's own PC (its captions and translated chat, desktop/studio/src/main/local-overlay.js). */
const studioPage = (u) => u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname) && ['/captions', '/chat'].includes(u.pathname);

export function urlProblem(text) {
    const t = String(text ?? '').trim();
    const at = t.search(VARIABLE);
    const fixed = at < 0 ? t : t.slice(0, at);
    if (at >= 0 && !/^https?:\/\/[^/?#\\\s]+[/?#]/i.test(fixed)) return 'write out the site: variables can only be used after it, such as https://example.com/?name={user.name}.';
    if (!/^https?:\/\/[^\s]+$/i.test(fixed)) return 'the URL must start with http:// or https://.';
    let u;
    try { u = new URL(fixed); } catch { return 'the URL is not a web address.'; }
    const name = u.hostname.replace(/^\[|\]$/g, '');
    const local = isBlockedHost(name) || (!name.includes('.') && !net.isIP(name));
    return local && !(at < 0 && studioPage(u)) ? 'an automation does not open an address on your own PC or network.' : null;
}

export async function fillUrl(text, render) {
    const t = String(text ?? '').trim();
    const bad = urlProblem(t);
    if (bad) throw new Error(bad);
    if (!VARIABLE.test(t)) return t;
    const out = (await render(t, { encodeUrl: true })).trim();
    // "." and ".." cannot be encoded away: a browser would leave the folder the streamer wrote.
    if (DOTS.test(out) && !DOTS.test(t)) throw new Error('a variable came out as dots, which would open another page, so the address was not sent.');
    const url = new URL(out);
    if (url.origin !== new URL(t.slice(0, t.search(VARIABLE))).origin) throw new Error('the address would have opened another site, so it was not sent.');
    return url.href;
}

const oneLine = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ');
export const fillLine = (text, render) => render(String(text ?? ''), { clean: oneLine });

const PLAIN = Object.freeze({ ';': ',', '|': '/', '\\': '/', '"': '\u201d', "'": '\u2019', '`': '\u2019', '@': '' });
const plainText = (v) => oneLine(v).replace(/[;|\\"'`@]/g, (c) => PLAIN[c]);
export function fillConsole(text, render) {
    const t = String(text ?? '').trim();
    return render(t, { clean: t.search(VARIABLE) === 0 ? oneLine : plainText });
}

export default { jsonProblem, fillJson, urlProblem, fillUrl, fillConsole, fillLine };
