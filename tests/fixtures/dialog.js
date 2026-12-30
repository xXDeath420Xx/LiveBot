/*
 * The site's dialog (dashboard/public/js/cf-dialog.js) in tests of pages.
 *
 *   dialogStandIn()          a CFDialog that answers at once: d.yes, d.text and d.pick are the answers, d.asked what was asked, as
 *                            "Question? The sentence under it.", d.said its messages. For tests of what a page does after the answer
 *   realDialog(window, context)
 *                            the real script in a linkedom window: d.open() the dialog on the page (or null), d.press('Keep it'),
 *                            d.type('text'), d.enter(), d.escape(). Give the context the page's own scripts run in, if there is one
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const SOURCE = fs.readFileSync(path.join(import.meta.dirname, '../../dashboard/public/js/cf-dialog.js'), 'utf8');
const sentence = (question, more) => [question, typeof more === 'string' ? more : more?.text].filter(Boolean).join(' ');

export function dialogStandIn({ yes = true, text = null, pick = null } = {}) {
    const d = {
        yes, text, pick, asked: [], said: [],
        ask: async (question, go, more) => { d.asked.push(sentence(question, more)); return d.yes; },
        field: async (title, go, more) => { d.asked.push(sentence(title, more)); return d.text; },
        choose: async (question, choices, more) => { d.asked.push(sentence(question, more)); return d.pick; },
        tell: async (title, more) => { d.said.push(sentence(title, more)); },
        say: (message) => { d.said.push(message); },
        cover: (input) => input,
    };
    return d;
}

/** What browsers have and linkedom does not: focus, and dialogs. */
function likeABrowser(window) {
    const { document } = window, proto = window.HTMLElement.prototype;
    let active = document.body;
    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => (active?.isConnected ? active : document.body) });
    proto.focus = function () { active = this; };
    proto.select = function () { this.__selected = true; };
    proto.showModal = function () { this.setAttribute('open', ''); this.__modal = true; };
    proto.close = function () { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
    const select = window.HTMLSelectElement?.prototype;
    if (select && !('selectedOptions' in select)) Object.defineProperty(select, 'selectedOptions', { configurable: true, get() { const all = [...this.querySelectorAll('option')]; return [all.find((o) => o.hasAttribute('selected')) ?? all[0]].filter(Boolean); } });
    proto.requestSubmit = function (button) { const e = new window.Event('submit', { bubbles: true, cancelable: true }); e.submitter = button ?? null; this.dispatchEvent(e); };
}

export function realDialog(window, context = null) {
    const { document } = window;
    likeABrowser(window);
    delete globalThis.CFDialog;   // linkedom keeps what a page puts on its window for the next one
    vm.runInContext(SOURCE, context ?? vm.createContext({ window, document, CustomEvent: window.CustomEvent, Date, Promise }));
    if (context) context.CFDialog = window.CFDialog;
    const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
    const fire = (node, type, more = {}) => { const e = Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), more); node.dispatchEvent(e); return settle().then(() => e); };
    const open = () => [...document.querySelectorAll('dialog.cf-dialog')].at(-1) ?? null;
    const words = (css) => open()?.querySelector(css)?.textContent.replace(/\s+/g, ' ').trim() ?? '';
    return {
        ...window.CFDialog, settle, fire, open, active: () => document.activeElement,
        title: () => words('.cf-modal-title'), text: () => words('.cf-dialog-text'), note: () => words('.cf-dialog-note'), hint: () => words('.cf-dialog-hint'),
        buttons: () => [...open().querySelectorAll('.cf-modal-foot button')].map((b) => b.textContent),
        field: () => open().querySelector('input, select, textarea'),
        press: (label) => { const b = [...open().querySelectorAll('button')].find((x) => x.textContent === label); if (!b) throw new Error(`no button "${label}"`); return b.getAttribute('type') === 'submit' ? fire(b.closest('form'), 'submit') : fire(b, 'click'); },
        type: (value) => { const f = open().querySelector('input, select, textarea'); f.value = value; return fire(f, 'input'); },
        enter: () => fire(open().querySelector('form'), 'submit'),
        escape: () => { open().close(); return settle(); },
        askField: window.CFDialog.field,
    };
}
