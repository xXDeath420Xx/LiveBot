/*
 * cf-unsaved.js: what is changed on a server's page and not saved yet (manage-tailwind.ejs).
 *
 *   the bar       "Unsaved changes in Raid protection and Invite filter" with one button that saves them, one section after the other, each
 *                 the way its own button does (cf-forms.js). What could not be saved is named with the reason and stays unsaved.
 *   leaving       a link, a search form or the page finder asks once, with our dialog, and offers to save first. Closing the tab, the
 *                 browser's Back button and a script that loads the page again can only be asked about by the browser itself.
 *
 * The bar takes the forms that save or add something (method="post", a button that says so). A form that does something at once, such as
 * "Kick members", keeps its own button, and so does one with data-no-savebar; leaving asks about what was typed there too. Fields inside
 * [data-no-savebar] and forms that only look something up are never "unsaved".
 *
 * For other scripts:
 *   cf:dirty / cf:clean on a form                       filled in, or put back, by a script (events of a script are not edits)
 *   data-own-save on a form                             the page's own script sends it and says how it went; when it was refused, it sends
 *                                                       cf:result with { ok: false } on the form. "Save and leave" is not offered then
 *   (window.cfUnsavedWatch ||= []).push(() => 'The role order' or '')   changes that are not in a form
 *   cfUnsaved.names()                                   what is not saved, by its headings
 *   cfUnsaved.leave()                                   the person has decided: do not ask again
 */
