'use strict';
/*
 * 0.2.22 (Wave C): game servers (Source RCON, Rust WebRCON, 7 Days to Die telnet), the RetroArch command builder, the BizHawk
 * bridge, and the local game connector's handshake and answers, each against a fake on 127.0.0.1. No real game, emulator or
 * server is touched, and nothing leaves this PC.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const dgram = require('node:dgram');
const path = require('node:path');
const fs = require('node:fs');
const { WebSocketServer } = require('ws');
const { encodePacket, createDecoder, rconCommand, webrconCommand, telnetCommand, stripTelnet, TYPE } = require('../src/main/games/rcon');
const { validateServer, createServers, GAMES, SECRET } = require('../src/main/games/servers');
const { buildRetroArchCommand, runRetroArch, parseMemoryReply, buildBizhawkCommand, createBizhawkBridge, unframe, frame } = require('../src/main/games/emulators');
const { encodeMessage, createSplitter, effectRequest, createConnector, REQ, RESP, STATUS } = require('../src/main/games/connector');
const { createGames } = require('../src/main/games');
const { DEFAULTS } = require('../src/main/config');

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A Source RCON server: password "hunter2"; answers "said: <cmd>", in two packets when the command is "long". */
function fakeRcon({ password = 'hunter2', answerMarker = true } = {}) {
    const got = [];
    const srv = net.createServer((sock) => {
        const dec = createDecoder();
        sock.on('data', (c) => {
            for (const p of dec.push(c)) {
                got.push(p);
                if (p.type === TYPE.AUTH) {
                    sock.write(encodePacket(p.id, TYPE.RESPONSE, ''));   // the empty packet some servers send first
                    sock.write(encodePacket(p.body === password ? p.id : -1, TYPE.AUTH_RESPONSE, ''));
                } else if (p.type === TYPE.EXEC) {
                    if (p.body === 'long') { sock.write(encodePacket(p.id, TYPE.RESPONSE, 'part one, ')); sock.write(encodePacket(p.id, TYPE.RESPONSE, 'part two')); }
                    else sock.write(encodePacket(p.id, TYPE.RESPONSE, `said: ${p.body}`));
                } else if (p.type === TYPE.RESPONSE && answerMarker) sock.write(encodePacket(p.id, TYPE.RESPONSE, ''));
            }
        });
    });
    return { srv, got };
}

test('RCON packets: size, id, type, body and two NULs; the decoder joins split and splits joined packets', () => {
    const b = encodePacket(7, TYPE.EXEC, 'say hi');
    assert.equal(b.readInt32LE(0), 4 + 4 + 6 + 2);
    assert.equal(b.readInt32LE(4), 7);
    assert.equal(b.readInt32LE(8), 2);
    assert.equal(b.subarray(12, 18).toString(), 'say hi');
    assert.deepEqual([...b.subarray(18)], [0, 0]);
    const dec = createDecoder();
    const two = Buffer.concat([encodePacket(1, 0, 'a'), encodePacket(2, 0, 'bc')]);
    assert.deepEqual(dec.push(two.subarray(0, 5)), []);
    assert.deepEqual(dec.push(two.subarray(5)), [{ id: 1, type: 0, body: 'a' }, { id: 2, type: 0, body: 'bc' }]);
    assert.throws(() => createDecoder().push(Buffer.from([1, 0, 0, 0, 0, 0, 0, 0])), (e) => e.code === 'bad_packet');
});

test('RCON: log in, send the command, collect a reply split over packets; a wrong password says so', async () => {
    const f = fakeRcon();
    const port = await listen(f.srv);
    assert.equal(await rconCommand({ host: '127.0.0.1', port, password: 'hunter2', command: 'weather rain' }), 'said: weather rain');
    assert.equal(await rconCommand({ host: '127.0.0.1', port, password: 'hunter2', command: 'long' }), 'part one, part two');
    await assert.rejects(rconCommand({ host: '127.0.0.1', port, password: 'nope', command: 'x' }), (e) => e.code === 'auth_failed');
    assert.deepEqual(f.got.slice(0, 3).map((p) => [p.type, p.body]), [[TYPE.AUTH, 'hunter2'], [TYPE.EXEC, 'weather rain'], [TYPE.RESPONSE, '']]);
    // A server that never answers the end marker: the reply still arrives after a quiet moment.
    const quiet = fakeRcon({ answerMarker: false });
    const qp = await listen(quiet.srv);
    assert.equal(await rconCommand({ host: '127.0.0.1', port: qp, password: 'hunter2', command: 'list', quietMs: 100 }), 'said: list');
    f.srv.close(); quiet.srv.close();
    await assert.rejects(rconCommand({ host: '127.0.0.1', port, password: 'hunter2', command: 'x', timeoutMs: 1000 }), (e) => e.code === 'connect_failed');
});

