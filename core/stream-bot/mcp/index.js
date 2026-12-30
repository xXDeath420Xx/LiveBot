/*
 * AI tools through CertiFried Studio (Wave H, gap #61): the server half of Studio 0.2.24's local MCP server.
 *
 * Studio runs the MCP server on the streamer's PC (127.0.0.1 only, its own token, a switch per tool). A tool call travels over
 * Studio's existing realtime connection as the request 'mcp.call' { tool, args }; this module answers it. Before anything runs:
 *   1. the connection is the desktop app (kind 'studio', not Studio Web in a browser) of a signed-in profile (conn.profileId);
 *   2. the profile's own switch is on (Studio Web, "AI tools on my PC", settings key `mcp`, off by default);
 *   3. a tool that changes something is also allowed here (each write tool off by default), on top of Studio's own switch.
 * 'mcp.tools' answers which tools the server allows, so Studio can show it.
 *
 * Where each tool goes (no new store; the same paths as Studio Web):
 *   commands_*        services/certifried-bot/command-edit.js (the channel bot's custom commands; the edit records the activity log)
 *   chat_send         box.io.sendChat on a linked Twitch or Kick channel (never YouTube: sending there costs quota)
 *   viewers_lookup, points_*  the viewers service (vstore.byLogin, service.changePoints); never points for a YouTube record
 *   counters_*        store.variableStore, owner 'server' (the {sdb:} values)
 *   quotes_*          the community quotes store
 * Writes other than commands are recorded with recordActivity({ actor: { kind: 'mcp', name: 'Studio AI tools' } }).
 *
 *   createMcpService({ box, commandEdit?, record?, now? }) → { call(conn, params), tools(conn), settingsOf(pid), saveSettings(pid, input) }
 *   attachMcp(box, o?) → service (box.mcp); chains itself into hub onRequest ('mcp.*'), every other method goes where it went.
 * Tested in tests/wave-h-mcp.test.js.
 */
import { MCP_TOOLS, MCP_TOOL_NAMES, toolByName, mcpSettingsOf, cleanMcpSettings } from './tools.js';
import { isWebClient } from '../realtime.js';

export { MCP_TOOLS, MCP_TOOL_NAMES, mcpSettingsOf, cleanMcpSettings };
export const ACTOR = Object.freeze({ kind: 'mcp', id: 'studio', name: 'Studio AI tools' });
const KEY = /^[a-z0-9_.-]{1,64}$/;
const LOGIN = /^[a-z0-9_.-]{1,40}$/;
const PLATFORMS = ['twitch', 'kick'];

export class McpError extends Error {
    constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new McpError(code, message); };
const str = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const loginOf = (v) => str(v, 41).replace(/^@/, '').toLowerCase();

async function loadCommandEdit() {
    return import('../../../services/certifried-bot/command-edit.js');
}
async function loadRecord() {
    const m = await import('../activity/log.js');
    return m.recordActivity;
}

