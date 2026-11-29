'use strict';
/*
 * Studio 0.2.24 (Wave H, gap #61): "AI tools (MCP)" in the Tools tab. Glues the local MCP server (mcp-server.js) to the settings,
 * the token and CertiFried.
 *
 *   createMcp({ config, logger, request, onChange, version, serverFactory? })
 *     apply()      start or stop the server to match settings.mcp ({ enabled: false, port: 43394, tools: {} })
 *     view()       what the window shows: switches, running, port, calls, the server's own allow list (never the token)
 *     ipc(handle)  mcp:settings { enabled?, port? } | mcp:tool { name, on } | mcp:token { regenerate? } → { token, port, command, json }
 *     close()
 *   request(method, params)  main.js passes engine.request; tool calls go to CertiFried as 'mcp.call' { tool, args } and
 *                            'mcp.tools' tells which tools the server allows (Studio Web, AI tools on my PC).
 *
 * Two locks: a tool runs only when Studio's switch for it is on (read tools default on, write tools off) and CertiFried allows it
 * for the channel. The token is a secret (config secrets, Windows secure storage), made on first enable, shown only when asked for.
 */
const { createMcpServer, generateMcpToken } = require('./mcp-server');
const { MCP_TOOLS, toolByName, toolOn } = require('./mcp-tools');

const DEFAULT_PORT = 43394;
const SERVER_MESSAGES = Object.freeze({
    not_connected: 'CertiFried Studio is not connected to CertiFried right now. Check Studio\'s Status tab.',
    not_supported: 'The CertiFried server does not offer AI tools yet. Try again after the next CertiFried update.',
    unknown_method: 'The CertiFried server does not offer AI tools yet. Try again after the next CertiFried update.',
    timeout: 'CertiFried did not answer in time. Try again.',
});

function createMcp({ config, logger = null, request = async () => { throw Object.assign(new Error('not_connected'), { code: 'not_connected' }); }, onChange = () => {}, version = '0.0.0', serverFactory = createMcpServer } = {}) {
    let server = null;
    let error = null;
    let allowed = null;      // the server's answer to 'mcp.tools' (null: not asked yet or not available)
    let allowedAt = 0;
    const settings = () => ({ enabled: false, port: DEFAULT_PORT, tools: {}, ...(config.get().mcp || {}) });
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(m, meta); } catch { /* ignore */ } };

    function listTools() {
        const s = settings();
        return MCP_TOOLS.map((t) => ({ ...t, on: toolOn(s, t.name) }));
    }

    async function refreshAllowed() {
        try {
            const r = await request('mcp.tools', {});
            allowed = r && typeof r === 'object' ? { enabled: !!r.enabled, tools: Array.isArray(r.tools) ? r.tools.filter((x) => toolByName(x?.name)).map((x) => ({ name: x.name, allowed: !!x.allowed })) : [] } : null;
        } catch { allowed = null; }
        allowedAt = Date.now();
        onChange();
        return allowed;
    }

    async function callTool(name, args) {
        const t = toolByName(name);
        if (!t) throw Object.assign(new Error(`There is no tool called ${String(name).slice(0, 40)}.`), { code: 'unknown_tool' });
        if (!toolOn(settings(), name)) {
            throw Object.assign(new Error(`${name} is switched off in CertiFried Studio. To allow it, open Studio, Tools, AI tools (MCP), and switch on "${name}".`), { code: 'tool_off' });
        }
        try {
            return await request('mcp.call', { tool: name, args });
        } catch (e) {
            const code = String(e?.code || 'failed');
            throw Object.assign(new Error(e?.serverMessage || SERVER_MESSAGES[code] || 'The tool failed. Try again.'), { code });
        }
    }

    async function apply() {
        if (server) { const s = server; server = null; await s.stop().catch(() => {}); }
        error = null;
        const s = settings();
        if (s.enabled) {
            if (!config.hasSecret('mcpToken')) config.setSecret('mcpToken', generateMcpToken());
            server = serverFactory({ logger, port: s.port, getToken: () => config.getSecret('mcpToken'), listTools, callTool, version });
            try {
                await server.start();
                log('info', 'AI tools (MCP) server on', { port: s.port });
                refreshAllowed().catch(() => {});
            } catch (e) {
                error = e.code === 'port_in_use' ? `Port ${s.port} is in use by another program. Pick another port.` : 'The AI tools server could not start.';
                log('warn', 'AI tools (MCP) server could not start', { code: e.code || null });
                server = null;
            }
        }
        onChange();
    }

    function connectInfo() {
        const port = settings().port;
        const token = config.getSecret('mcpToken');
        const url = `http://127.0.0.1:${port}/mcp`;
        return {
            token, port, url,
            command: `claude mcp add --transport http certifried ${url} --header "Authorization: Bearer ${token}"`,
            json: JSON.stringify({ mcpServers: { certifried: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2),
        };
    }

    function view() {
        const s = settings();
        const st = server ? server.status() : null;
        return {
            enabled: !!s.enabled, port: s.port, running: !!st?.running, calls: st?.calls || 0, lastCallAt: st?.lastCallAt || null, error,
            hasToken: config.hasSecret('mcpToken'),
            tools: MCP_TOOLS.map((t) => ({ name: t.name, write: t.write, description: t.description, on: toolOn(s, t.name),
                server: allowed ? (allowed.tools.find((x) => x.name === t.name)?.allowed ?? null) : null })),
            serverEnabled: allowed ? allowed.enabled : null, checkedAt: allowedAt || null,
        };
    }

    function ipc(handle) {
        handle('mcp:settings', async ({ enabled, port }) => {
            const patch = {};
            if (enabled !== undefined) patch.enabled = !!enabled;
            if (port !== undefined) {
                const p = Number(port);
                if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new Error('The port is a number from 1024 to 65535.');
                patch.port = p;
            }
            config.update({ mcp: patch });
            await apply();
            return {};
        });
        handle('mcp:tool', async ({ name, on }) => {
            if (!toolByName(name)) throw new Error('Unknown tool.');
            config.update({ mcp: { tools: { [name]: !!on } } });
            onChange();
            return {};
        });
        // The token is shown only when asked for (never in the pushed state). A new one locks out every AI app until it gets it.
        handle('mcp:token', async ({ regenerate }) => {
            if (regenerate || !config.hasSecret('mcpToken')) config.setSecret('mcpToken', generateMcpToken());
            return connectInfo();
        });
        handle('mcp:check', async () => ({ allowed: await refreshAllowed() }));
    }

    async function close() { if (server) { const s = server; server = null; await s.stop().catch(() => {}); } }

    return { apply, view, ipc, close, callTool, listTools, refreshAllowed };
}

module.exports = { createMcp, MCP_DEFAULT_PORT: DEFAULT_PORT };
