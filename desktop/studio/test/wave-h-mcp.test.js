'use strict';
/*
 * Studio 0.2.24 (Wave H, gap #61): the local MCP server (mcp-server.js), its tools (mcp-tools.js) and the Tools tab glue (mcp.js).
 * Real HTTP on 127.0.0.1 with port 0; CertiFried is a fake request function. Nothing leaves this PC.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createMcpServer, generateMcpToken } = require('../src/main/mcp-server');
const { MCP_TOOLS, toolOn } = require('../src/main/mcp-tools');
const { createMcp } = require('../src/main/mcp');

function post(port, body, headers = {}, { method = 'POST', path = '/mcp', host } = {}) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
        const h = { 'Content-Type': 'application/json', Host: host || `127.0.0.1:${port}`, ...headers };
        for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
        const req = http.request({ host: '127.0.0.1', port, path, method, headers: h }, (res) => {
            let t = '';
            res.on('data', (c) => { t += c; });
            res.on('end', () => { let j = null; try { j = t ? JSON.parse(t) : null; } catch { j = null; } resolve({ status: res.statusCode, headers: res.headers, body: j, text: t }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

function captureLogger() {
    const lines = [];
    const rec = (lvl) => (m, meta) => lines.push(`${lvl} ${m} ${meta ? JSON.stringify(meta) : ''}`);
    return { lines, logger: { info: rec('info'), warn: rec('warn'), error: rec('error'), debug: rec('debug') } };
}

async function started(opts = {}) {
    const token = generateMcpToken();
    const cap = captureLogger();
    const calls = [];
    const s = createMcpServer({
        logger: cap.logger, port: 0, getToken: () => token, version: '0.2.24',
        listTools: () => MCP_TOOLS.map((t) => ({ ...t, on: !t.write })),
        callTool: opts.callTool || (async (name, args) => { calls.push({ name, args }); if (name === 'points_give') throw Object.assign(new Error('points_give is switched off in CertiFried Studio.'), { code: 'tool_off' }); return { ok: true, name }; }),
    });
    const { port } = await s.start();
    return { s, port, token, cap, calls, auth: { Authorization: `Bearer ${token}` } };
}

test('refuses to bind anywhere but 127.0.0.1, and binds there', async () => {
    assert.throws(() => createMcpServer({ host: '0.0.0.0', port: 0 }), /127\.0\.0\.1/);
    assert.throws(() => createMcpServer({ host: '::', port: 0 }), /127\.0\.0\.1/);
    assert.throws(() => createMcpServer({ host: 'localhost', port: 0 }), /127\.0\.0\.1/);
    const { s } = await started();
    assert.equal(s.address().address, '127.0.0.1');
    await s.stop();
});

test('Host and Origin guard (DNS rebinding, browsers)', async () => {
    const { s, port, auth } = await started();
    const init = { jsonrpc: '2.0', id: 1, method: 'ping' };
    assert.equal((await post(port, init, auth, { host: 'evil.example:' + port })).status, 403);
    assert.equal((await post(port, init, auth, { host: `127.0.0.1:${port + 1}` })).status, 403);
    assert.equal((await post(port, init, { ...auth, Origin: 'https://evil.example' })).status, 403);
    assert.equal((await post(port, init, { ...auth, Origin: 'null' })).status, 403);
    assert.equal((await post(port, init, auth, { host: `localhost:${port}` })).status, 200);
    assert.equal((await post(port, init, auth)).status, 200);
    await s.stop();
});

test('missing or wrong token: 401 with WWW-Authenticate; lockout after 10 failures; the token is never logged', async () => {
    const { s, port, token, cap, auth } = await started();
    const init = { jsonrpc: '2.0', id: 1, method: 'ping' };
    const none = await post(port, init, {});
    assert.equal(none.status, 401);
    assert.match(none.headers['www-authenticate'], /Bearer/);
    assert.equal((await post(port, init, { Authorization: 'Bearer mcp_wrong' })).status, 401);
    assert.equal((await post(port, init, { Authorization: token })).status, 401);   // no "Bearer "
    for (let i = 0; i < 9; i++) await post(port, init, { Authorization: 'Bearer nope' });
    assert.equal((await post(port, init, auth)).status, 429);   // locked out, even with the right token
    assert.ok(!cap.lines.join('\n').includes(token), 'the token never reaches the log');
    assert.ok(!cap.lines.join('\n').includes('mcp_wrong'));
    await s.stop();
});

test('JSON-RPC: initialize, notifications, ping, tools/list, tools/call, errors', async () => {
    const { s, port, auth, calls, token, cap } = await started();
    const init = await post(port, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }, auth);
    assert.equal(init.status, 200);
    assert.equal(init.body.jsonrpc, '2.0');
    assert.equal(init.body.id, 1);
    assert.equal(init.body.result.protocolVersion, '2025-03-26');
    assert.deepEqual(init.body.result.capabilities, { tools: { listChanged: false } });
    assert.equal(init.body.result.serverInfo.name, 'certifried-studio');
    const newer = await post(port, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } }, auth);
    assert.equal(newer.body.result.protocolVersion, '2025-06-18');
    const note = await post(port, { jsonrpc: '2.0', method: 'notifications/initialized' }, auth);
    assert.equal(note.status, 202);
    assert.equal(note.text, '');
    assert.deepEqual((await post(port, { jsonrpc: '2.0', id: 3, method: 'ping' }, auth)).body.result, {});
    const list = await post(port, { jsonrpc: '2.0', id: 4, method: 'tools/list' }, auth);
    assert.equal(list.body.result.tools.length, MCP_TOOLS.length);
    for (const t of list.body.result.tools) {
        assert.match(t.name, /^[a-z_]{1,64}$/);
        assert.equal(t.inputSchema.type, 'object');
        assert.equal(typeof t.annotations.readOnlyHint, 'boolean');
    }
    const give = list.body.result.tools.find((t) => t.name === 'points_give');
    assert.match(give.description, /Switched off in CertiFried Studio/);
    const ok = await post(port, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'commands_list', arguments: { platform: 'twitch' } } }, auth);
    assert.equal(ok.body.result.isError, false);
    assert.deepEqual(ok.body.result.structuredContent, { ok: true, name: 'commands_list' });
    assert.equal(ok.body.result.content[0].type, 'text');
    assert.deepEqual(calls, [{ name: 'commands_list', args: { platform: 'twitch' } }]);
    const off = await post(port, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'points_give', arguments: {} } }, auth);
    assert.equal(off.body.result.isError, true);
    assert.match(off.body.result.content[0].text, /switched off/);
    assert.equal((await post(port, { jsonrpc: '2.0', id: 7, method: 'nope' }, auth)).body.error.code, -32601);
    assert.equal((await post(port, '{not json', auth)).body.error.code, -32700);
    assert.equal((await post(port, [{ jsonrpc: '2.0', id: 1, method: 'ping' }], auth)).body.error.code, -32600);
    assert.equal((await post(port, { id: 8, method: 'ping' }, auth)).body.error.code, -32600);
    assert.equal((await post(port, { jsonrpc: '2.0', id: 9, method: 'ping' }, { ...auth, 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await post(port, undefined, auth, { method: 'GET' })).status, 405);
    assert.equal((await post(port, { jsonrpc: '2.0', id: 1, method: 'ping' }, auth, { path: '/other' })).status, 404);
    assert.equal((await post(port, 'x'.repeat(70 * 1024), auth)).status, 413);
    assert.ok(!cap.lines.join('\n').includes(token));
    await s.stop();
});

test('catalogue: read tools default on, write tools default off; names match the server list', () => {
    const names = MCP_TOOLS.map((t) => t.name);
    assert.deepEqual(names, ['commands_list', 'commands_add', 'commands_edit', 'commands_delete', 'chat_send', 'viewers_lookup', 'points_get', 'points_give', 'points_take', 'counters_get', 'counters_set', 'quotes_list', 'quotes_add']);
    for (const t of MCP_TOOLS) assert.equal(toolOn({}, t.name), !t.write, t.name);
    assert.equal(toolOn({ tools: { points_give: true } }, 'points_give'), true);
    assert.equal(toolOn({ tools: { quotes_list: false } }, 'quotes_list'), false);
    assert.equal(toolOn({}, 'not_a_tool'), false);
});

function fakeConfig(init = {}) {
    let settings = { mcp: { enabled: false, port: 0, tools: {}, ...init } };
    const secrets = new Map();
    return {
        get: () => settings,
        update: (patch) => { settings = { ...settings, mcp: { ...settings.mcp, ...patch.mcp, tools: { ...settings.mcp.tools, ...(patch.mcp?.tools || {}) } } }; return settings; },
        hasSecret: (n) => secrets.has(n), getSecret: (n) => secrets.get(n) || null, setSecret: (n, v) => secrets.set(n, v),
        secrets,
    };
}

test('mcp.js: off by default; Studio switch first, then CertiFried; server messages pass through', async () => {
    const config = fakeConfig();
    const asked = [];
    const request = async (method, params) => {
        asked.push({ method, params });
        if (method === 'mcp.tools') return { enabled: true, tools: [{ name: 'commands_list', allowed: true }] };
        if (params.tool === 'quotes_list') throw Object.assign(new Error('server_off'), { code: 'server_off', serverMessage: 'AI tools are switched off for your channel.' });
        return { ok: true };
    };
    let handlers = {};
    const m = createMcp({ config, request, version: '0.2.24' });
    m.ipc((ch, fn) => { handlers[ch] = fn; });
    assert.equal(m.view().enabled, false);
    assert.equal(m.view().running, false);
    assert.equal(config.hasSecret('mcpToken'), false);
    await handlers['mcp:settings']({ enabled: true });
    const v = m.view();
    assert.equal(v.enabled, true);
    assert.equal(v.running, true);
    assert.equal(config.hasSecret('mcpToken'), true);
    assert.ok(!JSON.stringify(v).includes(config.getSecret('mcpToken')), 'the pushed view never carries the token');
    await assert.rejects(m.callTool('points_give', { login: 'a', amount: 1 }), (e) => e.code === 'tool_off' && /Tools, AI tools \(MCP\)/.test(e.message));
    assert.ok(!asked.some((a) => a.method === 'mcp.call'), 'a tool that is off in Studio never reaches CertiFried');
    await handlers['mcp:tool']({ name: 'points_give', on: true });
    assert.deepEqual(await m.callTool('points_give', { login: 'a', amount: 1 }), { ok: true });
    assert.deepEqual(asked.find((a) => a.method === 'mcp.call').params, { tool: 'points_give', args: { login: 'a', amount: 1 } });
    await assert.rejects(m.callTool('quotes_list', {}), /switched off for your channel/);
    await assert.rejects(m.callTool('nope', {}), (e) => e.code === 'unknown_tool');
    const info = await handlers['mcp:token']({});
    assert.match(info.command, /^claude mcp add --transport http certifried http:\/\/127\.0\.0\.1:\d+\/mcp --header "Authorization: Bearer mcp_/);
    assert.equal(JSON.parse(info.json).mcpServers.certifried.type, 'http');
    const again = await handlers['mcp:token']({ regenerate: true });
    assert.notEqual(again.token, info.token);
    await assert.rejects(handlers['mcp:settings']({ port: 80 }), /1024/);
    await handlers['mcp:settings']({ enabled: false });
    assert.equal(m.view().running, false);
    await m.close();
});
