/*
 * cf-dialog.js: the one dialog of the site. It asks before something is done and takes a short text, in place of the browser's own
 * confirm(), prompt() and alert(), which cannot be styled, block the page and are easy to miss on a phone.
 *
 *   if (!await CFDialog.ask('Delete the goal?', 'Delete the goal', 'Its history goes with it.')) return;
 *   const name = await CFDialog.field('New form', 'Make the form', { label: 'Name', max: 100 });          // the text, or null
 *   const which = await CFDialog.choose('Rename every entry?', [['one', 'Only this entry'], ['all', 'Rename all of them']]);
 *   await CFDialog.tell('Nothing was sent', 'That channel is gone. Choose another one first.');
 *   CFDialog.say('Saved.', 'success');                       a message that asks nothing: the page's toast, 'error' stays until it is closed
 *
 *   go      the button that does it, in words: "Stop the goal", never "OK" or "Yes"
 *   more    the sentence under the question, or an object with it as `text` and
 *             keep     the button that leaves things as they are. "Keep it" beside one that takes something away, else "Not now"; say it
 *                      where neither fits (beside "Cancel the raffle" there must not be a second "Cancel")
 *             danger   red. Follows from the first word of `go` when it is not given
 * Enter always leaves things as they are: the focus starts on that button. Somebody who pressed Enter in a field and presses it again must not
 * ban a person for good (29 December 2026).
 *   field   takes also label, value, max (its limit, shown), hint, placeholder, optional, lines (a larger field), type and min, options
 *           ([[value, text]]), check(value) → what is wrong with it, and
 *             secret   a key or a password: covered, never filled in by the browser, with a button that shows it
 *
 * In markup, a form or one of its submit buttons that asks first: data-ask="Delete this reminder?" data-ask-go="Delete the reminder", with
 * data-ask-text, data-ask-keep and data-ask-danger (red) if needed; {role} in it is what is chosen in the form's field of that name. When the question depends on
 * what is filled in: form.cfAsk = () => [question, go, more], or nothing when it need not ask.
 * A field on a page that holds a key or a password: data-secret, or CFDialog.cover(input).
 *
 * The view engine puts this file on the pages that use it (dashboard/services/view-engine.js); its style is in cf-ui.css.
 * tests/own-dialogs.test.js keeps the browser's boxes out of the pages. Names and texts are set as text, never as markup.
 */