test('Rust WebRCON: the password in the path, one JSON message, the answer with the same Identifier', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((r) => wss.once('listening', r));
    const paths = [];
    wss.on('connection', (ws, req) => {
        paths.push(req.url);
        if (req.url !== '/s3cret') { ws.close(1008); return; }
        ws.on('message', (d) => {
            const m = JSON.parse(String(d));
            ws.send(JSON.stringify({ Identifier: -1, Message: 'chatter', Type: 'Generic' }));
            ws.send(JSON.stringify({ Identifier: m.Identifier, Message: `ok ${m.Message}`, Type: 'Generic' }));
        });
    });
    const port = wss.address().port;
    assert.equal(await webrconCommand({ host: '127.0.0.1', port, password: 's3cret', command: 'say hello' }), 'ok say hello');
    await assert.rejects(webrconCommand({ host: '127.0.0.1', port, password: 'wrong', command: 'x', timeoutMs: 2000 }), (e) => ['auth_failed', 'closed'].includes(e.code));
    assert.deepEqual(paths, ['/s3cret', '/wrong']);
    await new Promise((r) => wss.close(r));
});

test('7 Days to Die telnet: prompt, password, logon, command, the reply; a wrong password says so', async () => {
    const got = [];
    const srv = net.createServer((sock) => {
        sock.write(Buffer.concat([Buffer.from([255, 251, 1]), Buffer.from('Please enter password:\r\n')]));
        let stage = 0;
        sock.on('data', (d) => {
            const line = String(d).trim();
            got.push(line);
            if (stage === 0) { if (line === 'pw7') { stage = 1; sock.write('Logon successful.\r\n'); } else sock.write('Password incorrect, please enter password:\r\n'); }
            else if (line === 'exit') sock.end();
            else sock.write(`Executing command '${line}'\r\nDone.\r\n`);
        });
    });
    const port = await listen(srv);
    const r = await telnetCommand({ host: '127.0.0.1', port, password: 'pw7', command: 'say "hi"', quietMs: 100 });
    assert.match(r, /Executing command 'say "hi"'/);
    await assert.rejects(telnetCommand({ host: '127.0.0.1', port, password: 'bad', command: 'x' }), (e) => e.code === 'auth_failed');
    assert.equal(stripTelnet(Buffer.from([255, 251, 1, 65, 66])), 'AB');
    srv.close();
});

test('saved servers: checked fields, the password only in protected storage, the step finds the server by name', async () => {
    assert.equal(validateServer({ name: 'MC', game: 'minecraft', host: '127.0.0.1' }).value.port, GAMES.minecraft.port);
    assert.equal(validateServer({ name: 'Rust box', game: 'rust', host: 'rust.example.net' }).value.protocol, 'webrcon');
    assert.equal(validateServer({ name: '', game: 'minecraft' }).ok, false);
    assert.equal(validateServer({ name: 'x', host: 'bad host!' }).ok, false);
    assert.equal(validateServer({ name: 'x', host: '127.0.0.1', port: 70000 }).ok, false);
    const secrets = new Map([[SECRET('abc12345'), 'hunter2']]);
    const sent = [];
    const s = createServers({ getList: () => [{ id: 'abc12345', name: 'My MC', game: 'minecraft', protocol: 'rcon', host: '127.0.0.1', port: 25575 }, { id: 'def67890', name: 'No pw', game: 'zomboid', protocol: 'rcon', host: '127.0.0.1', port: 27015 }],
        getSecret: (n) => secrets.get(n) || null, clients: { rcon: async (o) => { sent.push(o); return 'ok'; } } });
    assert.deepEqual(await s.run({ server: 'my mc', command: 'say hi\nop me' }), { server: 'My MC', reply: 'ok' });
    assert.equal(sent[0].password, 'hunter2');
    assert.equal(sent[0].command, 'say hi op me', 'one line only');
    await assert.rejects(s.run({ server: 'Nope', command: 'x' }), (e) => e.code === 'no_server');
    await assert.rejects(s.run({ server: 'No pw', command: 'x' }), (e) => e.code === 'no_password');
});

