'use strict';
/*
 * Studio 0.2.22 (Wave C): the Games tab and its three steps. Everything is off until the streamer sets it up.
 *
 *   createGames({ config, logger, request, onChange, net?, dgram?, clients?, WebSocketImpl? })
 *     handlers()       router `extra`: game.rcon (servers.js), game.emulator (RetroArch or BizHawk), game.effect (connector.js)
 *     capabilities()   'gameserver', 'emulator', 'gameconnector' (the server sends these steps only to a Studio that says so)
 *     view()           what the window shows: servers (whether a password is saved, never the password), the emulator and
 *                      connector switches and their state, the BizHawk script's place on disk
 *     ipc(handle, { showFile })   the window's calls (games:*)
 *     start() / close()
 *   request(method, params)   main.js passes engine.request: game mods' menu reports ('games.menu') and events ('games.event')
 *                             go to CertiFried; nothing else does, and never a password, address or server name.
 */
const path = require('node:path');
const { GAMES, MAX_SERVERS, SECRET, validateServer, createServers } = require('./servers');
const { runRetroArch, createBizhawkBridge } = require('./emulators');
const { createConnector, DEFAULT_PORT } = require('./connector');

const CONNECTOR_SECRET = 'dev:gameconn:password';
const MENU_FLUSH_MS = 1000;

function createGames({ config, logger = null, request = async () => ({}), onChange = () => {}, net, dgram, clients, scriptPath = null } = {}) {
    const g = () => config.get().games || {};
    const servers = createServers({ getList: () => g().servers || [], getSecret: (n) => config.getSecret(n), ...(clients ? { clients } : {}) });
    const bizhawk = createBizhawkBridge({ getSettings: () => g().bizhawk || {}, ...(net ? { net } : {}), logger });
    // Menu reports are batched (a mod can report its whole menu at once); events are passed on one by one (the server limits them).
    let menu = [];
    let menuTimer = null;
    const flushMenu = () => { menuTimer = null; const items = menu.splice(0, 200); if (items.length) request('games.menu', { items }).catch(() => {}); };
    const connector = createConnector({
        getSettings: () => g().connector || {}, getSecret: (n) => config.getSecret(n), ...(net ? { net } : {}), logger, onChange,
        onMenu: (code, status) => { menu.push({ code, status }); if (!menuTimer) { menuTimer = setTimeout(flushMenu, MENU_FLUSH_MS); menuTimer.unref?.(); } },
        onEvent: (e) => { request('games.event', e).catch(() => {}); },
    });
    const lastTest = { text: null, at: null };

    async function emulator(p = {}) {
        if (p.emulator === 'bizhawk') return bizhawk.run(p);
        const s = g().retroarch || {};
        if (!s.enabled) throw Object.assign(new Error('RetroArch commands are off (Studio, Games tab)'), { code: 'off' });
        return runRetroArch(p, { port: Number(s.port) || 55355, ...(dgram ? { dgram } : {}) });
    }

    const api = {
        handlers: () => ({
            'game.rcon': (p) => servers.run(p || {}),
            'game.emulator': (p) => emulator(p || {}),
            'game.effect': (p) => connector.start(p || {}),
        }),
        capabilities: () => ['gameserver', 'emulator', 'gameconnector'],
        view() {
            const s = g();
            return {
                games: Object.entries(GAMES).map(([k, v]) => ({ key: k, label: v.label, port: v.port, protocol: v.protocol })),
                servers: (s.servers || []).map((x) => ({ ...x, hasPassword: !!config.getSecret(SECRET(x.id)) })),
                retroarch: { enabled: !!s.retroarch?.enabled, port: Number(s.retroarch?.port) || 55355 },
                bizhawk: { enabled: !!s.bizhawk?.enabled, port: Number(s.bizhawk?.port) || 43390, ...bizhawk.status(), script: scriptPath },
                connector: { enabled: !!s.connector?.enabled, mode: s.connector?.mode === 'connect' ? 'connect' : 'listen', port: Number(s.connector?.port) || DEFAULT_PORT,
                    login: s.connector?.login || '', hasPassword: !!config.getSecret(CONNECTOR_SECRET), ...connector.status() },
                lastTest,
            };
        },
        ipc(handle, { showFile = async () => {} } = {}) {
            handle('games:saveServer', async ({ server, password }) => {
                const v = validateServer(server || {});
                if (!v.ok) throw new Error(v.error);
                const list = (g().servers || []).filter((x) => x.id !== v.value.id);
                if (list.some((x) => x.name.toLowerCase() === v.value.name.toLowerCase())) throw new Error('Another server already has that name.');
                if (list.length >= MAX_SERVERS) throw new Error(`At most ${MAX_SERVERS} servers.`);
                config.update({ games: { servers: [...list, v.value] } });
                if (typeof password === 'string' && password.length) {
                    if (password.length > 200) throw new Error('That password is too long.');
                    config.setSecret(SECRET(v.value.id), password);
                }
                onChange();
                return { server: v.value };
            });
            handle('games:removeServer', async ({ id }) => {
                const list = g().servers || [];
                if (!list.some((x) => x.id === id)) return {};
                config.update({ games: { servers: list.filter((x) => x.id !== id) } });
                config.setSecret(SECRET(String(id)), null);
                onChange();
                return {};
            });
            handle('games:test', async ({ id, command }) => {
                try {
                    const r = await servers.test(String(id || ''), String(command || '').slice(0, 1000));
                    lastTest.text = `${r.server}: ${r.reply || '(no answer text)'}`;
                } catch (e) {
                    lastTest.text = `Failed: ${e.message}`;
                }
                lastTest.at = new Date().toISOString();
                onChange();
                return { text: lastTest.text };
            });
            handle('games:settings', async (p = {}) => {
                const patch = {};
                const port = (v, d) => { const n = Number(v); if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error('The port is a number from 1024 to 65535.'); return n || d; };
                if (p.retroarch) patch.retroarch = { enabled: !!p.retroarch.enabled, ...(p.retroarch.port !== undefined ? { port: port(p.retroarch.port, 55355) } : {}) };
                if (p.bizhawk) patch.bizhawk = { enabled: !!p.bizhawk.enabled, ...(p.bizhawk.port !== undefined ? { port: port(p.bizhawk.port, 43390) } : {}) };
                if (p.connector) {
                    patch.connector = { enabled: !!p.connector.enabled, mode: p.connector.mode === 'connect' ? 'connect' : 'listen',
                        ...(p.connector.port !== undefined ? { port: port(p.connector.port, DEFAULT_PORT) } : {}), login: String(p.connector.login ?? g().connector?.login ?? '').slice(0, 80) };
                    if (typeof p.connector.password === 'string') config.setSecret(CONNECTOR_SECRET, p.connector.password.slice(0, 200) || null);
                }
                config.update({ games: patch });
                await bizhawk.configure();
                await connector.configure();
                onChange();
                return {};
            });
            handle('games:showScript', async () => { if (scriptPath) await showFile(scriptPath); return { path: scriptPath }; });
        },
        async start() { await bizhawk.configure().catch(() => {}); await connector.configure().catch(() => {}); },
        async close() { await bizhawk.close().catch(() => {}); await connector.close().catch(() => {}); },
        _parts: { servers, bizhawk, connector },
    };
    return api;
}

module.exports = { createGames, CONNECTOR_SECRET, scriptFile: (dir) => path.join(dir, 'assets', 'bizhawk', 'certifried-bizhawk.lua') };
