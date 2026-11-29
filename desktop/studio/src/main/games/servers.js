'use strict';
/*
 * Studio 0.2.22: the game servers the streamer saved (Games tab) and the "Game server: send a command" step (game.rcon).
 *
 *   GAMES                       presets: protocol and default port per game
 *   validateServer(input)       → { ok, value: { id, name, game, protocol, host, port } | error }
 *   createServers({ getList, getSecret, clients? })
 *     run({ server, command })  → { reply }           the step: the server by its name, one command, the answer (cut to 500)
 *     test(id, command)         → { reply }           the window's "Try a command"
 *   SECRET(id)                  'dev:rcon:<id>', the password's name in Windows' protected storage (config.js)
 *
 * The password is typed in Studio, kept with Windows' protection, sent only to that server, and never to CertiFried: the step
 * names the server, the server never knows the password. The address can be this PC, the local network or a rented server.
 */
const { rconCommand, webrconCommand, telnetCommand } = require('./rcon');

const GAMES = Object.freeze({
    minecraft: { label: 'Minecraft (Java)', protocol: 'rcon', port: 25575 },
    rust: { label: 'Rust (WebRCON)', protocol: 'webrcon', port: 28016 },
    zomboid: { label: 'Project Zomboid', protocol: 'rcon', port: 27015 },
    sdtd: { label: '7 Days to Die (telnet)', protocol: 'telnet', port: 8081 },
    factorio: { label: 'Factorio', protocol: 'rcon', port: 27015 },
    ark: { label: 'ARK', protocol: 'rcon', port: 27020 },
    palworld: { label: 'Palworld', protocol: 'rcon', port: 25575 },
    other: { label: 'Another game (Source RCON)', protocol: 'rcon', port: 27015 },
});
const PROTOCOLS = Object.freeze(['rcon', 'webrcon', 'telnet']);
const MAX_SERVERS = 20;
const NAME = /^[\w .()-]{1,40}$/;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$|^\d{1,3}(?:\.\d{1,3}){3}$/i;
const SECRET = (id) => `dev:rcon:${id}`;

function validateServer(input = {}) {
    const i = input && typeof input === 'object' ? input : {};
    const id = /^[a-z0-9]{6,20}$/.test(String(i.id || '')) ? String(i.id) : Math.random().toString(36).slice(2, 12).padEnd(8, '0');
    const name = String(i.name || '').trim().slice(0, 40);
    if (!NAME.test(name)) return { ok: false, error: 'The name is 1 to 40 letters, numbers, spaces or . ( ) - _' };
    const game = Object.hasOwn(GAMES, i.game) ? i.game : 'other';
    const protocol = PROTOCOLS.includes(i.protocol) ? i.protocol : GAMES[game].protocol;
    const host = String(i.host || '127.0.0.1').trim().toLowerCase();
    if (!HOST.test(host) || host.length > 253) return { ok: false, error: 'Enter the server address, such as 127.0.0.1 or mc.example.net.' };
    const port = Number(i.port || GAMES[game].port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'The port is a number from 1 to 65535.' };
    return { ok: true, value: { id, name, game, protocol, host, port } };
}

function createServers({ getList, getSecret, clients = { rcon: rconCommand, webrcon: webrconCommand, telnet: telnetCommand } }) {
    const list = () => (getList() || []).slice(0, MAX_SERVERS);
    async function send(s, command) {
        const cmd = String(command ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 1000);
        if (!cmd) throw Object.assign(new Error('the command is empty'), { code: 'empty' });
        const password = getSecret(SECRET(s.id));
        if (!password && s.protocol !== 'telnet') throw Object.assign(new Error(`no password saved for ${s.name} (Studio, Games tab)`), { code: 'no_password' });
        const fn = clients[s.protocol];
        const reply = await fn({ host: s.host, port: s.port, password: password || '', command: cmd });
        return { server: s.name, reply: String(reply || '').slice(0, 500) };
    }
    return {
        list,
        async run(p = {}) {
            const want = String(p.server || '').trim().toLowerCase();
            const s = list().find((x) => x.name.toLowerCase() === want);
            if (!s) throw Object.assign(new Error(`no game server called "${String(p.server || '').slice(0, 40)}" in Studio (Games tab)`), { code: 'no_server' });
            return send(s, p.command);
        },
        async test(id, command) {
            const s = list().find((x) => x.id === id);
            if (!s) throw Object.assign(new Error('That server is not saved.'), { code: 'no_server' });
            return send(s, command);
        },
    };
}

module.exports = { GAMES, PROTOCOLS, MAX_SERVERS, SECRET, validateServer, createServers };