test('RetroArch command builder: every command, checked hex, the one-slot load, messages on one line', () => {
    const t = (p) => buildRetroArchCommand(p).text;
    assert.equal(t({ command: 'pause' }), 'PAUSE_TOGGLE');
    assert.equal(t({ command: 'reset' }), 'RESET');
    assert.equal(t({ command: 'save_state' }), 'SAVE_STATE');
    assert.equal(t({ command: 'load_state' }), 'LOAD_STATE');
    assert.equal(t({ command: 'load_slot', slot: 3 }), 'LOAD_STATE_SLOT 3');
    assert.equal(t({ command: 'slot_up' }), 'STATE_SLOT_PLUS');
    assert.equal(t({ command: 'slot_down' }), 'STATE_SLOT_MINUS');
    assert.equal(t({ command: 'message', text: 'hi\nthere' }), 'SHOW_MSG hi there');
    assert.equal(t({ command: 'screenshot' }), 'SCREENSHOT');
    assert.equal(t({ command: 'frame_advance' }), 'FRAMEADVANCE');
    assert.equal(t({ command: 'fast_forward' }), 'FAST_FORWARD');
    assert.equal(t({ command: 'mute' }), 'MUTE');
    assert.deepEqual(buildRetroArchCommand({ command: 'read_memory', address: '0x7e0dbe', length: 2 }), { text: 'READ_CORE_MEMORY 7E0DBE 2', reply: true });
    assert.equal(t({ command: 'write_memory', address: '7E0DBE', bytes: '9 0x63' }), 'WRITE_CORE_MEMORY 7E0DBE 09 63');
    assert.throws(() => t({ command: 'write_memory', address: 'zz', bytes: '01' }), (e) => e.code === 'bad_command');
    assert.throws(() => t({ command: 'write_memory', address: '10', bytes: '123' }), (e) => e.code === 'bad_command');
    assert.throws(() => t({ command: 'load_slot', slot: -1 }), (e) => e.code === 'bad_command');
    assert.throws(() => t({ command: 'QUIT' }), (e) => e.code === 'bad_command', 'nothing that closes the emulator');
    assert.deepEqual(parseMemoryReply('READ_CORE_MEMORY 7E0DBE 09 63'), { address: '7E0DBE', bytes: ['09', '63'] });
    assert.throws(() => parseMemoryReply('READ_CORE_MEMORY 7E0DBE -1 no memory map defined'), (e) => e.code === 'emulator_refused');
});

test('RetroArch over UDP on 127.0.0.1: a command is sent, memory reads come back', async () => {
    const sock = dgram.createSocket('udp4');
    const got = [];
    sock.on('message', (m, rinfo) => {
        got.push(String(m));
        if (String(m).startsWith('READ_CORE_MEMORY')) sock.send('READ_CORE_MEMORY 7E0DBE 2A', rinfo.port, rinfo.address);
    });
    await new Promise((r) => sock.bind(0, '127.0.0.1', r));
    const port = sock.address().port;
    assert.deepEqual(await runRetroArch({ command: 'pause' }, { port }), { sent: 'PAUSE_TOGGLE' });
    assert.deepEqual(await runRetroArch({ command: 'read_memory', address: '7E0DBE', length: 1 }, { port }), { sent: 'READ_CORE_MEMORY 7E0DBE 1', address: '7E0DBE', bytes: ['2A'] });
    assert.deepEqual(got, ['PAUSE_TOGGLE', 'READ_CORE_MEMORY 7E0DBE 1']);
    sock.close();
});

