'use strict';
/*
 * Studio 0.2.23: the Tools tab (questions, apps, printers and serial devices, reading text, captions, translation, local pages,
 * Loupedeck). Draws from the state app.js receives (the 'studio:state' event, S.tools from tools.js view()) and talks to the
 * main process only through window.studio. Text from the main process is always set with textContent.
 */
(function () {
    const api = window.studio;
    const $ = (id) => document.getElementById(id);
    if (!$('tab-tools')) return;
    let T = null;
    let models = null;

    function el(tag, attrs, ...children) {
        const n = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (v == null || v === false) continue;
            if (k === 'class') n.className = v;
            else if (k === 'text') n.textContent = v;
            else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
            else n.setAttribute(k, v === true ? '' : v);
        }
        for (const c of children) if (c != null) n.append(c);
        return n;
    }
    function setMsg(id, text, kind) { const m = $(id); m.textContent = text || ''; m.className = `msg${kind ? ` ${kind}` : ''}`; }
    async function call(channel, payload) {
        const r = await api.call(channel, payload);
        if (!r || !r.ok) throw new Error((r && r.error) || 'Something went wrong');
        return r;
    }
    const pill = (id, on, text) => { const p = $(id); p.textContent = text; p.className = `pill${on ? ' ok' : ''}`; };
    const setChecked = (id, v) => { if (document.activeElement !== $(id)) $(id).checked = !!v; };
    const setValue = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v == null ? '' : String(v); };
    async function save(part, msg) { try { await call('tools:settings', part); setMsg(msg, 'Saved.', 'ok'); } catch (err) { setMsg(msg, err.message, 'bad'); } }

    $('tl-prompts').addEventListener('change', () => save({ prompts: $('tl-prompts').checked }, 'tl-prompt-msg'));
    $('tl-prompt-test').addEventListener('click', async () => { setMsg('tl-prompt-msg', 'Waiting for your answer…'); try { const r = await call('tools:promptTest'); setMsg('tl-prompt-msg', r.text, 'ok'); } catch (err) { setMsg('tl-prompt-msg', err.message, 'bad'); } });
    $('tl-apps').addEventListener('change', () => save({ apps: $('tl-apps').checked }, 'tl-apps-msg'));
    $('tl-ocr').addEventListener('change', () => save({ ocr: $('tl-ocr').checked }, 'tl-ocr-msg'));
    $('tl-ld').addEventListener('change', () => save({ loupedeck: $('tl-ld').checked }, 'tl-ld-msg'));
    $('tl-ld-install').addEventListener('click', () => call('tools:installLoupedeck').then(() => setMsg('tl-ld-msg', 'Opened the plugin: finish in the Logi Plugin Service window.', 'ok'), (err) => setMsg('tl-ld-msg', err.message, 'bad')));
    $('tl-port').addEventListener('change', () => save({ localPort: Number($('tl-port').value) }, 'tl-pages-msg'));

    // ── privacy guard (0.2.30) ── the words are fetched only when the editor opens, and cleared from it when it closes.
    const lines = (v) => String(v || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const pgSave = (part) => save({ privacy: part }, 'tl-pg-msg');
    function closeWords() { $('tl-pg-words').value = ''; $('tl-pg-words-wrap').hidden = true; $('tl-pg-edit').hidden = false; }
    $('tl-pg').addEventListener('change', () => pgSave({ enabled: $('tl-pg').checked }));
    $('tl-pg-sources').addEventListener('change', () => pgSave({ sources: lines($('tl-pg-sources').value) }));
    $('tl-pg-every').addEventListener('change', () => pgSave({ everySec: Number($('tl-pg-every').value) }));
    $('tl-pg-edit').addEventListener('click', async () => {
        try {
            const r = await call('tools:privacyWords');
            $('tl-pg-words').value = (r.words || []).join('\n');
            $('tl-pg-words-wrap').hidden = false;
            $('tl-pg-edit').hidden = true;
            $('tl-pg-words').focus();
        } catch (err) { setMsg('tl-pg-msg', err.message, 'bad'); }
    });
    $('tl-pg-save').addEventListener('click', async () => {
        try { await call('tools:settings', { privacy: { words: lines($('tl-pg-words').value) } }); closeWords(); setMsg('tl-pg-msg', 'Saved.', 'ok'); } catch (err) { setMsg('tl-pg-msg', err.message, 'bad'); }
    });
    $('tl-pg-close').addEventListener('click', closeWords);
    function renderPrivacy(P) {
        if (!P) return;
        setChecked('tl-pg', P.enabled);
        const hiddenN = (P.hidden || []).length;
        pill('tl-pg-pill', P.enabled && P.live && !hiddenN, !P.enabled ? 'Off' : hiddenN ? 'Hiding a source' : P.live ? 'Watching' : 'On, waiting for a stream');
        if (hiddenN) $('tl-pg-pill').className = 'pill bad';
        if (document.activeElement !== $('tl-pg-sources')) $('tl-pg-sources').value = (P.sources || []).join('\n');
        setValue('tl-pg-every', P.everySec);
        $('tl-pg-count').textContent = `${P.wordCount} private word${P.wordCount === 1 ? '' : 's'} saved.${P.checks ? ` ${P.checks} check${P.checks === 1 ? '' : 's'} so far.` : ''}`;
        const sources = [...new Set((P.hidden || []).map((h) => h.source))];
        $('tl-pg-hidden').textContent = sources.length ? `Hidden right now: ${sources.join(', ')} (${hiddenN} scene item${hiddenN === 1 ? '' : 's'}). It shows again after 3 clean checks in a row.` : '';
        $('tl-pg-hidden').hidden = !sources.length;
        if (P.enabled && P.error) setMsg('tl-pg-msg', P.error, 'bad');
    }

    // ── printers and serial devices ──
    function kindFields() {
        const k = $('tl-pr-kind').value;
        const net = k === 'escpos_tcp';
        $('tl-pr-host-f').hidden = !net; $('tl-pr-port-f').hidden = !net;
        $('tl-pr-com-f').hidden = net; $('tl-pr-baud-f').hidden = net;
        $('tl-pr-width-f').hidden = k === 'serial';
    }
    $('tl-pr-kind').addEventListener('change', kindFields);
    kindFields();
    $('tl-pr-enabled').addEventListener('change', () => save({ printersEnabled: $('tl-pr-enabled').checked }, 'tl-pr-msg'));
    $('tl-pr-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const kind = $('tl-pr-kind').value;
        const device = { name: $('tl-pr-name').value, kind, host: $('tl-pr-host').value, port: $('tl-pr-port').value, com: $('tl-pr-com').value, baud: Number($('tl-pr-baud').value), width: Number($('tl-pr-width').value) };
        try { await call('tools:saveDevice', { device }); $('tl-pr-form').reset(); kindFields(); setMsg('tl-pr-msg', 'Saved.', 'ok'); } catch (err) { setMsg('tl-pr-msg', err.message, 'bad'); }
    });
    const KIND = { escpos_tcp: 'Receipt printer (network)', escpos_serial: 'Receipt printer (COM)', serial: 'Serial device' };
    function renderDevices() {
        const list = T.printers.devices || [];
        $('tl-pr-table').tBodies[0].replaceChildren(...list.map((d) => el('tr', null,
            el('td', { text: d.name }), el('td', { text: KIND[d.kind] || d.kind }), el('td', { text: d.kind === 'escpos_tcp' ? `${d.host}:${d.port}` : `${d.com}, ${d.baud}` }),
            el('td', { class: 'right' },
                el('button', { class: 'btn small', type: 'button', text: 'Test', onclick: () => call('tools:testDevice', { id: d.id }).then((r) => setMsg('tl-pr-msg', r.text, 'ok'), (err) => setMsg('tl-pr-msg', err.message, 'bad')) }), ' ',
                el('button', { class: 'btn small danger', type: 'button', text: 'Remove', onclick: () => call('tools:removeDevice', { id: d.id }).catch((err) => setMsg('tl-pr-msg', err.message, 'bad')) })))));
        $('tl-pr-table').hidden = !list.length;
        $('tl-pr-empty').hidden = !!list.length;
    }

    // ── captions ──
    const capSave = (part) => save({ captions: part }, 'tl-cap-msg');
    $('tl-cap').addEventListener('change', () => capSave({ enabled: $('tl-cap').checked }));
    $('tl-cap-size').addEventListener('change', () => capSave({ size: Number($('tl-cap-size').value) }));
    $('tl-cap-color').addEventListener('change', () => capSave({ color: $('tl-cap-color').value }));
    $('tl-cap-bg').addEventListener('change', () => capSave({ background: Number($('tl-cap-bg').value) }));
    $('tl-cap-align').addEventListener('change', () => capSave({ align: $('tl-cap-align').value }));
    $('tl-cap-copy').addEventListener('click', () => call('app:copy', { text: T.pages.urls.captions }).then(() => setMsg('tl-cap-msg', 'Copied.', 'ok')));

    // ── translation ──
    const trSave = (part) => save({ translate: part }, 'tl-tr-msg');
    $('tl-tr').addEventListener('change', () => trSave({ enabled: $('tl-tr').checked, model: $('tl-tr-model').value }));
    $('tl-tr-model').addEventListener('change', () => trSave({ model: $('tl-tr-model').value }));
    $('tl-tr-target').addEventListener('change', () => trSave({ target: $('tl-tr-target').value }));
    $('tl-tr-port').addEventListener('change', () => trSave({ port: $('tl-tr-port').value }));
    $('tl-tr-check').addEventListener('click', async () => {
        setMsg('tl-tr-msg', 'Asking Ollama…');
        const r = await api.call('tools:ollama');
        if (r && r.ok && Array.isArray(r.models)) { models = r.models; renderModels(); setMsg('tl-tr-msg', models.length ? `Ollama has ${models.length} model${models.length === 1 ? '' : 's'}.` : 'Ollama is running but has no models yet (ollama pull qwen2.5:7b).', models.length ? 'ok' : 'bad'); } else setMsg('tl-tr-msg', (r && r.error) || 'Ollama is not running on this PC.', 'bad');
    });
    function renderModels() {
        const cur = T ? T.translate.model : '';
        const list = [...new Set([...(models || []), ...(cur ? [cur] : [])])];
        if (document.activeElement === $('tl-tr-model')) return;
        $('tl-tr-model').replaceChildren(...(list.length ? list.map((m) => el('option', { value: m, text: m })) : [el('option', { value: '', text: 'Check Ollama first' })]));
        if (cur) $('tl-tr-model').value = cur;
    }

    window.addEventListener('studio:state', (e) => {
        T = e.detail && e.detail.tools;
        if (!T) return;
        setChecked('tl-prompts', T.prompts); pill('tl-prompt-pill', T.prompts, T.prompts ? 'On' : 'Off');
        setChecked('tl-apps', T.apps); pill('tl-apps-pill', T.apps, T.apps ? 'On' : 'Off');
        setChecked('tl-ocr', T.ocr); pill('tl-ocr-pill', T.ocr, T.ocr ? 'On' : 'Off');
        setChecked('tl-pr-enabled', T.printers.enabled); pill('tl-pr-pill', T.printers.enabled, T.printers.enabled ? `${(T.printers.devices || []).length} saved` : 'Off');
        renderDevices();
        const c = T.captions;
        setChecked('tl-cap', c.enabled);
        pill('tl-cap-pill', c.state === 'on', !c.enabled ? 'Off' : c.state === 'on' ? 'Listening' : c.state === 'starting' ? 'Starting' : c.state === 'error' ? 'Problem' : c.state === 'unavailable' ? 'Not available' : 'Off');
        if (c.enabled && c.error) setMsg('tl-cap-msg', c.error, 'bad');
        setValue('tl-cap-size', c.size); setValue('tl-cap-color', c.color); setValue('tl-cap-bg', c.background); setValue('tl-cap-align', c.align);
        $('tl-cap-url').textContent = T.pages.urls.captions;
        $('tl-cap-recent').textContent = (c.recent || []).join(' · ') || '-';
        const tr = T.translate;
        setChecked('tl-tr', tr.enabled); pill('tl-tr-pill', tr.running, tr.enabled ? (tr.running ? 'On' : 'Pick a model') : 'Off');
        setValue('tl-tr-target', tr.target); setValue('tl-tr-port', tr.port);
        renderModels();
        $('tl-tr-url').textContent = T.pages.urls.chat;
        $('tl-tr-table').tBodies[0].replaceChildren(...(tr.recent || []).slice().reverse().map((l) => el('tr', null, el('td', { text: l.user }), el('td', { text: l.text }), el('td', { text: l.translated }))));
        $('tl-tr-table').hidden = !(tr.recent || []).length;
        setValue('tl-port', T.localPort);
        pill('tl-pages-pill', T.pages.running, T.pages.running ? `On, ${T.pages.pages} open` : 'Off');
        if (T.pages.error) setMsg('tl-pages-msg', T.pages.error, 'bad');
        setChecked('tl-ld', T.loupedeck); pill('tl-ld-pill', T.loupedeck, T.loupedeck ? 'On' : 'Off');
        $('tl-ld-file').textContent = T.loupedeckFile || '-';
        renderPrivacy(T.privacy);
    });
})();
