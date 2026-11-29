'use strict';
/*
 * Studio 0.2.24 (Wave H, gap #61): the "AI tools (MCP)" card in the Tools tab. Draws from the pushed state (S.mcp from mcp.js
 * view(); never the token) and talks to the main process only through window.studio (mcp:settings, mcp:tool, mcp:token,
 * mcp:check). The token is fetched only when the person asks to see or copy it. Text is always set with textContent.
 */
(function () {
    const api = window.studio;
    const $ = (id) => document.getElementById(id);
    if (!$('mcp-card')) return;
    let M = null;

    function setMsg(text, kind) { const m = $('mcp-msg'); m.textContent = text || ''; m.className = `msg${kind ? ` ${kind}` : ''}`; }
    async function call(channel, payload) {
        const r = await api.call(channel, payload);
        if (!r || !r.ok) throw new Error((r && r.error) || 'Something went wrong');
        return r;
    }
    const info = (regenerate) => call('mcp:token', { regenerate: !!regenerate });

    $('mcp-enabled').addEventListener('change', async (e) => {
        try {
            await call('mcp:settings', { enabled: e.target.checked });
            setMsg(e.target.checked ? 'On. Copy the command or the JSON into your AI app.' : 'Off. AI apps cannot reach CertiFried through Studio.', 'ok');
        } catch (err) { e.target.checked = !e.target.checked; setMsg(err.message, 'bad'); }
    });
    $('mcp-port').addEventListener('change', async (e) => {
        try { await call('mcp:settings', { port: Number(e.target.value) }); setMsg('Port saved. Update the address in your AI app.', 'ok'); } catch (err) { setMsg(err.message, 'bad'); }
    });
    $('mcp-show').addEventListener('click', async () => {
        const t = $('mcp-token');
        if (t.type === 'text') { t.type = 'password'; t.value = ''; $('mcp-show').textContent = 'Show token'; return; }
        try { t.value = (await info(false)).token; t.type = 'text'; $('mcp-show').textContent = 'Hide token'; } catch (err) { setMsg(err.message, 'bad'); }
    });
    $('mcp-copy-cmd').addEventListener('click', async () => {
        try { await call('app:copy', { text: (await info(false)).command }); setMsg('Copied. Paste it into a terminal where Claude Code is installed.', 'ok'); } catch (err) { setMsg(err.message, 'bad'); }
    });
    $('mcp-copy-json').addEventListener('click', async () => {
        try { await call('app:copy', { text: (await info(false)).json }); setMsg('Copied. Add it to your AI app\'s MCP settings.', 'ok'); } catch (err) { setMsg(err.message, 'bad'); }
    });
    $('mcp-regen').addEventListener('click', async () => {
        try {
            const r = await info(true);
            if ($('mcp-token').type === 'text') $('mcp-token').value = r.token;
            setMsg('New token made. AI apps need the new one before they can connect again.', 'ok');
        } catch (err) { setMsg(err.message, 'bad'); }
    });
    $('mcp-check').addEventListener('click', async () => {
        try { const r = await call('mcp:check'); setMsg(r.allowed ? 'CertiFried answered.' : 'CertiFried did not answer. Is Studio connected?', r.allowed ? 'ok' : 'bad'); } catch (err) { setMsg(err.message, 'bad'); }
    });

    function cell(text) { const td = document.createElement('td'); td.textContent = text; return td; }
    function drawTools() {
        const rows = M.tools.map((t) => {
            const tr = document.createElement('tr');
            tr.append(cell(t.name), cell(t.description), cell(t.write ? 'Yes' : 'No'));
            const td = document.createElement('td');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = !!t.on;
            box.disabled = !M.enabled;
            box.setAttribute('aria-label', `${t.name} on`);
            box.addEventListener('change', async () => {
                try { await call('mcp:tool', { name: t.name, on: box.checked }); setMsg(`${t.name} is ${box.checked ? 'on' : 'off'} in Studio.`, 'ok'); } catch (err) { box.checked = !box.checked; setMsg(err.message, 'bad'); }
            });
            td.append(box);
            if (t.server === false) td.append(document.createTextNode(' (CertiFried: not allowed)'));
            tr.append(td);
            return tr;
        });
        $('mcp-tools').tBodies[0].replaceChildren(...rows);
    }

    window.addEventListener('studio:state', (e) => {
        M = e.detail && e.detail.mcp;
        if (!M) return;
        if (document.activeElement !== $('mcp-enabled')) $('mcp-enabled').checked = !!M.enabled;
        if (document.activeElement !== $('mcp-port')) $('mcp-port').value = M.port;
        const p = $('mcp-pill');
        p.textContent = !M.enabled ? 'Off' : M.error ? 'Not running' : M.running ? 'On' : 'Starting';
        p.className = `pill${M.enabled && M.running && !M.error ? ' ok' : M.enabled && M.error ? ' bad' : ''}`;
        if (M.error) setMsg(M.error, 'bad');
        $('mcp-url').textContent = M.enabled ? `http://127.0.0.1:${M.port}/mcp` : '-';
        $('mcp-server').textContent = M.serverEnabled == null ? 'Not checked yet' : M.serverEnabled ? 'Yes (Studio Web, AI tools on my PC)' : 'No: switch it on in Studio Web, AI tools on my PC';
        $('mcp-calls').textContent = String(M.calls || 0);
        for (const id of ['mcp-show', 'mcp-copy-cmd', 'mcp-copy-json', 'mcp-regen', 'mcp-check']) $(id).disabled = !M.enabled;
        drawTools();
    });
})();