test('BizHawk bridge: the script polls, gets one command, answers; framing both ways; off and not connected say so', async () => {
    assert.equal(buildBizhawkCommand({ command: 'write_memory', address: '0x10', bytes: 'ff 1' }), 'write 10 FF 01');
    assert.equal(buildBizhawkCommand({ command: 'load_slot', slot: 4 }), 'load_slot 4');
    assert.equal(unframe(frame('hello world')), 'hello world');
    assert.equal(unframe('none'), 'none');
    let settings = { enabled: false, port: 0 };
    const b = createBizhawkBridge({ getSettings: () => settings });
    await assert.rejects(b.run({ command: 'pause' }), (e) => e.code === 'off');
    // a free port for the bridge
    const probe = net.createServer();
    const port = await listen(probe);
    await new Promise((r) => probe.close(r));
    settings = { enabled: true, port };
    await b.configure();
    await assert.rejects(b.run({ command: 'pause' }), (e) => e.code === 'not_connected');
    // The fake BizHawk script: polls, carries out, answers "ok" (or a read).
    const lua = net.connect({ host: '127.0.0.1', port });
    await new Promise((r) => lua.once('connect', r));
    const seen = [];
    lua.setEncoding('utf8');
    lua.on('data', (d) => {
        const cmd = unframe(d);
        if (cmd === 'none') return;
        seen.push(cmd);
        lua.write(frame(cmd.startsWith('read') ? 'read 10 2A 2B' : 'ok'));
    });
    const poll = setInterval(() => lua.write(frame('poll')), 30);
    await wait(50);
    assert.deepEqual(await b.run({ command: 'message', text: 'Hello from chat' }), { answer: 'ok' });
    assert.deepEqual(await b.run({ command: 'read_memory', address: '10', length: 2 }), { bytes: ['2A', '2B'] });
    assert.deepEqual(seen, ['message Hello from chat', 'read 10 2']);
    assert.equal(b.status().connected, true);
    clearInterval(poll);
    lua.destroy();
    await b.close();
});

test('game connector messages: JSON + NUL framing, split and joined; the effect request shape', () => {
    const m = encodeMessage({ id: 1, type: 1 });
    assert.equal(m[m.length - 1], 0);
    const s = createSplitter();
    const joined = Buffer.concat([encodeMessage({ a: 1 }), encodeMessage({ b: 2 }).subarray(0, 4)]);
    assert.deepEqual(s.push(joined), [{ a: 1 }]);
    assert.deepEqual(s.push(encodeMessage({ b: 2 }).subarray(4)), [{ b: 2 }]);
    assert.deepEqual(s.push(Buffer.from('not json\0')), [], 'a broken message is skipped');
    assert.deepEqual(effectRequest({ id: 9, code: 'spawn_creeper', viewer: 'Viewer', parameters: 'red, big', quantity: 2, duration: 30 }),
        { id: 9, code: 'spawn_creeper', type: REQ.start, viewer: 'Viewer', viewers: [{ name: 'Viewer' }], quantity: 2, parameters: ['red', 'big'], duration: 30000 });
});

/** A game mod that listens (connect mode) or connects (listen mode); behaviour by effect code. */
function fakeMod(sock, { login = false } = {}) {
    const got = [];
    const split = createSplitter();
    const send = (o) => sock.write(encodeMessage(o));
    sock.on('data', (c) => {
        for (const m of split.push(c)) {
            got.push(m);
            if (m.type === REQ.gameUpdate) send({ id: m.id, type: RESP.gameUpdate, state: 'Ready', message: 'Fake Game' });
            if (m.type === REQ.login) send({ id: 0, type: m.password === 'modpass' ? RESP.loginSuccess : RESP.disconnect, message: 'bad password' });
            if (m.type === REQ.start) {
                if (m.code === 'works') send({ id: m.id, status: STATUS.success, timeRemaining: 0 });
                else if (m.code === 'timed') { send({ id: m.id, status: STATUS.success, timeRemaining: 5000 }); setTimeout(() => send({ id: m.id, status: STATUS.finished }), 20); }
                else if (m.code === 'busy_once') { const n = got.filter((x) => x.code === 'busy_once').length; send({ id: m.id, status: n < 2 ? STATUS.retry : STATUS.success }); }
                else if (m.code === 'no') send({ id: m.id, status: STATUS.failure, message: 'player is dead' });
                else send({ id: m.id, status: STATUS.unavailable });
            }
        }
    });
    if (login) send({ id: 0, type: RESP.login });
    return { got, send };
}

