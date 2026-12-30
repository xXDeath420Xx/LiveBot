/*
 * Saves the plain forms of a server's pages without leaving the page (manage-tailwind.ejs). A form that handles its own submit
 * (preventDefault) or has data-no-ajax is left alone, and so is one that uploads a file unless it has data-ajax.
 *
 *   it worked, and a list on the page changed, a file was uploaded or the form was in a dialog
 *                                                                           the page is loaded again, with the message on it
 *   it worked, otherwise                                                    the message: what the page shows is what was saved
 *   it did not work                                                         nothing is reloaded: the message and everything typed stay
 *
 * Something else on the page is changed and not saved (cf-unsaved.js): it asks before the page is loaded again, and when the answer is no it
 * is loaded again with the next save after which nothing is open.
 *
 *   cf:result                     an event on the form after it was sent: { ok, text }
 *   cfForms.expect(form, done)    the next time this form is sent, done({ ok, text, reload }) gets the result and nothing is shown; { own: true }
 *                                 when the page's own script took it (data-own-save, "Save all")
 *   cfForms.finish(text, reload, { later })   the message, and the page loaded again if need be; later: neither now, only remember it
 *
 * The message is always a sentence. The server says what went wrong with a sentence or with a short code (?error=missing_fields); what a
 * code means to the person at the form is PROBLEMS below, and a code that is not there still gets problem()'s last line.
 *
 * Until 2026-12-29 the page also reloaded after a failure, so nobody could read why (making a poll failed for months that way), and
 * a dialog stayed open over the old list after "Save changes".
 */
