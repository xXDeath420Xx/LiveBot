// Greenhouse Tycoon (cfx v2) replaced CertiFried Tycoon on 2026-11-19, and the old game's code is gone (2026-12-29).
//   - The module with the answers for its addresses (services/cfx/integrations/cutover.js): 301 for pages, 410 for API
//     calls, files and WebSockets, with its switch GREENHOUSE_LIVE.
//   - The dashboard gives those answers whatever the switch says: there is no old game left to serve instead.
//   - /arcade cfx (removed from the command, H-650; core/retired-commands.js) and the !cfx chat commands say where the
//     game went.
//   - Nothing in the code imports the old game, starts it or keeps a page for it.
// No database tables are created here.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
    isGreenhouseLive, oldGameAnswer, oldGameRoutes, refuseOldGameUpgrade, oldGameMovedMessage, greenhouseUrl, GREENHOUSE_PATH
} from '../../../services/cfx/integrations/cutover.js';
import { closePool } from './_helpers.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (f) => fs.readFileSync(path.join(repo, f), 'utf8');
const saved = { live: process.env.GREENHOUSE_LIVE };

function setLive(value) {
    if (value === undefined) delete process.env.GREENHOUSE_LIVE; else process.env.GREENHOUSE_LIVE = value;
}

after(async () => {
    setLive(saved.live);
    await closePool();
});

/** The mount line of dashboard/server.js, run here as it stands there: the old addresses first, then everything else. */
async function dashboardApp() {
    const mounts = read('dashboard/server.js').match(/^ {4}app\.use\(oldGameRoutes\(.*\)\);$/gm) || [];
    assert.equal(mounts.length, 1, 'dashboard/server.js mounts the old addresses once');
    const app = express();
    new Function('app', 'oldGameRoutes', 'process', mounts[0])(app, oldGameRoutes, process);
    app.get('/greenhouse', (req, res) => res.send('new game'));
    app.get('/games', (req, res) => res.send('games page'));
    app.use((req, res) => res.status(404).send('dashboard 404'));
    const server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function get(base, url, method = 'GET') {
    const res = await fetch(base + url, { method, redirect: 'manual' });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, location: res.headers.get('location'), cache: res.headers.get('cache-control'), json, text };
}

