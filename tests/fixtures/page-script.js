/*
 * A dashboard page with its own scripts, in a small DOM (linkedom): the view is rendered by the real view engine, the scripts run as a
 * browser would run them, and fetch is answered from a table. For tests of what a page does when somebody clicks. No database, no network.
 *
 *   openPage({ view, locals, scripts, inline, only, routes, search, theme }) → page
 *     view      path under dashboard/views, without .ejs            scripts   paths under dashboard/public/js, in order
 *     prepare   (document) => …, before any script runs (for a view that is only a part of a page)
 *     inline    true: also run the scripts written in the page itself, after those files (only: just the ones with this text in them)
 *     routes    { 'METHOD /url-prefix': answer | (url, init) => answer }; the longest matching key wins. An answer is the JSON body;
 *               a number as `status` in it is the HTTP status. A request no key matches answers 404
 *     page      { window, document, html, fetched: [{ method, url, body }], confirms (what it asked), alerts (what it said), answer(yes), $, $$, text(sel), byText(text),
 *                 click(el), submit(el), change(el, value?), type(el, value), settle() }
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../../dashboard/services/view-engine.js';
import * as demo from '../../scripts/site-shots/demo-data.mjs';
import { dialogStandIn } from './dialog.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VIEWS = path.join(ROOT, 'dashboard/views');
const engine = createViewEngine({ viewsDir: VIEWS, publicDir: path.join(ROOT, 'dashboard/public'), cache: false });

const common = (theme) => ({
    user: demo.user, uiTheme: theme, uiStyle: 'cards', uiDensity: 'comfortable', csrfToken: 't', clientId: demo.BOT_ID, settings: {}, _locals: {},
    userPrefs: { pinnedPages: [], recentPages: [], siteStyle: 'cards', theme, dashboardLayout: 'grid', density: 'comfortable' },
});
export const renderPage = (view, locals = {}, theme = 'dark') => engine.renderFile(path.join(VIEWS, `${view}.ejs`), { ...common(theme), ...locals });

/** linkedom's <select> has no default choice and its value cannot be set, and a ticked checkbox is not `checked`; browsers have all of that. */
function fixInputs(window) {
    const box = window.HTMLInputElement?.prototype;
    if (box && !Object.getOwnPropertyDescriptor(box, 'checked')) {
        Object.defineProperty(box, 'checked', { configurable: true, get() { return this.__checked ?? this.hasAttribute('checked'); }, set(v) { this.__checked = !!v; } });
    }
    const proto = window.HTMLSelectElement?.prototype;
    if (!proto || proto.__fixed) return;
    const all = (s) => [...s.querySelectorAll('option')];
    const val = (o) => o.getAttribute('value') ?? o.textContent;
    const cur = (s) => (s.__none ? null : all(s).find((o) => o.hasAttribute('selected')) || all(s)[0] || null);
    Object.defineProperties(proto, {
        __fixed: { value: true },
        value: { configurable: true, get() { const o = cur(this); return o ? val(o) : ''; }, set(v) { const hit = all(this).find((o) => val(o) === String(v)); this.__none = !hit; for (const o of all(this)) { if (o === hit) o.setAttribute('selected', ''); else o.removeAttribute('selected'); } } },
        selectedIndex: { configurable: true, get() { const o = cur(this); return o ? all(this).indexOf(o) : -1; } },
        selectedOptions: { configurable: true, get() { const o = cur(this); return o ? [o] : []; } },
    });
}

export async function openPage({ view, locals = {}, prepare = null, scripts = [], inline = false, only = '', routes = {}, search = '', theme = 'dark' }) {
    const { parseHTML } = await import('linkedom');
    const html = await renderPage(view, locals, theme);
    const { window, document } = parseHTML(html.replace(/<script\b[^>]*\bsrc=[^>]*><\/script>/g, ''));
    fixInputs(window);
    prepare?.(document);
    const fetched = [];
    const dialog = dialogStandIn();
    const confirms = dialog.asked;
    const alerts = dialog.said;
    const fetchStub = async (url, init = {}) => {
        const method = init.method || 'GET';
        let body = null;
        try { body = init.body ? JSON.parse(init.body) : null; } catch { body = init.body; }
        fetched.push({ method, url, body });
        const key = Object.keys(routes).filter((k) => `${method} ${url}`.startsWith(k)).sort((a, b) => b.length - a.length)[0];
        const { ...json } = key ? await (typeof routes[key] === 'function' ? routes[key](url, init) : routes[key]) : { status: 404, error: 'no route in the test' };
        const status = typeof json.status === 'number' ? json.status : 200;
        if (status === json.status) delete json.status;
        return { ok: status < 400, status, json: async () => json, text: async () => JSON.stringify(json) };
    };
    const location = { pathname: '/', search, hash: '', href: `https://example.com/${search}`, origin: 'https://example.com', reload() {}, assign(u) { this.href = u; } };
    Object.defineProperty(window, 'location', { value: location, configurable: true, writable: true });
    window.history = { replaceState() {}, pushState() {} };
    if (!window.Element.prototype.scrollIntoView) window.Element.prototype.scrollIntoView = () => {};
    const context = vm.createContext({
        window, document, location, CFDialog: dialog, fetch: fetchStub, history: window.history, navigator: { clipboard: { writeText: async () => {} } }, console, URL, URLSearchParams, Blob, FormData: globalThis.FormData,
        setTimeout: (fn, ms) => { const t = setTimeout(fn, Math.min(ms || 0, 5)); t.unref?.(); return t; }, clearTimeout, setInterval: () => 0, clearInterval: () => {},
        getComputedStyle: () => ({ getPropertyValue: () => '' }),   // the small DOM knows no styles
        Event: window.Event, CustomEvent: window.CustomEvent, requestAnimationFrame: (fn) => { fn(0); return 0; }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    });
    for (const s of scripts) new vm.Script(fs.readFileSync(path.join(ROOT, 'dashboard/public/js', s), 'utf8'), { filename: s }).runInContext(context);
    if (inline) for (const s of [...document.querySelectorAll('script')].filter((x) => !/json/.test(x.getAttribute('type') || '') && x.textContent.trim() && x.textContent.includes(only))) new vm.Script(s.textContent, { filename: 'inline' }).runInContext(context);
    const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await settle();
    const $ = (s) => document.querySelector(s);
    const $$ = (s) => [...document.querySelectorAll(s)];
    const fire = (el, type) => { el.dispatchEvent(new window.Event(type, { bubbles: true, cancelable: true })); return settle(); };
    return {
        window, document, html, fetched, confirms, alerts, dialog, settle, $, $$,
        answer: (v) => { dialog.yes = v; },
        text: (s) => ($(s)?.textContent || '').replace(/\s+/g, ' ').trim(),
        byText: (t, tag = 'button, a') => $$(tag).find((b) => b.textContent.replace(/\s+/g, ' ').trim() === t) || null,
        click: (el) => fire(el, 'click'),
        submit: (el) => fire(el, 'submit'),
        change: (el, value) => { if (value !== undefined) el.value = value; return fire(el, 'change'); },
        type: (el, value) => { el.value = value; return fire(el, 'input'); },
    };
}

export { demo };