(function () {
    'use strict';
    var KEY = 'cf-toast';
    // After these a list on the page is out of date: the address says so, or the button does.
    var CHANGES_LIST = /\/(create|add|delete|remove|import|sync|edit|repost)/;
    var LIST_BUTTON = /^(add|create|delete|remove|import|copy|duplicate)\b/i;
    var WORDS = { created: 'Created', updated: 'Saved', deleted: 'Deleted', saved: 'Saved', restored: 'Restored', restore_logged: 'Restore logged for review' };

    var PROBLEMS = [
        [/^(missing|invalid)_channel$/, 'Choose a channel in this server first.'],
        [/^not_this_server$/, 'That channel is not in this server. Pick one from the list.'],
        [/^(missing|no)_(\w+_)?id$/, 'This page is out of date. Reload it and try again.'],
        [/^(missing|invalid|bad)(_|$)|_(invalid|required)$/, 'Something is missing or not right. Check what you entered and save again.'],
        [/^(streamer|youtube_channel|tiktok_user)_not_found$/, 'No channel like that was found. Check the name or the link.'],
        [/(^|_)not_found$|_missing$/, 'That is not there any more. Reload the page.'],
        [/^exists$/, 'That is on the list already.'],
        [/^name_too_long$/, 'That name is too long.'],
        [/^no_mappings$/, 'That panel has no roles yet, so there is nothing to post.'],
        [/^no_templates$/, 'Add a picture first: a file, or a link to one.'],
        [/^no_signatures_found$/, 'No signatures were found at that link.'],
        [/^(no_broadcaster_bound|sync_not_configured)$/, 'Connect a Twitch channel on the Twitch role sync page first.'],
        [/^not_your_report$/, 'Another server made that report, so only they can change it.'],
    ];

    /** What went wrong, as a sentence. Some codes are whole sentences written with underscores: pick_a_text_channel_in_this_server. */
    function problem(said) {
        var text = String(said || '').trim();
        if (/csrf/i.test(text)) return 'You were signed out, or this page has been open for very long. Copy what you typed, load the page again and save once more.';
        if (/\s/.test(text)) return text;
        for (var i = 0; i < PROBLEMS.length; i++) if (PROBLEMS[i][0].test(text)) return PROBLEMS[i][1];
        var words = text.split('_').filter(Boolean);
        if (words.length > 3) return words[0].charAt(0).toUpperCase() + words.join(' ').slice(1) + '.';
        return 'That did not work. Check what you entered and try again in a minute.';
    }

    function say(text, type) { if (typeof window.showToast === 'function') window.showToast(text, type); }

    /** The server's answer as { ok, text }: JSON, or the ?success= / ?error= of the page it sent us to. */
    async function outcome(resp) {
        if ((resp.headers.get('content-type') || '').indexOf('application/json') !== -1) {
            var data = await resp.json();
            if (data.success || data.ok) return { ok: true, text: data.message || 'Saved' };
            return { ok: false, text: problem(/\s/.test(data.error || '') ? data.error : data.message || data.error) };
        }
        if (resp.status === 404) return { ok: false, text: 'Nothing was saved: the address behind this button was not found. Reload the page and try again.' };
        if (resp.status >= 400) return { ok: false, text: 'Request failed (status ' + resp.status + ')' };
        var params = new URL(resp.url, window.location.href).searchParams;
        if (params.has('error') && !params.has('success')) return { ok: false, text: problem(params.get('error')) };
        var word = params.get('success') || '';
        return { ok: true, text: WORDS[word] || (/\s/.test(word) ? word : 'Saved') };   // a whole sentence is shown as it is
    }

    var expected = new Map(), stale = false;   // stale: a list on this page is out of date
    function expect(form, done) { expected.set(form, done); }

    /** True when the page is being loaded again. */
    async function finish(text, reload, more) {
        stale = stale || reload;
        var open = window.cfUnsaved ? window.cfUnsaved.names() : [];
        if (more && more.later) return false;
        if (!stale || (open.length && !reload)) { say(text, 'success'); return false; }
        if (open.length) {
            var yes = await window.CFDialog.ask('Load the page again now?', 'Load it again', {
                text: text.replace(/\.$/, '') + '. The page shows it after it is loaded again. Not saved yet, and lost with that: ' + open.join(', ') + '.', keep: 'Stay here', danger: true,
            });
            if (!yes) return false;
        }
        try { window.sessionStorage.setItem(KEY, text); } catch { /* no storage: the page shows the change itself */ }
        if (window.cfUnsaved) window.cfUnsaved.leave();
        window.location.reload();
        return true;
    }

    async function onSubmit(e) {
        var form = e.target;
        var done = expected.get(form);
        expected.delete(form);
        if (e.defaultPrevented) {   // the form has its own handler, or the page found something wrong in it and did not let it go
            var own = !form.hasAttribute || form.hasAttribute('data-own-save');
            if (!own) form.dispatchEvent(new CustomEvent('cf:result', { bubbles: true, detail: { ok: false } }));
            if (done) done(own ? { own: true } : { ok: false, text: 'The page did not send it. Look at the message in that section.' });
            return;
        }
        if (!form || !form.getAttribute || String(form.getAttribute('method') || '').toUpperCase() !== 'POST') return;
        var files = form.getAttribute('enctype') === 'multipart/form-data';
        if (form.hasAttribute('data-no-ajax') || (files && !form.hasAttribute('data-ajax'))) return;
        e.preventDefault();

        var url = new URL(form.getAttribute('action') || '', window.location.href);
        var button = e.submitter || form.querySelector('button[type="submit"], input[type="submit"]');
        var label = button ? button.innerHTML : '', pressed = button ? String(button.textContent || '').trim() : '';
        var body = files ? new FormData(form) : new URLSearchParams(new FormData(form));
        if (e.submitter && e.submitter.name) body.append(e.submitter.name, e.submitter.value || '');
        if (button) {
            button.disabled = true;
            button.style.opacity = '0.6';
            button.textContent = /\/(delete|remove)/.test(url.pathname) ? 'Removing…' : 'Saving…';
        }

        var out;
        try {
            out = await outcome(await fetch(url.href, {
                method: 'POST', body: body, credentials: 'include', redirect: 'follow', headers: { 'X-Requested-With': 'XMLHttpRequest' },
            }));
        } catch (err) {
            out = { ok: false, text: 'Network error: ' + err.message };
        }

        var reload = out.ok && !!(files || CHANGES_LIST.test(url.pathname) || LIST_BUTTON.test(pressed) || form.closest('[role="dialog"], dialog, .cf-modal, .modal'));
        if (button) {   // before cf:result: the bar knows a form by the words on its button
            button.disabled = false;
            button.style.opacity = '';
            button.innerHTML = label;
        }
        form.dispatchEvent(new CustomEvent('cf:result', { bubbles: true, detail: out }));
        if (done) done({ ok: out.ok, text: out.text, reload: reload });
        else if (!out.ok) say(out.text, 'error');
        else if (await finish(out.text, reload) && button) button.disabled = true;   // the page is on its way
    }
    document.addEventListener('submit', onSubmit);   // bubbling: runs after a form's own handler

    window.cfForms = { expect: expect, finish: finish };

    // The message of a save that loaded the page again.
    var waiting = null;
    try { waiting = window.sessionStorage.getItem(KEY); window.sessionStorage.removeItem(KEY); } catch { /* no storage */ }
    if (waiting) say(waiting, 'success');
})();
