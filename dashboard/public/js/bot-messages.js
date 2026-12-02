/*
 * Messages page (partials/manage/bot-messages.ejs): find a message the bot posted and edit its text and embeds.
 *
 *   Recorded list   server-rendered rows; their Edit buttons carry data-bm-channel / data-bm-message
 *   By channel      GET  /manage/:guild/bot-messages/channel/:channel[?before=]   the bot's own recent messages there
 *   By link         GET  /manage/:guild/bot-messages/find?link=                    one message from a pasted link
 *   Editor          GET  .../message/:channel/:message, then POST .../edit { content, embeds }
 *
 * Everything is built with createElement and textContent: nothing from Discord or from the server's messages is parsed as
 * markup. The preview is the shared one (/js/cf-msgpreview.js). The server holds the real limits; the counters here
 * only show them early.
 */
(function () {
    'use strict';
    var page = document.getElementById('bmPage');
    if (!page) return;

    var GUILD = page.getAttribute('data-guild') || '';
    var BOT_NAME = page.getAttribute('data-bot-name') || 'Bot';
    var BOT_AVATAR = page.getAttribute('data-bot-avatar') || '';
    var BASE = '/manage/' + encodeURIComponent(GUILD) + '/bot-messages/';
    var LIM = { content: 2000, embeds: 10, title: 256, description: 4096, fields: 25, fieldName: 256, fieldValue: 1024, footer: 2048, author: 256, total: 6000, url: 2048 };

    function el(tag, cls, text) {
        var n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined && text !== null) n.textContent = String(text);
        return n;
    }
    function attr(n, name, value) { n.setAttribute(name, value); return n; }
    function on(n, ev, fn) { n.addEventListener(ev, fn); return n; }

    /* ---------------------------------------------------------------------------------------- names for the preview */
    var channelNames = {};
    Array.prototype.forEach.call(page.querySelectorAll('[data-bm-name-channel]'), function (o) { channelNames[o.getAttribute('data-bm-name-channel')] = o.getAttribute('data-name') || ''; });
    var roleNames = {};
    Array.prototype.forEach.call(page.querySelectorAll('[data-bm-name-role]'), function (o) { roleNames[o.getAttribute('data-bm-name-role')] = { name: o.getAttribute('data-name') || '', color: o.getAttribute('data-color') || null }; });
    var previewCtx = { channels: channelNames, roles: roleNames };

    function when(iso) {
        if (!iso) return '';
        var d = new Date(iso);
        return isNaN(d.getTime()) ? '' : d.toLocaleString();
    }

    function getJson(url) {
        return fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } }).then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (d) {
                if (!res.ok || d.ok === false) { var e = new Error(d.error || ('Request failed (' + res.status + ')')); e.data = d; throw e; }
                return d;
            });
        });
    }

    /* ---------------------------------------------------------------------------------------- finder tabs */
    var tabs = Array.prototype.slice.call(page.querySelectorAll('[data-bm-tab]'));
    var panels = Array.prototype.slice.call(page.querySelectorAll('[data-bm-panel]'));
    function showTab(name) {
        tabs.forEach(function (t) { var on_ = t.getAttribute('data-bm-tab') === name; t.setAttribute('aria-selected', on_ ? 'true' : 'false'); t.tabIndex = on_ ? 0 : -1; });
        panels.forEach(function (p) { p.hidden = p.getAttribute('data-bm-panel') !== name; });
    }
    tabs.forEach(function (t, i) {
        on(t, 'click', function () { showTab(t.getAttribute('data-bm-tab')); });
        on(t, 'keydown', function (e) {
            var next = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : null;
            if (next === null) return;
            var target = tabs[(next + tabs.length) % tabs.length];
            showTab(target.getAttribute('data-bm-tab'));
            target.focus();
            e.preventDefault();
        });
    });
    if (tabs.length) showTab(page.getAttribute('data-bm-start') || 'recorded');

    /* ---------------------------------------------------------------------------------------- result rows */
    function pill(text, tone) { return el('span', 'cf-pill' + (tone ? ' is-' + tone : ''), text); }

    /** One row for a message found by channel or link (the recorded list is rendered by the page itself). */
    function messageRow(item) {
        var row = el('div', 'cf-list-item cf-list-item--multi');
        row.setAttribute('data-bm-channel', item.channelId);
        row.setAttribute('data-bm-message', item.id);
        row.setAttribute('data-bm-search', String(item.preview || '').toLowerCase());
        var main = el('div', 'cf-list-main');
        var title = el('div', 'cf-list-title');
        title.appendChild(el('span', 'bm-preview', item.preview || 'No text'));
        if (item.embedCount) title.appendChild(document.createTextNode(' ')), title.appendChild(pill(item.embedCount === 1 ? '1 embed' : item.embedCount + ' embeds'));
        if (item.attachmentCount) title.appendChild(document.createTextNode(' ')), title.appendChild(pill('Attachment'));
        if (item.componentCount) title.appendChild(document.createTextNode(' ')), title.appendChild(pill('Buttons'));
        if (item.editedAt) title.appendChild(document.createTextNode(' ')), title.appendChild(pill('Edited', 'info'));
        lockPills(title, item.lock);
        main.appendChild(title);
        var meta = el('div', 'cf-list-meta');
        var ch = channelNames[item.channelId];
        meta.appendChild(document.createTextNode((ch ? '#' + ch : 'Another channel') + (item.createdAt ? ' · ' + when(item.createdAt) : '')));
        main.appendChild(meta);
        if (item.lock) main.appendChild(lockNote(item.lock));
        row.appendChild(main);
        var actions = el('div', 'cf-list-actions');
        var open = el('a', 'btn btn-sm btn-secondary', 'Open in Discord');
        open.href = item.url; open.target = '_blank'; open.rel = 'noopener';
        actions.appendChild(open);
        if (item.editable) {
            var b = el('button', 'btn btn-sm btn-primary bm-edit-btn', 'Edit');
            b.type = 'button';
            b.setAttribute('data-bm-channel', item.channelId);
            b.setAttribute('data-bm-message', item.id);
            actions.appendChild(b);
        }
        row.appendChild(actions);
        return row;
    }

    function lockPills(parent, lock) {
        if (!lock) return;
        parent.appendChild(document.createTextNode(' '));
        if (lock.kind === 'advisory') parent.appendChild(pill(lock.label, 'info'));
        else parent.appendChild(pill('Read-only', 'warn'));
    }

    /** The reason, with a link to the page that controls the message. */
    function lockNote(lock) {
        var p = el('p', 'bm-lock');
        var lead = lock.kind === 'advisory' ? lock.label + '. ' : (lock.label + ': ');
        p.appendChild(document.createTextNode(lead + lock.how));
        if (lock.page) {
            p.appendChild(document.createTextNode(' '));
            var a = el('a', null, 'Open ' + (lock.pageTitle || 'its page'));
            a.href = '/manage/' + encodeURIComponent(GUILD) + '?page=' + encodeURIComponent(lock.page);
            p.appendChild(a);
        }
        return p;
    }

    /* ---------------------------------------------------------------------------------------- by channel */
    var chSelect = document.getElementById('bmChannel');
    var chList = document.getElementById('bmChannelList');
    var chStatus = document.getElementById('bmChannelStatus');
    var chMore = document.getElementById('bmChannelMore');
    var chFilter = document.getElementById('bmChannelFilter');
    var chNext = null, chCurrent = '', chLooked = 0, chShown = 0;

    function chSay(text, bad) { if (chStatus) { chStatus.textContent = text || ''; chStatus.classList.toggle('is-bad', !!bad); } }

    function loadChannel(more) {
        if (!chSelect || !chSelect.value) { chSay('Choose a channel first.', true); return; }
        if (!more) { chList.replaceChildren(); chNext = null; chLooked = 0; chShown = 0; chCurrent = chSelect.value; }
        chMore.hidden = true;
        chSay('Looking through the channel...');
        var url = BASE + 'channel/' + encodeURIComponent(chCurrent) + (more && chNext ? '?before=' + encodeURIComponent(chNext) : '');
        getJson(url).then(function (d) {
            (d.items || []).forEach(function (it) { chList.appendChild(messageRow(it)); });
            chShown += (d.items || []).length; chLooked += d.looked || 0; chNext = d.next || null;
            chMore.hidden = !chNext;
            applyChannelFilter();
            if (!chShown) chSay(chNext ? 'None of the newest ' + chLooked + ' messages are from the bot. Load older messages to keep looking.' : 'The bot has not posted in this channel (looked through ' + chLooked + ' messages).');
            else chSay(chShown + (chShown === 1 ? ' message' : ' messages') + ' from the bot in the ' + chLooked + ' newest' + (chNext ? '. Older messages are available.' : '.'));
        }).catch(function (err) { chSay(err.message, true); });
    }
    function applyChannelFilter() {
        if (!chFilter || !chList) return;
        var q = chFilter.value.trim().toLowerCase();
        Array.prototype.forEach.call(chList.children, function (r) { r.hidden = !!q && (r.getAttribute('data-bm-search') || '').indexOf(q) === -1; });
    }
    if (chSelect) {
        on(document.getElementById('bmChannelLoad'), 'click', function () { loadChannel(false); });
        on(chSelect, 'change', function () { if (chSelect.value) loadChannel(false); });
        on(document.getElementById('bmChannelMoreBtn'), 'click', function () { loadChannel(true); });
        if (chFilter) on(chFilter, 'input', applyChannelFilter);
    }

    /* ---------------------------------------------------------------------------------------- by link */
    var linkInput = document.getElementById('bmLink');
    var linkResult = document.getElementById('bmLinkResult');
    var linkStatus = document.getElementById('bmLinkStatus');
    function findLink() {
        var v = linkInput.value.trim();
        linkResult.replaceChildren();
        if (!v) { linkStatus.textContent = 'Paste a message link first.'; linkStatus.classList.add('is-bad'); return; }
        linkStatus.classList.remove('is-bad');
        linkStatus.textContent = 'Looking it up...';
        getJson(BASE + 'find?link=' + encodeURIComponent(v)).then(function (d) {
            linkStatus.textContent = '';
            linkResult.appendChild(messageRow(d.view));
        }).catch(function (err) { linkStatus.textContent = err.message; linkStatus.classList.add('is-bad'); });
    }
    if (linkInput) {
        on(document.getElementById('bmLinkFind'), 'click', findLink);
        on(linkInput, 'keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); findLink(); } });
    }

    /* ---------------------------------------------------------------------------------------- recorded list search */
    // (the recorded list searches on the server so it covers every page; this only narrows the rows on screen)

    /* ---------------------------------------------------------------------------------------- editor model */
    var modal = document.getElementById('bmEditModal');
    var body = document.getElementById('bmEditBody');
    var status = document.getElementById('bmEditStatus');
    var saveBtn = document.getElementById('bmEditSave');
    var titleEl = document.getElementById('bmEditTitle');
    var state = null;
    var opener = null;
    var rowOf = null;

    function fromApiEmbed(e) {
        e = e || {};
        var color = typeof e.color === 'number' ? '#' + ('000000' + e.color.toString(16)).slice(-6) : '';
        var url = function (v) { return typeof v === 'string' ? v : (v && v.url) || ''; };
        return {
            title: e.title || '', url: e.url || '', description: e.description || '', color: color,
            timestamp: e.timestamp || '',
            authorName: (e.author && e.author.name) || '', authorUrl: (e.author && e.author.url) || '', authorIcon: (e.author && e.author.icon_url) || '',
            footerText: (e.footer && e.footer.text) || '', footerIcon: (e.footer && e.footer.icon_url) || '',
            thumbnail: url(e.thumbnail), image: url(e.image),
            fields: (e.fields || []).map(function (f) { return { name: f.name || '', value: f.value || '', inline: !!f.inline }; }),
        };
    }
    function blankEmbed() { return fromApiEmbed({}); }
    function toApiEmbed(m) {
        var o = {};
        if (m.title) o.title = m.title;
        if (m.description) o.description = m.description;
        if (m.url) o.url = m.url;
        if (m.color) o.color = m.color;
        if (m.timestamp) o.timestamp = m.timestamp;
        if (m.authorName || m.authorUrl || m.authorIcon) o.author = { name: m.authorName, url: m.authorUrl || undefined, icon_url: m.authorIcon || undefined };
        if (m.footerText || m.footerIcon) o.footer = { text: m.footerText, icon_url: m.footerIcon || undefined };
        if (m.thumbnail) o.thumbnail = { url: m.thumbnail };
        if (m.image) o.image = { url: m.image };
        var fields = m.fields.filter(function (f) { return f.name || f.value; });
        if (fields.length) o.fields = fields.map(function (f) { return { name: f.name, value: f.value, inline: !!f.inline }; });
        return o;
    }
    function embedChars(m) {
        var n = m.title.length + m.description.length + m.footerText.length + m.authorName.length;
        m.fields.forEach(function (f) { n += f.name.length + f.value.length; });
        return n;
    }
    function totalChars() { return state.embeds.reduce(function (n, m) { return n + embedChars(m); }, 0); }
    function isBlank(m) { return !m.title && !m.description && !m.footerText && !m.authorName && !m.image && !m.thumbnail && !m.fields.some(function (f) { return f.name || f.value; }); }

    function toPreviewEmbed(m) {
        var media = function (v) { return /^attachment:\/\//i.test(v) ? { placeholder: v.replace(/^attachment:\/\//i, '') } : (v || null); };
        return {
            color: m.color || null,
            author: m.authorName ? { name: m.authorName, iconUrl: m.authorIcon } : null,
            title: m.title, url: m.url, description: m.description,
            fields: m.fields.map(function (f) { return { name: f.name, value: f.value, inline: f.inline }; }),
            thumbnail: media(m.thumbnail), image: media(m.image),
            footer: m.footerText ? { text: m.footerText } : null,
            timestamp: !!m.timestamp,
        };
    }

    var pvBox = null, contentCount = null, totalCount = null, problem = null, addBtn = null;

    function refresh() {
        if (!state || !pvBox) return;
        if (window.CFMsgPreview) {
            window.CFMsgPreview.render(pvBox, {
                username: BOT_NAME, avatarUrl: BOT_AVATAR,
                content: state.content,
                embeds: state.embeds.map(toPreviewEmbed),
                attachments: state.attachments.map(function (a) { return { placeholder: a.name }; }),
                emptyText: 'Nothing left in this message yet.',
                note: state.keeps.components ? 'The buttons or menu on this message stay as they are.' : null,
            }, previewCtx);
        }
        contentCount.textContent = state.content.length + ' / ' + LIM.content;
        contentCount.classList.toggle('is-over', state.content.length > LIM.content);
        var total = totalChars();
        totalCount.textContent = 'Embed text: ' + total + ' / ' + LIM.total + ' characters across all embeds';
        totalCount.classList.toggle('is-over', total > LIM.total);
        addBtn.disabled = state.embeds.length >= LIM.embeds;
        var issues = [];
        if (state.content.length > LIM.content) issues.push('The message text is over ' + LIM.content + ' characters.');
        if (total > LIM.total) issues.push('The embed text is over ' + LIM.total + ' characters in total.');
        var empty = !state.content.trim() && !state.embeds.some(function (m) { return !isBlank(m) || m.image || m.thumbnail; }) && !state.keeps.attachments && !state.keeps.components;
        if (empty) issues.push('A message needs some text, an embed or an attachment.');
        problem.textContent = issues.join(' ');
        problem.hidden = !issues.length;
        saveBtn.disabled = !!issues.length || state.saving;
    }

    /* ---------------------------------------------------------------------------------------- editor form pieces */
    var uid = 0;
    function field(labelText, control, opts) {
        opts = opts || {};
        var id = 'bmf' + (++uid);
        var wrap = el('div', 'cf-field' + (opts.wide ? ' cf-field-wide' : ''));
        var label = el('label', null, labelText);
        label.setAttribute('for', id);
        (opts.target || control).id = id;
        wrap.appendChild(label);
        wrap.appendChild(control);
        if (opts.hint) wrap.appendChild(el('span', 'cf-field-hint', opts.hint));
        return wrap;
    }
    function input(model, key, o) {
        o = o || {};
        var i = el('input', 'form-control');
        i.type = 'text';
        if (o.max) i.maxLength = o.max;
        if (o.url) { i.inputMode = 'url'; i.placeholder = 'https://'; }
        i.value = model[key] || '';
        on(i, 'input', function () { model[key] = i.value; refresh(); if (o.after) o.after(); });
        return i;
    }
    function textarea(model, key, rows, max) {
        var t = el('textarea', 'form-control');
        t.rows = rows; if (max) t.maxLength = max;
        t.value = model[key] || '';
        on(t, 'input', function () { model[key] = t.value; refresh(); });
        return t;
    }

    function embedCard(index) {
        var m = state.embeds[index];
        var card = el('details', 'bm-embed');
        card.open = true;
        var sum = el('summary', 'bm-embed-sum');
        var sumText = el('span', 'bm-embed-name');
        var setSum = function () { sumText.textContent = 'Embed ' + (index + 1) + (m.title ? ': ' + (m.title.length > 40 ? m.title.slice(0, 39) + '…' : m.title) : ''); };
        setSum();
        sum.appendChild(sumText);
        var rm = el('button', 'btn btn-sm btn-secondary', 'Remove');
        rm.type = 'button';
        on(rm, 'click', function (e) { e.preventDefault(); state.embeds.splice(index, 1); buildEmbeds(); refresh(); });
        sum.appendChild(rm);
        card.appendChild(sum);

        var grid = el('div', 'cf-fields bm-embed-grid');
        grid.appendChild(field('Title', input(m, 'title', { max: LIM.title, after: setSum })));
        grid.appendChild(field('Title link', input(m, 'url', { max: LIM.url, url: true })));
        grid.appendChild(field('Description', textarea(m, 'description', 5, LIM.description), { wide: true, hint: 'Discord formatting works: **bold**, *italic*, ~~strikethrough~~, `code`, [links](url) and headings with #.' }));

        // colour: a picker plus a way to have none
        var colourWrap = el('div', 'bm-colour');
        var picker = el('input', 'form-control bm-colour-pick'); picker.type = 'color'; picker.value = m.color || '#5865f2';
        var none = el('input'); none.type = 'checkbox'; none.checked = !m.color;
        var noneLabel = el('label', 'bm-check'); noneLabel.appendChild(none); noneLabel.appendChild(document.createTextNode(' No colour'));
        on(picker, 'input', function () { m.color = picker.value; none.checked = false; refresh(); });
        on(none, 'change', function () { m.color = none.checked ? '' : picker.value; refresh(); });
        colourWrap.appendChild(picker); colourWrap.appendChild(noneLabel);
        grid.appendChild(field('Colour', colourWrap, { target: picker }));

        grid.appendChild(field('Thumbnail link', input(m, 'thumbnail', { max: LIM.url, url: true })));
        grid.appendChild(field('Image link', input(m, 'image', { max: LIM.url, url: true })));
        grid.appendChild(field('Author name', input(m, 'authorName', { max: LIM.author })));
        grid.appendChild(field('Author link', input(m, 'authorUrl', { max: LIM.url, url: true })));
        grid.appendChild(field('Author icon link', input(m, 'authorIcon', { max: LIM.url, url: true })));
        grid.appendChild(field('Footer text', input(m, 'footerText', { max: LIM.footer })));
        grid.appendChild(field('Footer icon link', input(m, 'footerIcon', { max: LIM.url, url: true })));

        var ts = el('input'); ts.type = 'checkbox'; ts.checked = !!m.timestamp;
        on(ts, 'change', function () { m.timestamp = ts.checked ? (m.timestamp || new Date().toISOString()) : ''; refresh(); });
        var tsLabel = el('label', 'bm-check'); tsLabel.appendChild(ts); tsLabel.appendChild(document.createTextNode(' Show a timestamp'));
        var tsWrap = el('div', 'cf-field'); tsWrap.appendChild(tsLabel);
        grid.appendChild(tsWrap);
        card.appendChild(grid);

        // fields
        var fieldsBox = el('div', 'bm-fields');
        var buildFields = function () {
            fieldsBox.replaceChildren();
            m.fields.forEach(function (f, fi) {
                var row = el('div', 'bm-field-row');
                row.appendChild(field('Field ' + (fi + 1) + ' name', input(f, 'name', { max: LIM.fieldName })));
                row.appendChild(field('Field ' + (fi + 1) + ' value', textarea(f, 'value', 2, LIM.fieldValue)));
                var inl = el('input'); inl.type = 'checkbox'; inl.checked = !!f.inline;
                on(inl, 'change', function () { f.inline = inl.checked; refresh(); });
                var inlLabel = el('label', 'bm-check'); inlLabel.appendChild(inl); inlLabel.appendChild(document.createTextNode(' Show beside the next field'));
                var del = el('button', 'btn btn-sm btn-secondary', 'Remove field'); del.type = 'button';
                on(del, 'click', function () { m.fields.splice(fi, 1); buildFields(); refresh(); });
                var tools = el('div', 'bm-field-tools'); tools.appendChild(inlLabel); tools.appendChild(del);
                row.appendChild(tools);
                fieldsBox.appendChild(row);
            });
            var add = el('button', 'btn btn-sm btn-secondary', 'Add a field'); add.type = 'button';
            add.disabled = m.fields.length >= LIM.fields;
            on(add, 'click', function () { m.fields.push({ name: '', value: '', inline: false }); buildFields(); refresh(); });
            fieldsBox.appendChild(add);
        };
        buildFields();
        card.appendChild(fieldsBox);
        return card;
    }
    function buildEmbeds() {
        var host = document.getElementById('bmEmbeds');
        host.replaceChildren();
        state.embeds.forEach(function (_m, i) { host.appendChild(embedCard(i)); });
    }

    /* ---------------------------------------------------------------------------------------- open / close / save */
    function setStatus(text, bad) { status.textContent = text || ''; status.classList.toggle('is-bad', !!bad); }

    function close() {
        modal.hidden = true;
        state = null;
        if (opener && document.contains(opener)) opener.focus();
    }
    Array.prototype.forEach.call(document.querySelectorAll('[data-bm-close]'), function (b) { on(b, 'click', close); });
    on(modal, 'click', function (e) { if (e.target === modal) close(); });
    on(document, 'keydown', function (e) { if (e.key === 'Escape' && !modal.hidden) close(); });

    function scaffold() {
        body.replaceChildren();
        var layout = el('div', 'bm-layout');
        var left = el('div', 'bm-edit');

        var note = el('p', 'bm-note'); note.id = 'bmEditNote'; note.hidden = true; left.appendChild(note);
        var lockBox = el('div', 'cf-notice is-warn'); lockBox.id = 'bmEditLock'; lockBox.hidden = true; lockBox.setAttribute('role', 'note'); left.appendChild(lockBox);

        var ta = el('textarea', 'form-control'); ta.rows = 6; ta.maxLength = LIM.content * 2;
        ta.value = state.content;
        on(ta, 'input', function () { state.content = ta.value; refresh(); });
        left.appendChild(field('Message text', ta, { wide: true }));
        contentCount = el('span', 'bm-count'); contentCount.setAttribute('aria-live', 'polite');
        left.appendChild(contentCount);

        var embedsHead = el('h3', 'bm-sub', 'Embeds');
        left.appendChild(embedsHead);
        var host = el('div', 'bm-embeds'); host.id = 'bmEmbeds'; left.appendChild(host);
        addBtn = el('button', 'btn btn-sm btn-secondary', 'Add an embed'); addBtn.type = 'button';
        on(addBtn, 'click', function () { if (state.embeds.length >= LIM.embeds) return; state.embeds.push(blankEmbed()); buildEmbeds(); refresh(); });
        left.appendChild(addBtn);
        totalCount = el('p', 'bm-count'); totalCount.setAttribute('aria-live', 'polite'); left.appendChild(totalCount);
        problem = el('p', 'cf-field-error'); problem.setAttribute('role', 'alert'); problem.hidden = true; left.appendChild(problem);

        var keeps = [];
        if (state.keeps.attachments) keeps.push(state.keeps.attachments === 1 ? '1 attachment' : state.keeps.attachments + ' attachments');
        if (state.keeps.components) keeps.push('its buttons or menu');
        if (state.keeps.otherEmbeds) keeps.push('link previews Discord adds itself');
        if (keeps.length) left.appendChild(el('p', 'bm-note', 'Stays as it is: ' + keeps.join(', ') + '.'));
        left.appendChild(el('p', 'bm-note', 'Mentions in the text do not notify anyone when the message is edited.'));

        var right = el('div', 'bm-preview-wrap');
        right.appendChild(el('h3', 'bm-sub', 'Preview'));
        pvBox = el('div', 'bm-preview'); pvBox.setAttribute('aria-live', 'polite');
        right.appendChild(pvBox);
        right.appendChild(el('p', 'bm-note', 'An approximation of how Discord will draw it.'));

        layout.appendChild(left); layout.appendChild(right);
        body.appendChild(layout);
        buildEmbeds();
    }

    function openEditor(button) {
        var channelId = button.getAttribute('data-bm-channel');
        var messageId = button.getAttribute('data-bm-message');
        if (!channelId || !messageId) return;
        opener = button;
        rowOf = button.closest('.cf-list-item');
        titleEl.textContent = 'Edit message';
        body.replaceChildren(el('p', 'bm-note', 'Loading the message...'));
        saveBtn.disabled = true;
        setStatus('');
        modal.hidden = false;
        getJson(BASE + 'message/' + encodeURIComponent(channelId) + '/' + encodeURIComponent(messageId)).then(function (d) {
            var v = d.view;
            state = {
                channelId: channelId, messageId: messageId,
                content: v.content || '',
                embeds: (v.embeds || []).map(fromApiEmbed),
                attachments: v.attachments || [],
                keeps: v.keeps || { attachments: 0, components: 0, otherEmbeds: 0 },
                saving: false,
            };
            scaffold();
            var lockBox = document.getElementById('bmEditLock');
            if (v.lock && !v.editable) {
                lockBox.hidden = false;
                lockBox.replaceChildren(lockNote(v.lock));
                Array.prototype.forEach.call(body.querySelectorAll('input, textarea, button'), function (c) { c.disabled = true; });
                refresh();
                saveBtn.disabled = true;
                setStatus('Read-only.');
                return;
            }
            if (v.lock && v.lock.kind === 'advisory') { lockBox.hidden = false; lockBox.classList.remove('is-warn'); lockBox.classList.add('is-info'); lockBox.replaceChildren(lockNote(v.lock)); }
            refresh();
            var first = body.querySelector('textarea');
            if (first) first.focus();
        }).catch(function (err) {
            body.replaceChildren(el('p', 'cf-field-error', err.message));
            setStatus('');
        });
    }

    function save() {
        if (!state || state.saving || saveBtn.disabled) return;
        state.saving = true; saveBtn.disabled = true;
        setStatus('Saving...');
        var payload = { content: state.content, embeds: state.embeds.filter(function (m) { return !isBlank(m) || m.image || m.thumbnail; }).map(toApiEmbed) };
        fetch(BASE + 'message/' + encodeURIComponent(state.channelId) + '/' + encodeURIComponent(state.messageId) + '/edit', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(payload),
        }).then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (d) { return { res: res, d: d }; });
        }).then(function (r) {
            if (!r.res.ok || !r.d.ok) {
                var msg = r.d.errors && r.d.errors.length > 1 ? r.d.errors.join(' ') : (r.d.error || ('Request failed (' + r.res.status + ')'));
                throw new Error(msg);
            }
            var row = rowOf;
            var preview = state.content.trim() ? state.content.trim() : (state.embeds[0] && (state.embeds[0].title || state.embeds[0].description)) || '';
            setStatus('Saved.');
            markEdited(row, preview);
            window.setTimeout(close, 500);
        }).catch(function (err) {
            setStatus('Could not save: ' + err.message, true);
            if (state) { state.saving = false; refresh(); }
        });
    }
    on(saveBtn, 'click', save);

    /** Show the row as edited without reloading the list. */
    function markEdited(row, preview) {
        if (!row) return;
        var title = row.querySelector('.cf-list-title');
        if (title && !title.querySelector('.bm-edited')) {
            var p = pill('Edited just now', 'info'); p.classList.add('bm-edited');
            title.appendChild(document.createTextNode(' ')); title.appendChild(p);
        }
        var pv = row.querySelector('.bm-preview');
        if (pv && preview) { pv.textContent = preview.length > 140 ? preview.slice(0, 139) + '…' : preview; row.setAttribute('data-bm-search', pv.textContent.toLowerCase()); }
    }

    // One listener for every Edit button: the recorded list's, and the rows built above.
    on(page, 'click', function (e) {
        var b = e.target.closest && e.target.closest('.bm-edit-btn');
        if (b && page.contains(b)) openEditor(b);
    });
})();