export function createMcpService({ box, commandEdit = null, record = null, now = () => Date.now() } = {}) {
    const { store } = box;
    const rate = new Map();   // profileId -> { second, n }
    let ce = commandEdit;
    let rec = record;
    const edit = async () => (ce ||= await loadCommandEdit());
    const log = async (entry) => { try { rec ||= await loadRecord(); await rec({ actor: ACTOR, ...entry }); } catch { /* the log never breaks a tool */ } };

    async function settingsOf(pid) { return mcpSettingsOf(await store.getSettingsKey(pid, 'mcp').catch(() => null)); }
    async function saveSettings(pid, input) {
        const v = cleanMcpSettings(input, await store.getSettingsKey(pid, 'mcp').catch(() => null));
        if (!v.ok) return v;
        await store.setSettingsKey(pid, 'mcp', v.value);
        return v;
    }

    function within(pid) {
        const s = Math.floor(now() / 1000);
        const r = rate.get(pid) || { second: s, n: 0 };
        if (r.second !== s) { r.second = s; r.n = 0; }
        r.n += 1;
        rate.set(pid, r);
        if (rate.size > 5000) rate.clear();
        return r.n <= 10;
    }

    /** Who may use this at all: the desktop app of a profile. */
    function profileIdOf(conn) {
        if (!conn?.profileId) fail('not_signed_in', 'Studio is not signed in to CertiFried.');
        if (conn.kind !== 'studio' || isWebClient(conn)) fail('desktop_only', 'AI tools work only through the CertiFried Studio desktop app.');
        return Number(conn.profileId);
    }

    async function channelsFor(pid, platform = null) {
        const list = (await box.io.channelsFor(pid).catch(() => [])).filter((c) => PLATFORMS.includes(c.platform));
        return platform ? list.filter((c) => c.platform === platform) : list;
    }
    const pickPlatform = (v) => {
        if (v == null || v === '') return null;
        const p = String(v).toLowerCase();
        if (p === 'youtube') fail('youtube', 'YouTube is not offered here: sending to YouTube chat costs quota, and YouTube never earns or spends points.');
        if (!PLATFORMS.includes(p)) fail('bad_args', 'platform is twitch or kick.');
        return p;
    };

    async function viewerOf(pid, args) {
        const login = loginOf(args?.login ?? args?.viewer);
        if (!LOGIN.test(login)) fail('bad_args', 'login is the viewer\'s name on Twitch or Kick.');
        const platform = pickPlatform(args?.platform);
        const vstore = box.viewers?.vstore;
        if (!vstore) fail('not_loaded', 'Loyalty and viewers are not loaded on the server.');
        const row = await vstore.byLogin(pid, login, platform);
        if (!row) fail('not_found', `No viewer called ${login} has been seen on your channels.`);
        return row;
    }

    async function commandChannels(pid, args) {
        const m = await edit();
        const platform = pickPlatform(args?.platform);
        const rows = await m.commandChannelsForProfile(box.pool || box.db, pid);
        const list = platform ? rows.filter((r) => r.platform === platform) : rows;
        if (!list.length) fail('no_channel', 'No Twitch or Kick channel with the CertiFried chat bot is linked to this profile.');
        return { m, list };
    }
    const ctxOf = (pid) => ({ profileId: pid, actor: ACTOR });
    const cmdName = (v) => str(v, 51).replace(/^!/, '').toLowerCase();

    const runners = {
        async commands_list(pid, args) {
            const { m, list } = await commandChannels(pid, args);
            const out = [];
            for (const ch of list) {
                const cmds = await m.listCustomCommands(box.pool || box.db, ch.id);
                out.push({ platform: ch.platform, channel: ch.name, commands: cmds.slice(0, 300).map((c) => ({ name: c.name, response: c.response, cooldown: c.cooldown, modOnly: !!c.modOnly, broadcasterOnly: !!c.broadcasterOnly, enabled: !!c.enabled, options: c.options || null, uses: c.uses ?? null })) });
            }
            return { channels: out };
        },
        async commands_add(pid, args) {
            const { m, list } = await commandChannels(pid, args);
            const input = { name: cmdName(args?.name), response: str(args?.response, 500), cooldown: args?.cooldown, modOnly: args?.modOnly === true, options: args?.options };
            const results = [];
            for (const ch of list) results.push({ platform: ch.platform, channel: ch.name, ...(await m.addCustomCommand(box.pool || box.db, ch.id, input, ctxOf(pid))) });
            return { results };
        },
        async commands_edit(pid, args) {
            const { m, list } = await commandChannels(pid, args);
            const patch = {};
            for (const k of ['response', 'cooldown', 'modOnly', 'options']) if (args?.[k] !== undefined) patch[k] = k === 'response' ? str(args[k], 500) : args[k];
            const results = [];
            for (const ch of list) {
                const r = await m.editCustomCommand(box.pool || box.db, ch.id, cmdName(args?.name), patch, ctxOf(pid));
                if (r.ok && typeof args?.enabled === 'boolean') Object.assign(r, await m.setCustomCommandEnabled(box.pool || box.db, ch.id, cmdName(args?.name), args.enabled, ctxOf(pid)));
                results.push({ platform: ch.platform, channel: ch.name, ...r });
            }
            return { results };
        },
        async commands_delete(pid, args) {
            const { m, list } = await commandChannels(pid, args);
            const results = [];
            for (const ch of list) results.push({ platform: ch.platform, channel: ch.name, ...(await m.deleteCustomCommand(box.pool || box.db, ch.id, cmdName(args?.name), ctxOf(pid))) });
            return { results };
        },
        async chat_send(pid, args) {
            const text = str(args?.text, 480);
            if (!text) fail('bad_args', 'text is the chat message.');
            const platform = pickPlatform(args?.platform);
            const list = await channelsFor(pid, platform);
            if (!list.length) fail('no_channel', 'No Twitch or Kick channel is linked.');
            const results = [];
            for (const c of list) {
                const r = await box.io.sendChat({ profileId: pid, platform: c.platform, channelId: c.platform_user_id, login: c.login, text }).catch((e) => ({ ok: false, error: e?.message || 'failed' }));
                results.push({ platform: c.platform, channel: c.login, ok: !!r?.ok, error: r?.ok ? undefined : String(r?.error || 'failed').slice(0, 200) });
            }
            await log({ profileId: pid, area: 'settings', action: 'send', target: `chat on ${results.map((r) => r.platform).join(', ')}`, after: { text } });
            return { results };
        },
        async viewers_lookup(pid, args) {
            const row = await viewerOf(pid, args);
            return { viewer: { name: row.name, login: row.login, platform: row.platform, firstSeen: row.firstSeenAt, lastSeen: row.lastSeenAt, watchMinutes: row.watchMinutes, messages: row.messages,
                points: row.platform === 'youtube' ? 0 : row.points, rank: row.rankName, follows: !!row.follows, followedAt: row.followedAt } };
        },
        async points_get(pid, args) {
            const row = await viewerOf(pid, args);
            return { name: row.name, platform: row.platform, points: row.platform === 'youtube' ? 0 : row.points };
        },
        async points_give(pid, args) { return changePoints(pid, args, 1); },
        async points_take(pid, args) { return changePoints(pid, args, -1); },
        async counters_get(pid, args) {
            if (args?.name != null && args.name !== '') {
                const key = str(args.name, 64).toLowerCase();
                if (!KEY.test(key)) fail('bad_args', 'name is 1 to 64 letters, numbers, _ . or -');
                return { name: key, value: await store.variableStore.get(pid, 'server', key) };
            }
            const rows = await store.listVariables(pid, { owner: 'server', limit: 100 });
            return { counters: rows.map((v) => ({ name: v.key_name, value: String(v.value_text ?? '').slice(0, 60) })) };
        },
        async counters_set(pid, args) {
            const key = str(args?.name, 64).toLowerCase();
            if (!KEY.test(key)) fail('bad_args', 'name is 1 to 64 letters, numbers, _ . or -');
            const value = str(args?.value, 200);
            const before = await store.variableStore.get(pid, 'server', key);
            const r = await store.variableStore.set(pid, 'server', key, value, 1000);
            if (r?.full) fail('full', 'This channel has 1000 values already.');
            await log({ profileId: pid, area: 'counters', action: 'set', target: key, before: { value: before }, after: { value } });
            return { name: key, value };
        },
        async quotes_list(pid, args) {
            const cstore = box.community?.cstore;
            if (!cstore) fail('not_loaded', 'Quotes are not loaded on the server.');
            const rows = await cstore.listQuotes(pid, { search: str(args?.search, 100), limit: Math.min(200, Math.max(1, Number(args?.limit) || 50)) });
            return { quotes: rows.map((q) => ({ number: q.number, text: q.text, game: q.game || null, saidBy: q.saidBy || null, enabled: q.enabled !== false })) };
        },
        async quotes_add(pid, args) {
            const cstore = box.community?.cstore;
            if (!cstore) fail('not_loaded', 'Quotes are not loaded on the server.');
            const text = str(args?.text, 500);
            if (!text) fail('bad_args', 'text is the quote.');
            const q = await cstore.addQuote(pid, { text, game: str(args?.game, 100) || null, saidBy: str(args?.saidBy, 100) || null, addedBy: ACTOR.name });
            if (!q?.ok) fail(q?.error === 'full' ? 'full' : 'failed', q?.error === 'full' ? 'This channel has as many quotes as it can keep.' : 'The quote was not added. Try again.');
            await log({ profileId: pid, area: 'quotes', action: 'add', target: `#${q.number}`, after: { text } });
            return { number: q.number, text };
        },
    };

    async function changePoints(pid, args, sign) {
        const row = await viewerOf(pid, args);
        if (row.platform === 'youtube') fail('youtube', 'YouTube viewers never earn or spend points.');
        const n = Math.round(Number(args?.amount));
        if (!Number.isSafeInteger(n) || n < 1 || n > 1_000_000) fail('bad_args', 'amount is a whole number from 1 to 1,000,000.');
        const service = box.viewers?.service;
        if (!service) fail('not_loaded', 'Loyalty and viewers are not loaded on the server.');
        const r = await service.changePoints(pid, row.id, sign * n, { kind: 'points', note: str(args?.note, 100) || 'Studio AI tools', actor: ACTOR.name });
        if (r?.error === 'bot') fail('bot', 'This account is a known bot or on the "Not counted" list, so it gets no points.');
        if (!r?.ok) fail(r?.error === 'youtube' ? 'youtube' : 'failed', r?.error === 'youtube' ? 'YouTube viewers never earn or spend points.' : 'The points did not change.');
        await log({ profileId: pid, area: 'points', action: sign > 0 ? 'give' : 'take', target: `${row.name} (${row.platform})`, before: { points: r.before }, after: { points: r.balance } });
        return { name: row.name, platform: row.platform, points: r.balance };
    }

    return {
        settingsOf,
        saveSettings,
        /** What this profile's server allows: { enabled, tools: [{ name, write, allowed }] }. */
        async tools(conn) {
            const pid = profileIdOf(conn);
            const s = await settingsOf(pid);
            return { enabled: s.enabled, tools: MCP_TOOLS.map((t) => ({ name: t.name, write: t.write, allowed: s.enabled && (!t.write || s.write[t.name] === true) })) };
        },
        /** One tool call from Studio: { tool, args } → the tool's result. Throws McpError with a code and a plain message. */
        async call(conn, params = {}) {
            const pid = profileIdOf(conn);
            const name = String(params?.tool || '');
            const tool = toolByName(name);
            if (!tool) fail('unknown_tool', `Unknown tool ${name.slice(0, 40)}.`);
            const s = await settingsOf(pid);
            if (!s.enabled) fail('server_off', 'AI tools are switched off for your channel. Turn them on in Studio Web, AI tools on my PC.');
            if (tool.write && s.write[name] !== true) fail('tool_off', `${tool.label} is not allowed for your channel. Allow it in Studio Web, AI tools on my PC.`);
            if (!within(pid)) fail('rate', 'Too many tool calls at once. Wait a moment.');
            const args = params?.args && typeof params.args === 'object' && !Array.isArray(params.args) ? params.args : {};
            return runners[name](pid, args);
        },
    };
}

/** Chains 'mcp.tools' and 'mcp.call' into the hub's request handler; everything else goes where it went before. */
export async function attachMcp(box, o = {}) {
    const service = createMcpService({ box, ...o });
    const hub = box.hub;
    const prev = typeof hub?.handler === 'function' ? hub.handler('onRequest') : null;
    hub?.use?.({
        onRequest: (conn, method, params) => {
            if (method === 'mcp.call') return service.call(conn, params);
            if (method === 'mcp.tools') return service.tools(conn);
            return prev ? prev(conn, method, params) : Promise.reject(Object.assign(new Error('Unknown method'), { code: 'unknown_method' }));
        },
    });
    return service;
}

export default { attachMcp, createMcpService, MCP_TOOLS, ACTOR };