(function () {
    'use strict';
    const content = document.querySelector('.cf-manage .page-content');
    if (!content) return;
    const SAVES = /^(save|add|create)\b/i;
    const LOOKS_UP = /^(look up|search|find|show|check|filter|count)\b/i;
    const HEADINGS = 'h2, h3, h4, legend';
    const words = (node) => (node ? node.textContent.trim().replace(/\s+/g, ' ').replace(/ \(?\d+\)?$/, '') : '');   // "YouTube 3" counts what is there
    const list = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
    const watched = window.cfUnsavedWatch = window.cfUnsavedWatch || [];

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text) node.textContent = text;
        return node;
    }

    const dirty = new Set();
    const problems = new Map();   // form -> why it was not saved
    let leaving = false, saving = false, alsoSaved = '';   // alsoSaved: what "Save all" did save, while something is left

    const submitter = (form) => form.querySelector('button[type="submit"], input[type="submit"]');
    const label = (button) => (button.textContent || button.value || '').trim();
    const isPost = (form) => (form.getAttribute('method') || '').toLowerCase() === 'post';
    const counts = (form) => {
        const button = submitter(form);
        return !!button && (form.getAttribute('method') || 'post').toLowerCase() === 'post' && !LOOKS_UP.test(label(button));
    };
    const inBar = (form) => isPost(form) && SAVES.test(label(submitter(form))) && !form.closest('.modal, .cf-modal, dialog') && !form.hasAttribute('data-no-savebar') && !form.hasAttribute('data-no-ajax');

    /** The heading a form stands under: its own when it has one, else that of its section, else the page's (a form with many parts) or the last one before it. */
    function nameOf(form) {
        const inside = form.querySelectorAll(HEADINGS);
        if (inside.length === 1) return words(inside[0]);
        const section = form.closest('section, .cf-section, details');
        const above = section && [...section.querySelectorAll(HEADINGS)].find((h) => !form.contains(h));
        if (above) return words(above);
        if (inside.length) return words(content.querySelector('.page-section-title') || inside[0]);
        const all = [...content.querySelectorAll(`${HEADINGS}, form`)];
        return words(all.slice(0, all.indexOf(form)).filter((n) => n.localName !== 'form').at(-1));
    }

    const inOrder = () => [...content.querySelectorAll('form')].filter((f) => dirty.has(f));
    const inTheBar = () => inOrder().filter(inBar);
    const names = () => [...new Set([...inOrder().map(nameOf), ...watched.map((look) => look())].filter(Boolean))];

    /* ------------------------------------------------------------ the bar */
    const bar = el('div', 'cf-savebar');
    bar.hidden = true;
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Unsaved changes');
    const text = el('div', 'cf-savebar-text'), said = el('p', 'cf-savebar-said'), wrong = el('ul', 'cf-savebar-wrong');
    text.setAttribute('role', 'status');
    const button = el('button', 'btn btn-primary btn-sm', 'Save changes');
    button.type = 'button';
    text.append(said, wrong);
    bar.append(text, button);
    content.append(bar);

    function paint(progress) {
        const forms = inTheBar();
        bar.hidden = !forms.length && !progress;
        if (bar.hidden) return;
        const where = [...new Set(forms.map(nameOf).filter(Boolean))];
        said.replaceChildren(...(progress ? [progress] : [el('strong', '', 'Unsaved changes'), where.length ? ` in ${where.length > 3 ? `${where.length} sections` : list(where)}` : '']));
        const failed = forms.filter((f) => problems.has(f));
        wrong.hidden = !failed.length || !!progress;
        wrong.replaceChildren(...(alsoSaved ? [el('li', '', alsoSaved)] : []), ...failed.map((form) => {
            const row = el('li'), go = el('button', 'btn btn-link btn-sm', nameOf(form) || 'This section');
            go.type = 'button';
            go.addEventListener('click', () => {
                form.scrollIntoView({ block: 'start' });
                (form.querySelector('[aria-invalid="true"]') || submitter(form)).focus();
            });
            row.append('Not saved: ', go, `. ${problems.get(form)}`);
            return row;
        }));
        const own = forms.length === 1 ? label(submitter(forms[0])) : '';
        button.textContent = forms.length > 1 ? 'Save all' : /^save/i.test(own) || !own ? 'Save changes' : own;
        button.setAttribute('aria-disabled', String(saving));
    }

    /** What a browser says about the first field that is not right, with the field's name. */
    function badField(form) {
        const field = [...form.elements].find((f) => f.willValidate && !f.validity.valid);
        if (!field) return '';
        const name = field.getAttribute('aria-label') || words(field.labels && field.labels[0]);
        return (name ? `${name}: ` : '') + field.validationMessage;
    }

    /** One form, sent as its own button sends it: { ok, text, reload }, or { own } when the page's own script has taken it. */
    function send(form) {
        return new Promise((done) => {
            const kept = () => done({ ok: false, text: 'You chose to leave it for now.' });   // a form with a question before it
            form.addEventListener('cf:kept', kept, { once: true });
            window.cfForms.expect(form, (result) => { form.removeEventListener('cf:kept', kept); done(result); });
            form.requestSubmit(submitter(form));
        });
    }

    /** Saves everything in the bar; true when nothing went wrong. */
    async function saveAll({ stay = true } = {}) {
        if (saving) return false;
        const forms = inTheBar(), saved = [];
        if (!forms.length) return true;
        problems.clear();
        alsoSaved = '';
        // All of them first, in one go: the message under each wrong field, and the focus in the first.
        for (const form of forms) if (!form.checkValidity()) problems.set(form, badField(form) || 'A field is not filled in right.');
        saving = true;
        let last = null, reload = false;
        try {
            // Its submit event has taken a form off the list: what is typed while the request runs is a new change, and stays on it.
            for (const [i, form] of forms.entries()) {
                if (problems.has(form)) continue;
                const name = nameOf(form);
                paint(forms.length > 1 ? `Saving ${i + 1} of ${forms.length}: ${name}` : 'Saving');
                const result = await send(form);
                if (result.ok) { saved.push([name, result.text]); reload = reload || result.reload; } else if (!result.own) { problems.set(form, result.text); dirty.add(form); }
                last = form;
            }
        } finally {
            saving = false;
        }
        const summary = saved.length > 1 ? `Saved: ${list([...new Set(saved.map(([name]) => name))])}` : saved.length ? saved[0][1] : '';
        if (problems.size) {   // a message over the bar would cover its button, so the bar says it
            if (saved.length) alsoSaved = `Saved: ${list([...new Set(saved.map(([name]) => name))])}.`;
            window.cfForms.finish('', reload, { later: true });
            paint();
            return false;
        }
        paint();
        if (bar.hidden && last && document.activeElement === document.body) submitter(last)?.focus({ preventScroll: true });
        if (stay && summary) await window.cfForms.finish(summary, reload);
        return true;
    }
    button.addEventListener('click', () => { saveAll(); });

    /* ------------------------------------------------------------ what is changed */
    function mark(e) {
        const field = e.target, form = field.form;
        if (!e.isTrusted || !form || !counts(form)) return;   // scripted value changes are not edits
        const outside = field.closest('[data-no-savebar]');
        if (outside && outside !== form) return;
        dirty.add(form);
        paint();
    }
    const clean = (form) => { dirty.delete(form); problems.delete(form); if (!saving) paint(); };
    content.addEventListener('input', mark);
    content.addEventListener('change', mark);
    // "Recommended settings" (cf-settings.js), chips and the like: a script filled something in for the person.
    content.addEventListener('cf:dirty', (e) => { if (e.target.localName === 'form' && counts(e.target)) { dirty.add(e.target); paint(); } });
    content.addEventListener('cf:clean', (e) => clean(e.target));
    content.addEventListener('reset', (e) => clean(e.target));
    const sent = new WeakSet();   // had changes when it was sent
    content.addEventListener('submit', (e) => { if (dirty.has(e.target)) sent.add(e.target); clean(e.target); });
    // It was not saved after all: it counts as changed again. "Save all" says why itself.
    content.addEventListener('cf:result', (e) => {
        if (!e.detail.ok && sent.has(e.target)) dirty.add(e.target);
        sent.delete(e.target);
        if (!saving) paint();
    });

    /* ------------------------------------------------------------ leaving */
    /** Asks once; go() when the person wants to leave. */
    async function mayLeave(go) {
        const open = names(), bars = inTheBar();
        const all = bars.length === inOrder().length && !bars.some((form) => form.hasAttribute('data-own-save')) && !watched.some((look) => look());   // can the bar save everything there is?
        const answer = await window.CFDialog.choose('Leave without saving?', [['leave', 'Leave without saving', true], ...(all ? [['save', 'Save and leave', false]] : [])],
            { text: `Not saved yet: ${list(open)}.`, keep: 'Stay here' });
        if (answer === 'save' ? !await saveAll({ stay: false }) || names().length : answer !== 'leave') return;
        leaving = true;
        go();
        setTimeout(() => { leaving = false; }, 3000);   // it was a download, or the network was gone: we are still here
    }

    document.addEventListener('click', (e) => {
        const a = e.target.closest && e.target.closest('a[href]');
        if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        if ((a.target && a.target !== '_self') || a.hasAttribute('download') || a.hasAttribute('data-bs-toggle')) return;
        const to = new URL(a.href, location.href);
        if (!/^https?:$/.test(to.protocol)) return;
        if (to.hash && to.pathname === location.pathname && to.search === location.search) return;   // a place on this page
        if (!names().length) return;
        e.preventDefault();
        mayLeave(() => { location.href = to.href; });
    });
    document.addEventListener('submit', (e) => {
        const form = e.target;
        if (e.defaultPrevented || leaving || isPost(form) || (form.target && form.target !== '_self') || !names().length) return;
        e.preventDefault();
        mayLeave(() => form.requestSubmit(e.submitter || undefined));
    });
    window.addEventListener('beforeunload', (e) => {
        if (leaving || !names().length) return;
        e.preventDefault();
        e.returnValue = '';
    });

    window.cfUnsaved = { names, leave() { leaving = true; } };
})();
