'use strict';
/*
 * Studio 0.2.22: the Games tab (game servers, RetroArch, BizHawk, the game connector). Draws from the state app.js receives
 * (the 'studio:state' event, S.games from games/index.js view()) and talks to the main process only through window.studio.
 * Text from the main process is always set with textContent. Passwords are only ever sent to the main process, which keeps them
 * in Windows' secure storage; they are never shown again.
 */
(function () {
    const api = window.studio;
    const $ = (id) => document.getElementById(id);
    if (!$('tab-games')) return;
    let G = null;
    let editingId = null;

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

    function renderServers() {
        const list = G.servers || [];
        const label = (k) => (G.games.find((x) => x.key === k) || {}).label || k;
        $('gs-table').tBodies[0].replaceChildren(...list.map((s) => el('tr', null,
            el('td', { text: s.name }), el('td', { text: label(s.game) }), el('td', { text: `${s.host}:${s.port}` }), el('td', { text: s.hasPassword ? 'Saved' : 'Not saved' }),
            el('td', { class: 'right' },
                el('button', { class: 'btn small', type: 'button', text: 'Edit', onclick: () => edit(s) }), ' ',
                el('button', { class: 'btn small danger', type: 'button', text: 'Remove', onclick: () => call('games:removeServer', { id: s.id }).catch((e) => setMsg('gs-msg', e.message, 'bad')) })))));
        $('gs-table').hidden = !list.length;
        $('gs-empty').hidden = !!list.length;
        pill('gs-pill', list.length > 0, list.length ? `${list.length} saved` : 'None');
        const sel = $('gs-test-server');
        const cur = sel.value;
        sel.replaceChildren(...list.map((s) => el('option', { value: s.id, text: s.name })));
        if (list.some((s) => s.id === cur)) sel.value = cur;
        if (G.lastTest && G.lastTest.text && document.activeElement !== $('gs-test-command')) setMsg('gs-msg', G.lastTest.text, /^Failed/.test(G.lastTest.text) ? 'bad' : 'ok');
    }
    function fillGames() {
        if ($('gs-game').options.length) return;
        $('gs-game').replaceChildren(...G.games.map((g) => el('option', { value: g.key, text: g.label })));
        $('gs-game').addEventListener('change', () => { if (!editingId) $('gs-port').value = (G.games.find((x) => x.key === $('gs-game').value) || {}).port || ''; });
        $('gs-port').value = G.games[0].port;
    }
    function edit(s) {
        editingId = s.id;
        $('gs-name').value = s.name; $('gs-game').value = s.game; $('gs-host').value = s.host; $('gs-port').value = s.port; $('gs-password').value = '';
        $('gs-password').placeholder = s.hasPassword ? 'unchanged' : 'not saved yet';
        $('gs-name').focus();
    }
    $('gs-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
            await call('games:saveServer', { server: { id: editingId || undefined, name: $('gs-name').value, game: $('gs-game').value, host: $('gs-host').value || '127.0.0.1', port: Number($('gs-port').value) }, password: $('gs-password').value });
            $('gs-password').value = '';
            editingId = null;
            $('gs-form').reset();
            setMsg('gs-msg', 'Saved.', 'ok');
        } catch (err) { setMsg('gs-msg', err.message, 'bad'); }
    });
    $('gs-test').addEventListener('submit', async (e) => {
        e.preventDefault();
        setMsg('gs-msg', 'Sending…');
        try { const r = await call('games:test', { id: $('gs-test-server').value, command: $('gs-test-command').value }); setMsg('gs-msg', r.text, /^Failed/.test(r.text) ? 'bad' : 'ok'); } catch (err) { setMsg('gs-msg', err.message, 'bad'); }
    });

    function renderEmulators() {
        const ra = G.retroarch;
        pill('ra-pill', ra.enabled, ra.enabled ? 'On' : 'Off');
        if (document.activeElement !== $('ra-enabled')) $('ra-enabled').checked = ra.enabled;
        if (document.activeElement !== $('ra-port')) $('ra-port').value = ra.port;
        const bh = G.bizhawk;
        pill('bh-pill', bh.connected, !bh.enabled ? 'Off' : bh.connected ? 'Connected' : bh.error ? 'Problem' : 'Waiting for BizHawk');
        if (document.activeElement !== $('bh-enabled')) $('bh-enabled').checked = bh.enabled;
        if (document.activeElement !== $('bh-port')) $('bh-port').value = bh.port;
        if (bh.error) setMsg('bh-msg', bh.error, 'bad');
        const gc = G.connector;
        const ready = (gc.mods || []).filter((m) => m.ready);
        pill('gc-pill', ready.length > 0, !gc.enabled ? 'Off' : ready.length ? `${ready.length} connected` : gc.error ? 'Problem' : 'Waiting');
        if (document.activeElement !== $('gc-enabled')) $('gc-enabled').checked = gc.enabled;
        for (const [id, v] of [['gc-mode', gc.mode], ['gc-port', gc.port], ['gc-login', gc.login]]) if (document.activeElement !== $(id)) $(id).value = v;
        $('gc-password').placeholder = gc.hasPassword ? 'unchanged' : 'none';
        $('gc-mods').textContent = (gc.mods || []).map((m) => `${m.game}${m.state ? ` (${m.state})` : ''}${m.ready ? '' : ', logging in'}`).join(', ') || 'None';
        $('gc-recent').textContent = (gc.recent || []).slice(0, 3).map((r) => r.line).join(' · ') || '-';
        if (gc.error) setMsg('gc-msg', gc.error, 'bad');
    }
    async function save(part, id, msg) {
        try { await call('games:settings', part); setMsg(msg, 'Saved.', 'ok'); } catch (err) { setMsg(msg, err.message, 'bad'); }
    }
    $('ra-enabled').addEventListener('change', () => save({ retroarch: { enabled: $('ra-enabled').checked, port: Number($('ra-port').value) || 55355 } }, 'ra-enabled', 'ra-msg'));
    $('ra-port').addEventListener('change', () => save({ retroarch: { enabled: $('ra-enabled').checked, port: Number($('ra-port').value) || 55355 } }, 'ra-port', 'ra-msg'));
    $('bh-enabled').addEventListener('change', () => save({ bizhawk: { enabled: $('bh-enabled').checked, port: Number($('bh-port').value) || 43390 } }, 'bh-enabled', 'bh-msg'));
    $('bh-port').addEventListener('change', () => save({ bizhawk: { enabled: $('bh-enabled').checked, port: Number($('bh-port').value) || 43390 } }, 'bh-port', 'bh-msg'));
    $('bh-script').addEventListener('click', async () => { try { const r = await call('games:showScript'); setMsg('bh-msg', r.path ? `The script: ${r.path}` : 'The script was not found.', r.path ? 'ok' : 'bad'); } catch (err) { setMsg('bh-msg', err.message, 'bad'); } });
    const saveConnector = () => {
        const pw = $('gc-password').value;
        const part = { connector: { enabled: $('gc-enabled').checked, mode: $('gc-mode').value, port: Number($('gc-port').value) || 43384, login: $('gc-login').value, ...(pw ? { password: pw } : {}) } };
        $('gc-password').value = '';
        return save(part, 'gc-enabled', 'gc-msg');
    };
    $('gc-enabled').addEventListener('change', saveConnector);
    $('gc-save').addEventListener('click', saveConnector);

    window.addEventListener('studio:state', (e) => {
        G = e.detail && e.detail.games;
        if (!G) return;
        fillGames();
        renderServers();
        renderEmulators();
    });
})();
