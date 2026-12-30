/*
 * A Studio Web or stream bot page in a small DOM (linkedom): the real view, the real scripts, and an API made of plain answers.
 *
 *   const p = await studioPage('studio-web-filters', { locals, scripts: ['studio-web/common.js', 'studio-web/filters.js'],
 *       api: { 'GET /stream/bot/api/chat-filters': { ok: true, … }, 'PUT /…': (url, body) => ({ status: 409, message: '…' }) } });
 *   p.$('id')  p.all('css')  p.set('id', value)  p.click(node)  p.change(node)  p.submit('id')  await p.settle()
 *   p.calls    [{ method, url, body }] every request the page made
 *   p.dialog   what it asked (dialog.asked) and what it is answered (dialog.yes)
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../../dashboard/services/view-engine.js';
import { dialogStandIn } from './dialog.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const views = path.join(root, 'dashboard/views');
const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
export const USER = Object.freeze({ id: '100000000000000777', username: 'juniper' });

export function renderView(view, locals = {}) {
    return engine.renderFile(path.join(views, `${view}.ejs`), { user: USER, uiTheme: 'dark', uiStyle: 'cards', uiDensity: 'comfortable', csrfToken: 't', settings: {}, _locals: {}, ...locals });
}

/** What browsers have and linkedom does not: a settable select value, checked boxes, and an input value that is not its attribute. */
function likeABrowser(window) {
    const define = (proto, name, get, set) => Object.defineProperty(proto, name, { get, set, configurable: true });
    const options = (s) => [...s.querySelectorAll('option')];
    define(window.HTMLSelectElement.prototype, 'value',
        function () { const o = options(this); return (o.find((x) => x.selected) || o[0])?.value ?? ''; },
        function (v) { const all = options(this); const hit = all.find((o) => o.value === String(v)); for (const o of all) if (o !== hit) o.selected = false; if (hit) hit.selected = true; });   // the chosen one last: linkedom clears its neighbours
    define(window.HTMLSelectElement.prototype, 'selectedOptions', function () { const o = options(this); return [o.find((x) => x.selected) || o[0]].filter(Boolean); }, undefined);
    define(window.HTMLInputElement.prototype, 'checked', function () { return this.hasAttribute('checked'); }, function (v) { if (v) this.setAttribute('checked', ''); else this.removeAttribute('checked'); });
    define(window.HTMLInputElement.prototype, 'value', function () { return this.getAttribute('value') ?? ''; }, function (v) { this.setAttribute('value', v == null ? '' : String(v)); });
}

/** An overlay as OBS shows it: p.send(event, data) is a frame from the server (views/stream-bot/overlay.ejs, public/js/stream-bot-overlay.js). */
export async function overlayPage(type, config = {}, state = {}) {
    const p = await studioPage('stream-bot/overlay', { scripts: ['stream-bot-overlay.js'], locals: { ok: true, type, pageData: JSON.stringify({ type, base: '/o', preview: false, sound: false, demo: true }) } });
    p.send = (event, data) => { p.window.__sboFeed(event, data); return p.settle(); };
    await p.send('hello', { type, config, state });
    return p;
}

export async function studioPage(view, { locals = {}, scripts = [], api = {}, search = '' } = {}) {
    const { parseHTML } = await import('linkedom');
    const { window, document } = parseHTML(renderView(view, locals).replace(/<script\b[^>]*\bsrc=[^>]*><\/script>/g, ''));
    likeABrowser(window);
    const calls = [];
    const fetchStub = async (url, init = {}) => {
        const method = init.method || 'GET';
        const body = init.body ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });
        const at = `${method} ${String(url).split('?')[0]}`;
        const key = Object.keys(api).sort((a, b) => b.length - a.length).find((k) => at === k || (k.endsWith('*') && at.startsWith(k.slice(0, -1))));
        const { status = key ? 200 : 404, ...out } = (typeof api[key] === 'function' ? await api[key](url, body) : api[key]) || {};
        return { ok: status < 400, status, json: async () => JSON.parse(JSON.stringify({ ok: status < 400, ...out })) };
    };
    const dialog = dialogStandIn();
    const context = vm.createContext({ window, document, CFDialog: dialog, fetch: fetchStub, navigator: {}, URLSearchParams, Intl, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
        location: { search, pathname: '/', origin: 'https://site.example', reload() { calls.push({ method: 'RELOAD' }); } } });
    window.isSecureContext = false;
    for (const s of scripts) {
        vm.runInContext(fs.readFileSync(path.join(root, 'dashboard/public/js', s), 'utf8'), context, { filename: s });
        if (window.SW) context.SW = window.SW;
    }
    const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
    const fire = (n, type) => { n.dispatchEvent(new window.Event(type, { bubbles: true, cancelable: true })); return settle(); };
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await settle();
    const $ = (id) => document.getElementById(id);
    const node = (x) => (typeof x === 'string' ? $(x) : x);
    return { window, document, calls, dialog, settle, $, all: (css) => [...document.querySelectorAll(css)], text: (id) => $(id).textContent.replace(/\s+/g, ' ').trim(),
        click: (x) => fire(node(x), 'click'), change: (x) => fire(node(x), 'change'), submit: (x) => fire(node(x), 'submit'),
        set: (x, v) => { const n = node(x); if (typeof v === 'boolean') n.checked = v; else n.value = v; return fire(n, 'change'); } };
}
