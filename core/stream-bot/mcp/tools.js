/*
 * The AI tools CertiFried Studio offers to MCP clients on the streamer's PC (Wave H, gap #61). One list, shared in spirit with
 * desktop/studio/src/main/mcp-tools.js (tests/wave-h-mcp.test.js checks that both have the same names and read/write split).
 *
 * Names use letters, numbers and _ only: some AI clients refuse dots in tool names.
 * write: true tools change something; they are off by default, on the PC (Studio's Tools tab) and here (Studio Web).
 */
export const MCP_TOOLS = Object.freeze([
    { name: 'commands_list', write: false, area: 'commands', label: 'List chat commands' },
    { name: 'commands_add', write: true, area: 'commands', label: 'Add a chat command' },
    { name: 'commands_edit', write: true, area: 'commands', label: 'Change a chat command' },
    { name: 'commands_delete', write: true, area: 'commands', label: 'Delete a chat command' },
    { name: 'chat_send', write: true, area: 'chat', label: 'Send a chat message (Twitch and Kick)' },
    { name: 'viewers_lookup', write: false, area: 'viewers', label: 'Look up a viewer' },
    { name: 'points_get', write: false, area: 'points', label: 'Read a viewer\'s points' },
    { name: 'points_give', write: true, area: 'points', label: 'Give a viewer points' },
    { name: 'points_take', write: true, area: 'points', label: 'Take points from a viewer' },
    { name: 'counters_get', write: false, area: 'counters', label: 'Read counters' },
    { name: 'counters_set', write: true, area: 'counters', label: 'Set a counter' },
    { name: 'quotes_list', write: false, area: 'quotes', label: 'List quotes' },
    { name: 'quotes_add', write: true, area: 'quotes', label: 'Add a quote' },
]);
export const MCP_TOOL_NAMES = Object.freeze(MCP_TOOLS.map((t) => t.name));
export const MCP_WRITE_TOOLS = Object.freeze(MCP_TOOLS.filter((t) => t.write).map((t) => t.name));
export const toolByName = (n) => MCP_TOOLS.find((t) => t.name === n) || null;

/** The `mcp` profile settings: { enabled: false, write: { <write tool>: false } } (pure). */
export function mcpSettingsOf(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const write = {};
    for (const n of MCP_WRITE_TOOLS) write[n] = r.write?.[n] === true;
    return { enabled: r.enabled === true, write };
}

/** A Studio Web save: only known keys, booleans only. */
export function cleanMcpSettings(input, current = {}) {
    const cur = mcpSettingsOf(current);
    const i = input && typeof input === 'object' ? input : {};
    const next = { enabled: i.enabled === undefined ? cur.enabled : i.enabled === true, write: { ...cur.write } };
    if (i.write && typeof i.write === 'object') {
        for (const [k, v] of Object.entries(i.write)) {
            if (!MCP_WRITE_TOOLS.includes(k)) return { ok: false, error: `Unknown tool ${String(k).slice(0, 40)}.` };
            next.write[k] = v === true;
        }
    }
    return { ok: true, value: next };
}

export default { MCP_TOOLS, MCP_TOOL_NAMES, MCP_WRITE_TOOLS, toolByName, mcpSettingsOf, cleanMcpSettings };