test('game connector handshake (Studio listens): keep-alive and a state request first, then effects; the answers decide', async () => {
    const probe = net.createServer();
    const port = await listen(probe);
    await new Promise((r) => probe.close(r));
    const menu = [];
    const events = [];
    const c = createConnector({ getSettings: () => ({ enabled: true, mode: 'listen', port }), onMenu: (code, st) => menu.push([code, st]), onEvent: (e) => events.push(e) });
    await c.configure();
    const sock = net.connect({ host: '127.0.0.1', port });
    await new Promise((r) => sock.once('connect', r));
    const mod = fakeMod(sock);
    await wait(400);
    assert.equal(mod.got[0].type, REQ.keepAlive, 'the handshake starts with a keep-alive');
    assert.equal(mod.got[1].type, REQ.gameUpdate, 'then asks for the game\'s state');
    assert.deepEqual(c.status().mods, [{ game: 'Fake Game', ready: true, state: 'Ready' }]);
    assert.deepEqual(await c.start({ code: 'works', viewer: 'Ann', quantity: '2' }), { status: STATUS.success, timeRemaining: 0, message: null });
    const req = mod.got.find((m) => m.type === REQ.start);
    assert.equal(req.viewer, 'Ann');
    assert.equal(req.quantity, 2);
    assert.equal((await c.start({ code: 'timed', duration: 5 })).timeRemaining, 5000);
    assert.equal((await c.start({ code: 'busy_once' })).status, STATUS.success, 'retry is tried again');
    await assert.rejects(c.start({ code: 'no' }), (e) => e.code === 'game_failed' && /player is dead/.test(e.message));
    await assert.rejects(c.start({ code: 'missing' }), (e) => e.code === 'game_unavailable');
    await assert.rejects(c.start({ code: 'bad code!' }), (e) => e.code === 'bad_code');
    mod.send({ id: 0, code: 'works', status: STATUS.notSelectable, type: RESP.effectStatus });
    mod.send({ id: 0, type: RESP.genericEvent, eventType: 'boss_defeated', data: { hp: 0 } });
    await wait(50);
    assert.deepEqual(menu, [['works', STATUS.notSelectable]]);
    assert.deepEqual(events, [{ game: 'Fake Game', name: 'boss_defeated', value: '{"hp":0}' }]);
    sock.destroy();
    await c.close();
    await assert.rejects(c.start({ code: 'works' }), (e) => e.code === 'not_connected');
});

test('game connector handshake (Studio connects; the mod asks for a login): ready only after LoginSuccess', async () => {
    let mod = null;
    const srv = net.createServer((sock) => { mod = fakeMod(sock, { login: true }); });
    const port = await listen(srv);
    const c = createConnector({ getSettings: () => ({ enabled: true, mode: 'connect', port, login: 'studio' }), getSecret: (n) => (n === 'dev:gameconn:password' ? 'modpass' : null) });
    await c.configure();
    await wait(400);
    const login = mod.got.find((m) => m.type === REQ.login);
    assert.deepEqual({ login: login.login, password: login.password }, { login: 'studio', password: 'modpass' });
    assert.equal(c.status().mods[0].ready, true);
    assert.equal((await c.start({ code: 'works' })).status, STATUS.success);
    await c.close();
    srv.close();
    const off = createConnector({ getSettings: () => ({ enabled: false }) });
    await assert.rejects(off.start({ code: 'works' }), (e) => e.code === 'off');
});

