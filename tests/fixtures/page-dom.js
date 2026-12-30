/*
 * A page partial of the dashboard run in a DOM: rendered as the dashboard does, its scripts one after the other with the answers in between
 * (a browser does not wait for the next script either), its requests given to `answer`. No browser, no network of its own.
 *
 *   const p = await openPage('security', { locals, answer: async (method, url, body) => ({ status: 200, body: {…} }) });
 *   await p.press('Trust');   p.text('cfk-trusted-rows')   p.asked   // [['GET', '/api/guilds/…'], …]
 *   p.dialog.asked            // the questions it asked; p.dialog.yes = false answers the next one with "keep it"
 */
import path from 'node:path';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { createViewEngine } from '../../dashboard/services/view-engine.js';
import { dialogStandIn } from './dialog.js';

const viewsDir = path.join(import.meta.dirname, '../../dashboard/views');
const engine = createViewEngine({ viewsDir, cache: false });

/** An express app as `answer`: requests as this person. */
export const viaApp = (origin, as) => async (method, url, body) => {
    const r = await fetch(origin + url, { method, headers: { 'x-as': as, ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}) }, body });
    return { status: r.status, body: await r.json() };
};

/**
 * linkedom's <select> does not know its options (its value is that of the chosen one, or of the first when none is), and there choosing one of
 * several, or none, takes the choice away from another.
 */
export function teachSelects(document) {
    const Select = Object.getPrototypeOf(document.createElement('select'));
    const options = (select) => [...select.querySelectorAll('option')];
    Object.defineProperty(Object.getPrototypeOf(document.createElement('option')), 'selected', { configurable: true,
        get() { return this.hasAttribute('selected'); },
        set(on) {
            const select = this.closest('select');
            if (on && select && !select.hasAttribute('multiple')) for (const o of options(select)) if (o !== this) o.removeAttribute('selected');
            if (on) this.setAttribute('selected', ''); else this.removeAttribute('selected');
        } });
    const valueOf = (o) => (o ? o.getAttribute('value') ?? o.textContent : '');
    Object.defineProperty(Select, 'value', { configurable: true,
        get() { return valueOf(options(this).find((o) => o.selected) ?? options(this)[0]); },
        set(v) { for (const o of options(this)) o.selected = valueOf(o) === String(v); } });
    Object.defineProperty(Select, 'selectedOptions', { configurable: true, get() { return options(this).filter((o) => o.selected); } });
}

export async function openPage(partial, { locals = {}, search = '', answer, dialog = dialogStandIn() } = {}) {
    const html = engine.renderFile(path.join(viewsDir, `partials/manage/${partial}.ejs`), { csrfToken: 't', ...locals });
    const { window, document } = parseHTML(`<html><head></head><body>${html}</body></html>`);
    // linkedom keeps what a page puts on its window for the next one; the panels define themselves once per window.
    for (const k of Object.keys(globalThis)) if (/^cf(Kit|u[A-Z])/.test(k)) delete globalThis[k];
    teachSelects(document);
    window.Element.prototype.scrollIntoView ??= () => {};   // there is no window to scroll
    const asked = [];
    let busy = 0;
    /** Until the page has nothing left to load. */
    const idle = async () => { do await new Promise((r) => setTimeout(r, 15)); while (busy); };
    const context = vm.createContext({
        window, document, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {}, URLSearchParams, URL, FormData, Blob, File, console, CFDialog: dialog,
        location: { search, href: `http://site.example/${search}`, pathname: '/' }, CSS: { escape: String }, CustomEvent: window.CustomEvent, Event: window.Event,
        fetch: async (url, o = {}) => {
            const method = o.method || 'GET';
            asked.push([method, url]);
            busy++;
            try {
                const r = (await answer(method, url, o.body)) ?? { status: 404, body: { error: 'not here' } };
                return { ok: r.status < 400, status: r.status, json: async () => r.body };
            } finally { busy--; }
        },
    });
    for (const s of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) { vm.runInContext(s[1], context); await idle(); }
    const $ = (id) => document.getElementById(id);
    const all = (sel) => [...document.querySelectorAll(sel)];
    const click = async (node) => { node.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true })); await idle(); };
    const submit = async (form) => { form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await idle(); };
    return {
        window, document, $, all, asked, dialog, idle, click, submit,
        text: (id) => $(id).textContent.replace(/\s+/g, ' ').trim(),
        /** The button with this label, inside `within` (a selector). */
        press: (label, within = 'body') => { const b = all(`${within} button`).find((x) => x.textContent.trim() === label); if (!b) throw new Error(`no button "${label}" in ${within}`); return click(b); },
        /** Every control without a name a screen reader could say. */
        unnamed: (within = 'body') => all(['input', 'select', 'textarea', 'button'].map((t) => `${within} ${t}`).join(', '))
            .filter((c) => c.getAttribute('type') !== 'hidden' && !(c.getAttribute('aria-label') || c.textContent.trim() && c.localName === 'button' || c.id && all(`label[for="${c.id}"]`).some((l) => l.textContent.trim()) || c.closest('label')))
            .map((c) => c.outerHTML.slice(0, 120)),
    };
}