/** Raw WebSocket handshake; resolves with the first status line. */
function upgrade(base, url) {
    const { port } = new URL(base);
    return new Promise((resolve) => {
        const sock = net.connect(Number(port), '127.0.0.1', () => {
            sock.write(`GET ${url} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
        });
        let buf = '';
        sock.on('data', (d) => { buf += d.toString(); });
        sock.on('close', () => resolve(buf.split('\r\n')[0]));
        sock.on('error', () => resolve(buf.split('\r\n')[0] || 'error'));
        setTimeout(() => { sock.destroy(); }, 3000);
    });
}

describe('the flag', () => {
    test('only exactly "1" is on', () => {
        assert.equal(isGreenhouseLive({}), false);
        for (const v of ['', '0', 'true', 'yes', '01', 'on']) assert.equal(isGreenhouseLive({ GREENHOUSE_LIVE: v }), false, v);
        assert.equal(isGreenhouseLive({ GREENHOUSE_LIVE: '1' }), true);
        assert.equal(isGreenhouseLive({ GREENHOUSE_LIVE: ' 1 ' }), true);
    });

    test('the moved message names the new game and its address, in neutral words', () => {
        assert.equal(greenhouseUrl({}), 'https://certifriedmultitool.com/greenhouse');
        assert.equal(greenhouseUrl({ CFX2_PUBLIC_URL: 'https://example.test/' }), 'https://example.test/greenhouse');
        const m = oldGameMovedMessage({});
        assert.match(m, /Greenhouse Tycoon/);
        assert.ok(m.endsWith('https://certifriedmultitool.com/greenhouse'));
    });

    test('which old address gets a 301 and which a 410', () => {
        const cases = [
            ['GET', '/game', 301], ['GET', '/game/', 301], ['GET', '/game?signin=discord', 301], ['GET', '/game/session/discord', 301],
            ['HEAD', '/game', 301], ['GET', '/cfx', 301], ['GET', '/cfx/', 301], ['GET', '/cfx/panel.html', 301],
            ['GET', '/cfx-api/game', 301], ['GET', '/cfx-api/', 301],
            ['GET', '/cfx/api/v1/status', 410], ['POST', '/cfx/api/v1/grow/plant', 410], ['GET', '/cfx-api/api/v1/game/state', 410],
            ['GET', '/cfx/dist/app.js', 410], ['GET', '/cfx/health', 410], ['GET', '/cfx-api/ws', 410], ['POST', '/game', 410]
        ];
        for (const [m, u, s] of cases) assert.equal(oldGameAnswer(m, u)?.status, s, `${m} ${u}`);
        for (const u of ['/', '/greenhouse', '/games', '/gamer', '/cfxx', '/gh-api/api/v2/health', '/privacy']) {
            assert.equal(oldGameAnswer('GET', u), null, `${u} is not the old game`);
        }
        // the old game server: everything is the old game
        assert.equal(oldGameAnswer('GET', '/', { scope: 'all' }).status, 301);
        assert.equal(oldGameAnswer('GET', '/api/v1/status', { scope: 'all' }).status, 410);
        assert.equal(oldGameAnswer('GET', '/dist/app.js', { scope: 'all' }).status, 410);
        assert.equal(oldGameAnswer('GET', '/health', { scope: 'all' }).status, 410);
    });
});

describe('dashboard routes', () => {
    test('pages 301 to /greenhouse (cached a day), API and files 410 with the new address, whatever the switch says', async () => {
        for (const live of [undefined, '0', '1']) {
            setLive(live);
            const { server, base } = await dashboardApp();
            try {
                for (const u of ['/game', '/game/', '/game?signin=discord', '/game/session/discord', '/cfx', '/cfx/', '/cfx-api/game']) {
                    const r = await get(base, u);
                    assert.equal(r.status, 301, `${u} with ${live}`);
                    assert.equal(r.location, GREENHOUSE_PATH, u);
                    assert.equal(r.cache, 'public, max-age=86400', u);
                }
                for (const [m, u] of [['GET', '/cfx/api/v1/status'], ['POST', '/cfx/api/v1/grow/plant'], ['GET', '/cfx-api/api/v1/game/state'], ['GET', '/cfx/dist/app.js'], ['DELETE', '/game']]) {
                    const r = await get(base, u, m);
                    assert.equal(r.status, 410, `${m} ${u} with ${live}`);
                    assert.equal(r.json.error.code, 'MOVED');
                    assert.equal(r.json.error.url, 'https://certifriedmultitool.com/greenhouse');
                    assert.equal(r.cache, 'no-store');
                }
                assert.equal((await get(base, '/greenhouse')).text, 'new game');
                assert.equal((await get(base, '/games')).text, 'games page');
                assert.equal((await get(base, '/nothing-here')).text, 'dashboard 404');
            } finally {
                server.close();
                setLive(undefined);
            }
        }
    });

    test('they are answered before the session, the rate limiter and the body parsers', () => {
        const src = read('dashboard/server.js');
        const at = src.indexOf('app.use(oldGameRoutes(');
        for (const later of ['app.use(sessionMiddleware', 'app.use(globalLimiter', 'app.use(express.json(', 'app.use(greenhouseRouter())']) {
            const i = src.indexOf(later);
            if (i !== -1) assert.ok(at < i, `before ${later}`);
        }
        assert.ok(src.indexOf('app.use(greenhouseRouter())') > at, 'the new game is mounted');
    });
});

describe('the module on its own', () => {
    test('scope "all": every page 301, everything else 410, upgrades 410; switch off: untouched', async () => {
        const app = express();
        app.use(oldGameRoutes({ scope: 'all' }));
        app.use((req, res) => res.send('old page'));
        const server = http.createServer(app);
        server.on('upgrade', (req, socket) => {
            if (refuseOldGameUpgrade(req, socket, { scope: 'all' })) return;
            socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n');
        });
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${server.address().port}`;
        try {
            setLive(undefined);
            assert.equal((await get(base, '/game')).text, 'old page');
            assert.equal((await get(base, '/api/v1/status')).text, 'old page');
            assert.match(await upgrade(base, '/ws'), /101/);
            setLive('1');
            for (const u of ['/', '/game', '/cfx/', '/cfx-api/game']) assert.equal((await get(base, u)).status, 301, u);
            for (const u of ['/api/v1/status', '/cfx-api/api/v1/game/state', '/dist/app.js', '/health', '/cfx/standalone.js']) assert.equal((await get(base, u)).status, 410, u);
            assert.match(await upgrade(base, '/ws'), /410/);
            assert.match(await upgrade(base, '/cfx-api/ws'), /410/);
        } finally {
            server.close();
            setLive(undefined);
        }
    });
});

describe('Discord and chat commands', () => {
    function fakeInteraction() {
        const calls = [];
        return {
            calls,
            deferred: false,
            replied: false,
            user: { id: '000000000000000551', username: 'tester', displayAvatarURL: () => null },
            guild: null,
            options: { getString: () => null, getInteger: () => null },
            reply: async (m) => { calls.push(['reply', m]); },
            editReply: async (m) => { calls.push(['editReply', m]); },
            deferReply: async () => { calls.push(['deferReply']); }
        };
    }

    test('/arcade cfx: removed from /arcade (H-650); every old subcommand answers once with the new link', async () => {
        const arcade = (await import('../../../commands/games/arcade.js')).default;
        const groups = arcade.data.toJSON().options.filter(o => o.type === 2).map(o => o.name);
        assert.ok(!groups.includes('cfx'), 'no cfx group any more');
        assert.ok(groups.includes('greenhouse'), 'the greenhouse group stays');
        assert.equal(fs.existsSync(path.join(repo, 'commands/games/arcade-cfx-handler.js')), false);

        const { retiredMessage, replyRetired } = await import('../../../core/retired-commands.js');
        for (const live of [undefined, '1']) {
            setLive(live);
            for (const sub of ['stats', 'daily', 'leaderboard', 'market', 'sell', 'play']) {
                assert.equal(retiredMessage(`/arcade cfx ${sub}`), oldGameMovedMessage(), `${sub}: typed as text`);
                assert.equal(retiredMessage(['arcade', 'cfx', sub]), oldGameMovedMessage(), `${sub}: as words`);
                const i = fakeInteraction();
                await replyRetired(i, `arcade cfx ${sub}`);
                assert.equal(i.calls.length, 1, `${sub}: one answer`);
                assert.equal(i.calls[0][0], 'reply');
                assert.equal(i.calls[0][1].content, oldGameMovedMessage());
            }
        }
        setLive(undefined);
    });

    test('the five !cfx chat commands say the same line; a chat that takes no message is no error', async () => {
        const { commandHandlers } = await import('../../../services/certifried-bot/command-registry.js');
        for (const name of ['cfx', 'cfxdaily', 'cfxmarket', 'cfxleaderboard', 'cfxsell']) {
            const said = [];
            await commandHandlers[name]({ username: 'u', userId: '1', reply: async (m) => said.push(m), profile: null, args: ['x'] });
            assert.deepEqual(said, [oldGameMovedMessage()], name);
        }
        await commandHandlers.cfx({ reply: async () => { throw new Error('banned'); } });
    });
});

describe('the old game is gone from the code', () => {
    test('its folders, scripts and jobs are gone and nothing names them', () => {
        for (const f of ['services/certifried-extension', 'frontend/certifried-extension', 'run-migration.js', 'scripts/run-cfx-migrations.js']) {
            assert.equal(fs.existsSync(path.join(repo, f)), false, f);
        }
        const names = /certifried-extension|certiFriedExtension|cfxProxy|attachCfxUpgrade|cfxDiscordSession|cfx:(?:build|watch)|CFX_FROZEN/;
        const found = [];
        const walk = (dir) => {
            for (const e of fs.readdirSync(path.join(repo, dir), { withFileTypes: true })) {
                if (['node_modules', 'public', 'dist', 'data'].includes(e.name) || e.name.startsWith('.')) continue;
                const f = `${dir}/${e.name}`;
                if (e.isDirectory()) walk(f);
                else if (/\.(?:js|mjs|cjs|ejs|sh)$/.test(e.name) && names.test(read(f))) found.push(f);
            }
        };
        for (const dir of ['commands', 'core', 'dashboard', 'events', 'handlers', 'interactions', 'jobs', 'scripts', 'services', 'utils']) walk(dir);
        for (const f of ['index.js', 'package.json', 'ecosystem.config.cjs']) if (fs.existsSync(path.join(repo, f)) && names.test(read(f))) found.push(f);
        assert.deepEqual(found, []);
    });

    test('the old page partial and its API route are removed; ?page=cfx still opens the Greenhouse page', async () => {
        assert.equal(fs.existsSync(path.join(repo, 'dashboard/views/partials/manage/cfx.ejs')), false);
        assert.equal(fs.existsSync(path.join(repo, 'dashboard/routes/api/features/cfx.js')), false);
        const api = read('dashboard/routes/api/index.js');
        assert.ok(!api.includes("features/cfx.js"));
        assert.ok(!api.includes("'/guilds/:guildId/cfx'"));
        assert.ok(api.includes("'/guilds/:guildId/greenhouse'"));
        const { PAGE_ALIASES } = await import('../../../core/manage-nav.js');
        assert.equal(PAGE_ALIASES.cfx, 'greenhouse');
        assert.match(read('dashboard/views/manage-tailwind.ejs'), /'cfx': \{ partial: 'greenhouse'/);
    });
});
