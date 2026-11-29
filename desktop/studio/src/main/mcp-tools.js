'use strict';
/*
 * Studio 0.2.24 (Wave H, gap #61): the AI tools the local MCP server offers. Same names and read/write split as the server's
 * core/stream-bot/mcp/tools.js (tests/wave-h-mcp.test.js on the server compares them). Each call goes to CertiFried as the
 * request 'mcp.call' { tool, args }; the server checks its own switches too.
 * Names use letters, numbers and _ only (some AI clients refuse dots).
 */
const platform = { type: 'string', enum: ['twitch', 'kick'], description: 'Only this platform (leave out for every linked Twitch and Kick channel).' };
const login = { type: 'string', description: 'The viewer\'s name on Twitch or Kick, without @.' };
const options = { type: 'object', description: 'Command options: replyStyle (plain | reply | mention | whisper), when (any | live | offline), expiresAt (ISO date), crowd ({ count, seconds }).' };

const MCP_TOOLS = Object.freeze([
    { name: 'commands_list', write: false, description: 'List the chat bot\'s custom commands on the streamer\'s Twitch and Kick channels.',
        inputSchema: { type: 'object', properties: { platform }, additionalProperties: false } },
    { name: 'commands_add', write: true, description: 'Add a custom chat command (it answers with the response text; {{username}} and other variables work).',
        inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'The command without !, such as discord.' }, response: { type: 'string' }, cooldown: { type: 'integer', minimum: 0, maximum: 3600 }, modOnly: { type: 'boolean' }, options, platform }, required: ['name', 'response'], additionalProperties: false } },
    { name: 'commands_edit', write: true, description: 'Change a custom chat command: its response, cooldown, who may use it, options, or switch it on or off.',
        inputSchema: { type: 'object', properties: { name: { type: 'string' }, response: { type: 'string' }, cooldown: { type: 'integer', minimum: 0, maximum: 3600 }, modOnly: { type: 'boolean' }, enabled: { type: 'boolean' }, options, platform }, required: ['name'], additionalProperties: false } },
    { name: 'commands_delete', write: true, description: 'Delete a custom chat command.',
        inputSchema: { type: 'object', properties: { name: { type: 'string' }, platform }, required: ['name'], additionalProperties: false } },
    { name: 'chat_send', write: true, description: 'Send a message to the streamer\'s Twitch and Kick chat (never YouTube).',
        inputSchema: { type: 'object', properties: { text: { type: 'string', maxLength: 480 }, platform }, required: ['text'], additionalProperties: false } },
    { name: 'viewers_lookup', write: false, description: 'Look up a viewer: first and last seen, watch time, messages, points and rank.',
        inputSchema: { type: 'object', properties: { login, platform }, required: ['login'], additionalProperties: false } },
    { name: 'points_get', write: false, description: 'Read a viewer\'s loyalty points.',
        inputSchema: { type: 'object', properties: { login, platform }, required: ['login'], additionalProperties: false } },
    { name: 'points_give', write: true, description: 'Give a viewer loyalty points (free channel points with no cash value; never YouTube viewers).',
        inputSchema: { type: 'object', properties: { login, amount: { type: 'integer', minimum: 1, maximum: 1000000 }, note: { type: 'string' }, platform }, required: ['login', 'amount'], additionalProperties: false } },
    { name: 'points_take', write: true, description: 'Take loyalty points from a viewer.',
        inputSchema: { type: 'object', properties: { login, amount: { type: 'integer', minimum: 1, maximum: 1000000 }, note: { type: 'string' }, platform }, required: ['login', 'amount'], additionalProperties: false } },
    { name: 'counters_get', write: false, description: 'Read the channel\'s counters and values (one by name, or all).',
        inputSchema: { type: 'object', properties: { name: { type: 'string' } }, additionalProperties: false } },
    { name: 'counters_set', write: true, description: 'Set a channel counter or value.',
        inputSchema: { type: 'object', properties: { name: { type: 'string' }, value: { type: 'string' } }, required: ['name', 'value'], additionalProperties: false } },
    { name: 'quotes_list', write: false, description: 'List the channel\'s quotes (optionally only those containing some text).',
        inputSchema: { type: 'object', properties: { search: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 200 } }, additionalProperties: false } },
    { name: 'quotes_add', write: true, description: 'Add a quote.',
        inputSchema: { type: 'object', properties: { text: { type: 'string' }, game: { type: 'string' }, saidBy: { type: 'string' } }, required: ['text'], additionalProperties: false } },
]);
const MCP_TOOL_NAMES = Object.freeze(MCP_TOOLS.map((t) => t.name));
const toolByName = (n) => MCP_TOOLS.find((t) => t.name === n) || null;

/** Is this tool switched on in Studio? Read tools default on, write tools off (settings.mcp.tools). */
function toolOn(settings, name) {
    const t = toolByName(name);
    if (!t) return false;
    const v = settings?.tools?.[name];
    return typeof v === 'boolean' ? v : !t.write;
}

module.exports = { MCP_TOOLS, MCP_TOOL_NAMES, toolByName, toolOn };