test('a web page that posts to the ports of the games is no game: nothing it says counts, and the game stays', async () => {
    // What a browser sends for fetch('http://127.0.0.1:<port>', { method: 'POST', mode: 'no-cors', body })
    const post = (port, body) => new Promise((done) => {
        const s = net.connect(port, '127.0.0.1', () => {
            s.write(`POST / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\n\r\n`);
            setTimeout(() => s.write(body), 30);
        });
        let got = '';
        s.on('data', (d) => { got += d; });
        s.on('error', () => {});
        s.on('close', () => done(got));
        setTimeout(() => s.destroy(), 600);
    });
    const free = async () => { const s = net.createServer(); const p = await listen(s); await new Promise((r) => s.close(r)); return p; };

    const events = [], port = await free();
    const c = createConnector({ getSettings: () => ({ enabled: true, mode: 'listen', port }), getSecret: () => 'modpass', onEvent: (e) => events.push(e.name) });
    await c.configure();
    const nul = String.fromCharCode(0);
    const game = net.connect(port, '127.0.0.1');
    await wait(350);
    const heard = await post(port, `${nul}${JSON.stringify({ type: RESP.genericEvent, eventType: 'boss' })}${nul}${JSON.stringify({ type: RESP.login })}${nul}`);
    assert.deepEqual(events, [], 'no event of a game');
    assert.ok(!heard.includes('modpass'), 'and no password');
    assert.equal(c.status().mods.length, 1, 'the game is still there');
    game.write(encodeMessage({ type: RESP.genericEvent, eventType: 'boss' }));
    await wait(50);
    assert.deepEqual(events, ['boss']);
    game.destroy();
    await c.close();

    const port2 = await free();
    const b = createBizhawkBridge({ getSettings: () => ({ enabled: true, port: port2 }) });
    await b.configure();
    const script = net.connect(port2, '127.0.0.1');
    let gone = false;
    script.on('close', () => { gone = true; });
    script.write(frame('hello'));
    await wait(50);
    await post(port2, frame('poll'));
    assert.equal(gone, false, 'the emulator keeps its place');
    const answer = b.run({ command: 'pause' });
    script.once('data', () => script.write(frame('ok')));
    script.write(frame('poll'));
    assert.deepEqual(await answer, { answer: 'ok' });
    script.destroy();
    await b.close();
});

test('the Games wiring: capabilities, steps, everything off by default, the script ships, no password in the view', async () => {
    assert.deepEqual(DEFAULTS.games.servers, []);
    assert.equal(DEFAULTS.games.retroarch.enabled, false);
    assert.equal(DEFAULTS.games.bizhawk.enabled, false);
    assert.equal(DEFAULTS.games.connector.enabled, false);
    const store = { settings: JSON.parse(JSON.stringify(DEFAULTS)), secrets: new Map() };
    const config = {
        get: () => store.settings,
        update: (p) => { for (const [k, v] of Object.entries(p)) store.settings[k] = { ...store.settings[k], ...v }; },
        getSecret: (n) => store.secrets.get(n) || null, setSecret: (n, v) => { if (v == null) store.secrets.delete(n); else store.secrets.set(n, v); },
    };
    const handlers = new Map();
    const games = createGames({ config, scriptPath: path.join(__dirname, '..', 'assets', 'bizhawk', 'certifried-bizhawk.lua') });
    games.ipc((ch, fn) => handlers.set(ch, fn));
    assert.deepEqual(games.capabilities(), ['gameserver', 'emulator', 'gameconnector']);
    assert.deepEqual(Object.keys(games.handlers()).sort(), ['game.effect', 'game.emulator', 'game.rcon']);
    const { server } = await handlers.get('games:saveServer')({ server: { name: 'My MC', game: 'minecraft', host: '127.0.0.1' }, password: 'hunter2' });
    assert.equal(store.secrets.get(`dev:rcon:${server.id}`), 'hunter2');
    assert.ok(!JSON.stringify(store.settings).includes('hunter2'), 'the password is not in the settings file');
    const v = games.view();
    assert.equal(v.servers[0].hasPassword, true);
    assert.ok(!JSON.stringify(v).includes('hunter2'), 'the window never gets the password back');
    await assert.rejects(games.handlers()['game.emulator']({ emulator: 'retroarch', command: 'pause' }), (e) => e.code === 'off');
    await handlers.get('games:removeServer')({ id: server.id });
    assert.equal(store.secrets.size, 0, 'removing a server forgets its password');
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'assets', 'bizhawk', 'certifried-bizhawk.lua')));
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    assert.ok(pkg.build.asarUnpack.includes('assets/bizhawk/**/*'), 'BizHawk needs the script as a real file');
    for (const f of ['emulators.js', 'connector.js']) {
        const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'games', f), 'utf8').replace(/\/\*[^]*?\*\//g, '');
        for (const h of src.match(/'\d+\.\d+\.\d+\.\d+'/g) || []) assert.equal(h, "'127.0.0.1'", `${f}: this PC only`);
    }
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'games.js'), 'utf8');
    assert.ok(!/innerHTML/.test(html), 'the Games tab writes text only');
    await games.close();
});
