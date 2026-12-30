/*
 * cf-create.js: a list on a manage page with a "New ..." dialog, as on Scheduled messages. For time
 * capsules. The page brings the markup, this opens, sends and loads again. Everything is built with textContent.
 *
 *   const box = CFCreate({ id, api, rows, row, empty, post });
 *     markup    [data-new="<id>"] buttons that open the dialog; #<id>-modal (.cf-modal) with a <form> of named controls, an empty
 *               #<id>-error and a [data-close] button; #<id>-list for the rows
 *     api       GET gives the rows, POST (or `post`) takes the form as { name: value }
 *     rows(d)   the rows in the answer; row(item) -> element; empty: [title, text] when there are none
 *     load      a page with a list of its own passes this instead of rows, row and empty
 *   box.load()                       the list again
 *   box.act(text, path, options)     a button that sends and loads the list again. options: { method, body(), ask, tone }; ask is what
 *                                    CFDialog.ask takes: [question, its button, the sentence under it]
 *   CFCreate.el(tag, cls, text)
 */
(function () {
    'use strict';
    if (window.CFCreate) return;

    function el(tag, cls, text) {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined && text !== null) n.textContent = text;
        return n;
    }
    function state(kind, title, text, more) {
        const box = el('div', `cf-state cf-state--${kind}`);
        if (kind === 'error') box.setAttribute('role', 'alert');
        box.append(...[el('p', 'cf-state-title', title), text && el('p', 'cf-state-text', text), more].filter(Boolean));
        return box;
    }
    async function ask(url, options) {
        const r = await fetch(url, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, ...options }).catch(() => null);
        const d = await r?.json().catch(() => null);
        if (!r?.ok || !d || d.success === false) throw new Error(d?.error || 'Could not reach the dashboard. Try again.');
        return d;
    }
    const toast = (text, kind) => { if (window.showToast) window.showToast(text, kind); else if (kind === 'error') CFDialog.tell(text); };

    window.CFCreate = function ({ id, api, post = api, rows, row, empty, load: own }) {
        const $ = (name) => document.getElementById(`${id}-${name}`);
        const modal = $('modal'), form = modal.querySelector('form'), error = $('error');
        let opener = null;

        function open(e) {
            opener = e?.currentTarget ?? null;
            error.hidden = true;
            modal.hidden = false;
            form.querySelector('input, select, textarea')?.focus();
        }
        function close() { modal.hidden = true; opener?.focus(); }
        const newButton = () => {
            const b = el('button', 'btn btn-primary', document.querySelector(`[data-new="${id}"]`).textContent);
            b.type = 'button';
            b.addEventListener('click', open);
            return b;
        };

        async function load() {
            if (own) return own();
            const list = $('list');
            try {
                const found = rows(await ask(api));
                list.replaceChildren(...(found.length ? found.map(row) : [state('empty', empty[0], empty[1], newButton())]));
            } catch (err) { list.replaceChildren(state('error', 'Could not load the list', err.message)); }
        }
        function act(text, path, { method = 'POST', body, ask: question, tone = 'secondary' } = {}) {
            const b = el('button', `btn btn-sm btn-${tone}`, text);
            b.type = 'button';
            b.addEventListener('click', async () => {
                if (question && !await CFDialog.ask(...question)) return;
                b.disabled = true;
                try {
                    const d = await ask(`${api}/${path}`, { method, body: JSON.stringify(body?.() ?? {}) });
                    if (d.message) toast(d.message, 'success');
                    await load();
                } catch (err) { b.disabled = false; toast(err.message, 'error'); }
            });
            return b;
        }

        for (const b of document.querySelectorAll(`[data-new="${id}"]`)) b.addEventListener('click', open);
        for (const b of modal.querySelectorAll('[data-close]')) b.addEventListener('click', close);
        modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.hidden) close(); });
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const send = modal.querySelector('[type="submit"]');
            send.disabled = true;
            error.hidden = true;
            try {
                const d = await ask(post, { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(form))) });
                form.reset();
                close();
                if (d.message) toast(d.message, 'success');
                await load();
            } catch (err) {
                error.textContent = err.message;
                error.hidden = false;
                error.scrollIntoView({ block: 'nearest' });
            }
            send.disabled = false;
        });
        load();
        return { load, act };
    };
    window.CFCreate.el = el;
})();
