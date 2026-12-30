/*
 * Keyword replies (auto-responders) of the chat bot on one channel: the form, the list and the phrase lists of
 * views/partials/channel-bot/responders.ejs, on the Kick channel page (commands-body.ejs) and on Studio Web > Commands.
 *
 *   ChannelLists.responders() → { open(base) }   base: the channel's API, such as /kick/api/channel/<id>; open again for another channel
 *   ChannelLists.editForm(prefix, firstField, reset), listRow(…), emptyRow(text)   the form above a list and its rows (the Kick page's timers)
 *
 * Needs /js/kick-dashboard.js (window.KickDash) before it. What people typed only goes in as text.
 */
(function () {
    'use strict';
    var K = window.KickDash;
    var $ = function (id) { return document.getElementById(id); };

    // The form above a list adds a row, or changes the one whose Edit was pressed (`row`).
    function editForm(prefix, firstField, reset) {
        var add = $(prefix + '-add'), cancel = $(prefix + '-cancel'), addText = add.textContent;
        var f = { row: null };
        f.stop = function () { f.row = null; add.textContent = addText; cancel.hidden = true; reset(); };
        f.start = function (row) {
            f.row = row; add.textContent = 'Save changes'; cancel.hidden = false;
            $(firstField).focus(); $(firstField).scrollIntoView({ block: 'center' });
        };
        cancel.addEventListener('click', f.stop);
        return f;
    }

    // A list row: main text nodes + an on/off switch + Edit + Delete.
    function listRow(mainNodes, enabled, onToggle, onEdit, onDelete, label) {
        var row = K.el('div', 'cf-list-item');
        var main = K.el('div', 'cf-list-main');
        mainNodes.forEach(function (n) { main.appendChild(n); });
        var actions = K.el('div', 'cf-list-actions');
        var sw = document.createElement('input');
        sw.type = 'checkbox'; sw.className = 'cf-switch'; sw.setAttribute('role', 'switch'); sw.checked = !!enabled;
        sw.setAttribute('aria-label', label);
        sw.addEventListener('change', async function () {
            sw.disabled = true;
            try { await onToggle(sw.checked); } catch (e) { sw.checked = !sw.checked; CFDialog.say(e.message || 'Could not change it.', 'error'); }
            finally { sw.disabled = false; }
        });
        var edit = K.el('button', 'btn btn-secondary btn-sm', 'Edit'); edit.type = 'button';
        edit.addEventListener('click', onEdit);
        var del = K.el('button', 'btn btn-danger btn-sm', 'Delete'); del.type = 'button';
        del.addEventListener('click', async function () {
            if (!await CFDialog.ask('Delete this?', 'Delete it')) return;
            del.disabled = true;
            try { await onDelete(); } catch (e) { CFDialog.say(e.message || 'It was not deleted. Try again.', 'error'); del.disabled = false; }
        });
        actions.append(sw, edit, del);
        row.append(main, actions);
        return row;
    }
    function emptyRow(text) { var r = K.el('div', 'cf-list-item'); r.appendChild(K.el('span', 'muted', text)); return r; }

    function responders() {
        var base = null;
        var MATCH = { contains: 'Contains', exact: 'Exact message', starts: 'Starts with', word: 'Whole word', groups: 'Phrase group' };
        function phrases(v) { return String(v || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean); }
        function ruleFromForm() { return { all: phrases($('ar-all').value), any: phrases($('ar-any').value), none: phrases($('ar-none').value) }; }
        function syncMatch() {
            var groups = $('ar-match').value === 'groups';
            $('ar-group-fields').hidden = !groups;
            $('ar-trigger-note').textContent = groups ? '(a name for this group)' : '';
        }
        $('ar-match').addEventListener('change', syncMatch);
        syncMatch();
        function ruleText(rule) {
            if (!rule) return '';
            var parts = [];
            if (rule.all && rule.all.length) parts.push('all of: ' + rule.all.join(', '));
            if (rule.any && rule.any.length) parts.push('any of: ' + rule.any.join(', '));
            if (rule.none && rule.none.length) parts.push('not: ' + rule.none.join(', '));
            return parts.join(' · ');
        }

        var arForm = editForm('ar', 'ar-trigger', function () {
            ['ar-trigger', 'ar-resp', 'ar-all', 'ar-any', 'ar-none'].forEach(function (id) { $(id).value = ''; });
            $('ar-cd').value = '10'; $('ar-match').value = 'contains'; syncMatch();
        });
        function editResponder(r) {
            var rule = r.rule || {};
            $('ar-trigger').value = r.trigger_text || ''; $('ar-match').value = r.match_type; $('ar-resp').value = r.response || ''; $('ar-cd').value = r.cooldown || 0;
            ['all', 'any', 'none'].forEach(function (k) { $('ar-' + k).value = (rule[k] || []).join(', '); });
            syncMatch();
            arForm.start(r);
            K.status($('ar-msg'), 'Editing "' + r.trigger_text + '".');
        }
        async function loadResponders() {
            var list = $('ar-list');
            try {
                var at = base, j = await K.get(at + '/responders');
                if (at !== base) return;   // another channel was opened meanwhile
                var rows = j.responders || [];
                if (j.phraseLists && document.activeElement !== $('ar-lists')) {
                    $('ar-lists').value = Object.keys(j.phraseLists).map(function (n) { return n + ': ' + j.phraseLists[n].join(', '); }).join('\n');
                }
                $('ar-count').textContent = '(' + rows.length + ')';
                list.replaceChildren();
                if (!rows.length) { list.appendChild(emptyRow('No keyword replies yet. Add one above.')); return; }
                rows.forEach(function (r) {
                    var head = K.el('div');
                    head.append(K.el('strong', null, r.trigger_text), ' ', K.el('span', 'pill off', MATCH[r.match_type] || r.match_type));
                    var resp = String(r.response || '');
                    var nodes = [head];
                    if (r.rule) nodes.push(K.el('div', 'muted', ruleText(r.rule)));
                    nodes.push(K.el('div', 'muted', resp.length > 120 ? resp.slice(0, 120) + '…' : resp),
                        K.el('div', 'muted', 'Used ' + (r.use_count || 0) + ' times · ' + (r.cooldown || 0) + 's cooldown' + (r.last_match ? ' · last fired on ' + r.last_match : '')));
                    list.appendChild(listRow(nodes, r.is_enabled !== 0, function (on) {
                        return K.put(base + '/responders/' + r.id, { trigger_text: r.trigger_text, match_type: r.match_type, response: r.response, cooldown: r.cooldown, is_enabled: on, rule: r.rule || {} }).then(function () { r.is_enabled = on ? 1 : 0; });
                    }, function () { editResponder(r); }, async function () {
                        await K.del(base + '/responders/' + r.id, {});
                        if (arForm.row && arForm.row.id === r.id) arForm.stop();
                        await loadResponders();
                    }, 'Turn the "' + r.trigger_text + '" reply on or off'));
                });
            } catch (e) { list.replaceChildren(emptyRow(e.message || 'The keyword replies could not be loaded.')); }
        }
        $('ar-add').addEventListener('click', async function (e) {
            var btn = e.currentTarget, out = $('ar-msg');
            var cur = arForm.row;
            var body = { trigger_text: $('ar-trigger').value, match_type: $('ar-match').value, response: $('ar-resp').value, cooldown: $('ar-cd').value, rule: ruleFromForm() };
            btn.disabled = true; K.status(out, cur ? 'Saving…' : 'Adding…');
            try {
                if (cur) { body.is_enabled = cur.is_enabled !== 0; await K.put(base + '/responders/' + cur.id, body); } else await K.post(base + '/responders', body);
                arForm.stop();
                K.status(out, cur ? 'Saved.' : 'Added.', 'ok');
                await loadResponders();
            } catch (err) { K.status(out, err.message || (cur ? 'Save failed.' : 'Add failed.'), 'bad'); }
            finally { btn.disabled = false; }
        });

        $('ar-lists-save').addEventListener('click', async function (e) {
            var btn = e.currentTarget, out = $('ar-lists-msg');
            btn.disabled = true; K.status(out, 'Saving…');
            try { await K.put(base + '/phrase-lists', { lists: $('ar-lists').value }); K.status(out, 'Saved. The bot uses them within a minute.', 'ok'); }
            catch (err) { K.status(out, err.message || 'Save failed.', 'bad'); }
            finally { btn.disabled = false; }
        });

        return { open: function (at) { base = at; arForm.stop(); K.status($('ar-msg'), ''); $('ar-lists').value = ''; return loadResponders(); } };
    }

    window.ChannelLists = { editForm: editForm, listRow: listRow, emptyRow: emptyRow, responders: responders };
})();