(function () {
    'use strict';
    if (window.CFDialog) return;

    const KEEPS = /^(delete|remove|stop|end|disconnect|unlink|revoke|empty|clear|forget|discard)\b/i;
    const RED = /^(delete|remove|ban|kick|disconnect|unlink|revoke|empty|clear|forget|discard|reset)\b/i;
    let count = 0;   // two dialogs over each other have different ids

    function el(tag, cls, text, attributes) {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined && text !== null) n.textContent = text;
        for (const name in attributes || {}) if (attributes[name] !== undefined && attributes[name] !== false) n.setAttribute(name, attributes[name] === true ? '' : attributes[name]);
        return n;
    }
    const options = (more) => (typeof more === 'string' ? { text: more } : more || {});

    /** buttons: [[value, text, danger]], the last is the one Enter presses; body and accept() come from field(). The value, or null. */
    function show(title, buttons, { text, keep, body = null, accept = null, start = null }) {
        return new Promise((answered) => {
            const id = `cf-dialog-${++count}`;
            const opened = Date.now(), before = document.activeElement;
            let answer = null;
            const box = el('dialog', `cf-modal-dialog cf-dialog${body ? ' has-field' : ''}`, null, { role: body ? 'dialog' : 'alertdialog', 'aria-labelledby': `${id}-title`, 'aria-describedby': text ? `${id}-text` : undefined });
            const form = el('form', '', null, { novalidate: true });
            const head = el('header', 'cf-modal-head'), inside = el('div', 'cf-modal-body'), foot = el('footer', 'cf-modal-foot');
            head.append(el('h2', 'cf-modal-title', title, { id: `${id}-title` }));
            if (text) inside.append(el('p', 'cf-dialog-text', text, { id: `${id}-text` }));
            if (body) inside.append(body);

            const gone = () => {
                box.remove();
                if (before && before.isConnected && before.focus && document.activeElement !== before) before.focus({ preventScroll: true });
                answered(answer);
            };
            const finish = (value) => { answer = value; if (box.close) box.close(); else gone(); };
            const back = keep && el('button', 'btn btn-secondary', keep, { type: 'button' });
            if (back) { back.addEventListener('click', () => finish(null)); foot.append(back); }
            const does = buttons.map(([value, label, danger], i) => {
                const last = i === buttons.length - 1;
                const b = el('button', `btn ${danger ? 'btn-danger' : last ? 'btn-primary' : 'btn-secondary'}`, label, { type: last ? 'submit' : 'button' });
                if (!last) b.addEventListener('click', () => finish(value));
                foot.append(b);
                return b;
            });
            form.addEventListener('submit', (e) => {
                e.preventDefault();
                const value = accept ? accept() : buttons[buttons.length - 1][0];
                if (value !== undefined) finish(value);
            });
            form.append(head, inside, foot);
            box.append(form);

            // The second click of a double click on the page's button is no answer, and neither is Enter when it is still held down.
            const slipped = (e) => { const yes = e.detail > 1 && Date.now() - opened < 600; if (yes) { e.preventDefault(); e.stopPropagation(); } return yes; };
            box.addEventListener('mousedown', slipped, true);
            box.addEventListener('click', (e) => { if (!slipped(e) && e.target === box && !body) finish(null); }, true);
            box.addEventListener('keydown', (e) => { if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault(); });
            // What happens in here is not for the page: its own Escape would close what lies under this dialog as well.
            for (const type of ['click', 'keydown', 'keyup', 'submit', 'input', 'change', 'focusin']) box.addEventListener(type, (e) => e.stopPropagation());
            box.addEventListener('close', gone);
            document.body.append(box);
            if (box.showModal) box.showModal(); else box.setAttribute('open', '');
            (start || back || does[does.length - 1]).focus();
            if (start && start.select && start.value) start.select();
        });
    }

    const ask = (question, go, more) => {
        const o = options(more);
        return show(question, [[true, go, o.danger ?? RED.test(go)]], { text: o.text, keep: o.keep || (KEEPS.test(go) ? 'Keep it' : 'Not now') }).then((yes) => yes === true);
    };
    const choose = (question, choices, more) => {
        const o = options(more);
        return show(question, choices.map(([value, text, danger]) => [value, text, danger ?? RED.test(text)]), { text: o.text, keep: o.keep || 'Go back' });
    };
    /** copy: a text the browser did not let us copy, ready to be copied by hand. */
    const tell = (title, more) => {
        const o = options(more);
        const body = o.copy ? el('textarea', 'form-control', null, { readonly: true, rows: Math.min(10, o.copy.split('\n').length + 1), 'aria-label': title, spellcheck: 'false' }) : null;
        if (body) body.value = o.copy;
        return show(title, [[true, o.go || 'Close']], { text: o.text, body, start: body }).then(() => undefined);
    };
    const say = (text, kind) => {
        if (typeof window.showToast === 'function') window.showToast(text, kind);
        else if (window.cfSite?.toast) window.cfSite.toast(text, kind === 'error' ? 'bad' : kind === 'success' ? 'ok' : 'info');
        else tell(text);
    };

    /** A covered field and its Show button. An address with a key in it is covered too: whoever films the screen shows it to everybody. */
    function cover(input) {
        if (input.closest('.cf-secret')) return input;
        const area = input.localName === 'textarea';
        const label = input.id && document.querySelector(`label[for="${input.id}"]`);
        const what = (input.getAttribute('aria-label') || label?.textContent || 'this').trim();
        const box = el('span', 'cf-secret'), button = el('button', 'btn btn-secondary btn-sm', null, { type: 'button' });
        const paint = (shown) => {
            if (area) input.classList.toggle('is-covered', !shown); else input.type = shown ? 'text' : 'password';
            button.textContent = shown ? 'Hide' : 'Show';
            button.setAttribute('aria-label', `${button.textContent}: ${what}`);
        };
        for (const [name, value] of [['autocomplete', input.readOnly ? 'off' : 'new-password'], ['spellcheck', 'false'], ['data-lpignore', 'true'], ['data-1p-ignore', ''], ['data-bwignore', '']]) input.setAttribute(name, value);
        input.before(box);
        box.append(input, button);
        button.addEventListener('click', () => paint(button.textContent === 'Show'));
        input.closest('form')?.addEventListener('reset', () => paint(false));
        paint(false);
        return input;
    }

    function field(title, go, more) {
        const o = options(more);
        const id = `cf-dialog-${count + 1}`;
        const input = el(o.options ? 'select' : o.lines ? 'textarea' : 'input', o.options ? 'form-select' : 'form-control', null, {
            id: `${id}-field`, type: o.options || o.lines ? undefined : o.secret ? 'password' : o.type || 'text', autocomplete: 'off', placeholder: o.placeholder,
            maxlength: o.type === 'number' ? undefined : o.max, max: o.type === 'number' ? o.max : undefined, min: o.min, rows: o.lines, 'aria-describedby': `${id}-hint ${id}-note`,
        });
        for (const [value, text] of o.options || []) input.append(el('option', '', text, { value }));
        if (o.value !== undefined && o.value !== null && !o.secret) input.value = String(o.value);
        const label = el('label', '', o.label, { for: `${id}-field` });
        const note = el('p', 'cf-dialog-note', '', { id: `${id}-note`, role: 'alert' });
        const hint = el('p', 'cf-dialog-hint', null, { id: `${id}-hint` });
        if (o.hint) hint.append(el('span', '', o.hint));
        const limit = o.max && !o.secret && !o.options && o.type !== 'number' ? el('span') : null;
        const written = () => { if (limit) limit.textContent = `${input.value.length} of ${o.max}`; };
        if (limit) { hint.append(limit); written(); }
        input.addEventListener('input', () => { written(); note.textContent = ''; input.removeAttribute('aria-invalid'); });

        const body = el('div', 'cf-dialog-field');
        body.append(label, input);
        if (hint.firstChild) body.append(hint);
        body.append(note);
        if (o.secret) { input.setAttribute('aria-label', o.label); cover(input); }
        const accept = () => {
            const value = o.secret ? input.value : input.value.trim();
            const wrong = !value.trim() ? (o.optional ? '' : `${o.label} is empty.`) : (input.checkValidity && !input.checkValidity() ? input.validationMessage : o.check?.(value));
            if (!wrong) return value;
            note.textContent = wrong;
            input.setAttribute('aria-invalid', 'true');
            input.focus();
            return undefined;
        };
        return show(title, [[true, go, o.danger ?? false]], { text: o.text, keep: o.keep || 'Go back', body, accept, start: input });
    }

    // A form, or the button that sends it, with data-ask: the question first, then the form is sent as if it had not been stopped.
    let answered = null;
    document.addEventListener('submit', (e) => {
        const form = e.target, button = e.submitter;
        if (answered === form) return;
        const by = [button, form].find((n) => n?.hasAttribute?.('data-ask'));
        const chosen = (whole, name) => { const f = form.querySelector(`[name="${name}"]`); return f ? (f.selectedOptions?.[0]?.textContent ?? f.value).trim() : whole; };
        const part = (name) => by.getAttribute(`data-ask${name}`)?.replace(/\{(\w+)\}/g, chosen);
        const question = by ? [part(''), part('-go'), { text: part('-text'), keep: part('-keep'), danger: by.hasAttribute('data-ask-danger') || undefined }] : form.cfAsk?.();
        if (!question) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        ask(...question).then((yes) => {
            if (!yes) { form.dispatchEvent(new CustomEvent('cf:kept')); return; }   // "Save all" waits for an answer (cf-unsaved.js)
            answered = form;
            try { if (button) form.requestSubmit(button); else form.requestSubmit(); } finally { answered = null; }
        });
    }, true);

    const coverAll = () => { for (const input of document.querySelectorAll('[data-secret]')) cover(input); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', coverAll); else coverAll();

    window.CFDialog = { ask, field, choose, tell, say, cover };
})();
