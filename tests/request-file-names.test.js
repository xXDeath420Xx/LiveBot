import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createCanvas, loadImage } from 'canvas';
import { PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import { processBackgroundUpload, deleteCustomBackground } from '../utils/image-processing.js';
import { generateRankCard } from '../utils/rank-card-generator.js';
import rankcard from '../dashboard/routes/api/features/rankcard.js';
import events from '../dashboard/routes/api/features/scheduled-events.js';

/*
 * What a request names is never taken as a file of this server or as an address to open: the person whose rank card it is, the preset
 * behind a card, the cover of an event. The cards are kept in folders below the one the bot runs in, so this runs in a folder of its own.
 * private.png lies in it: nothing here may show, change or delete it.
 */

const G = '100000000000000001', USER = '200000000000000001';
const home = process.cwd();
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rfn-')));
const plain = (colour) => { const c = createCanvas(40, 20), x = c.getContext('2d'); x.fillStyle = colour; x.fillRect(0, 0, 40, 20); return c.toBuffer('image/png'); };
const PRIVATE = plain('#ff0000'), GREEN = plain('#00ff00');
const untouched = () => assert.deepEqual(fs.readFileSync('private.png'), PRIVATE, 'the private picture is as it was');

let asked;
const realExecute = pool.execute;
test.before(() => {
    process.chdir(tmp);
    fs.mkdirSync('assets/rank-presets', { recursive: true });
    fs.writeFileSync('assets/rank-presets/forest.png', GREEN);
    pool.execute = async (sql) => { asked.push(sql.trim().split(/\s+/)[0]); return [[]]; };
});
test.beforeEach(() => { asked = []; fs.writeFileSync('private.png', PRIVATE); });
test.after(() => { process.chdir(home); pool.execute = realExecute; fs.rmSync(tmp, { recursive: true, force: true }); });

/** One of the dashboard's API routers on a loopback address. */
async function api(router, run, guild = null) {
    const app = express();
    app.use('/api/guilds/:guildId/x', express.json({ limit: '1mb' }), (req, res, next) => { req.guildObject = guild; req.user = { id: '7' }; next(); }, router);
    const srv = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    try {
        return await run(async (method, url, body) => {
            const json = body && !(body instanceof FormData);
            const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/guilds/${G}/x${url}`,
                { method, headers: json ? { 'Content-Type': 'application/json' } : {}, body: json ? JSON.stringify(body) : body });
            return { status: r.status, body: await r.json() };
        });
    } finally { srv.close(); srv.closeAllConnections?.(); }
}
const picture = () => { const f = new FormData(); f.append('background', new Blob([GREEN], { type: 'image/png' }), 'b.png'); return f; };

test('a rank card background is saved for a person, not at a path', async () => {
    await processBackgroundUpload(GREEN, G, USER);
    const own = path.join('data', 'rank-backgrounds', G, `${USER}.png`);
    assert.ok(fs.existsSync(own));
    for (const who of ['../../../private', '../private', '/tmp/x', '', undefined, `${USER}/../x`]) {
        await assert.rejects(processBackgroundUpload(GREEN, G, who), /two Discord ids/, String(who));
        assert.throws(() => deleteCustomBackground(G, who), /two Discord ids/, String(who));
    }
    assert.throws(() => deleteCustomBackground('..', USER), /two Discord ids/);
    untouched();
    assert.equal(deleteCustomBackground(G, USER), true);
    assert.equal(fs.existsSync(own), false);
});

test('the dashboard says so, and touches neither a file nor the settings', async () => {
    await api(rankcard, async (call) => {
        for (const [method, url, body] of [['POST', '/background', picture()], ['DELETE', '/settings'], ['PUT', '/settings', {}], ['GET', '/settings']]) {
            const r = await call(method, `${url}?userId=${encodeURIComponent('../../../private')}`, body);
            assert.deepEqual([r.status, r.body.error], [400, 'userId must be the id of a Discord user'], `${method} ${url}`);
        }
        assert.deepEqual(asked, []);
        untouched();
        assert.equal((await call('POST', `/background?userId=${USER}`, picture())).status, 200);
        assert.ok(fs.existsSync(path.join('data', 'rank-backgrounds', G, `${USER}.png`)));
        assert.equal((await call('DELETE', `/settings?userId=${USER}`)).status, 200);
    });
});

test('a preset is a name, not a way to another picture', async () => {
    fs.writeFileSync('avatar.png', GREEN);
    const corner = async (background_value) => {
        const card = await generateRankCard({ username: 'robin', displayAvatarURL: () => 'avatar.png' }, { xp: 1, level: 1, rank: 1, xpForNextLevel: 100 }, null,
            { background_type: 'preset', background_value, overlay_opacity: 0 });
        const c = createCanvas(934, 282), x = c.getContext('2d');
        x.drawImage(await loadImage(card), 0, 0);
        return [...x.getImageData(932, 1, 1, 1).data.slice(0, 3)];
    };
    assert.deepEqual(await corner('forest'), [0, 255, 0], 'a preset is drawn');
    assert.notDeepEqual(await corner('../../private'), [255, 0, 0]);
});

test('the cover of an event is an uploaded picture; an address or a file name never reaches discord.js', async () => {
    const made = [];
    const guild = {
        id: G, members: { me: { id: '9', permissions: new PermissionsBitField(['CreateEvents', 'ManageEvents']), roles: { highest: { name: 'bot', position: 5 } } } }, channels: { cache: new Map() },
        scheduledEvents: { fetch: async (id) => ({ id, creatorId: '9' }), create: async (o) => { made.push(o.image); return { id: '1' }; }, edit: async (id, o) => { made.push(o.image); return { id }; } },
    };
    const soon = new Date(Date.now() + 864e5).toISOString();
    const event = { name: 'Game night', scheduledStartTime: soon, scheduledEndTime: soon, entityType: 3, entityMetadata: { location: 'Park' } };
    const cover = `data:image/png;base64,${GREEN.toString('base64')}`;
    await api(events, async (call) => {
        for (const image of ['http://127.0.0.1:1/x.png', 'https://example.com/x.png', 'private.png', '/etc/hostname', 'data:text/html;base64,AAAA', [cover], { a: 1 }, 7]) {
            for (const [method, url] of [['POST', '/'], ['PATCH', '/500000000000000001']]) {
                const r = await call(method, url, { ...event, image });
                assert.equal(r.status, 400, `${method} ${JSON.stringify(image)}`);
                assert.match(r.body.error, /uploaded PNG, JPEG, GIF or WebP/);
            }
        }
        assert.deepEqual(made, [], 'Discord was not asked');
        assert.equal((await call('POST', '/', { ...event, image: cover })).status, 200);
        assert.equal((await call('PATCH', '/500000000000000001', { image: null })).status, 200);
        assert.deepEqual(made, [cover, null]);
    }, guild);
});
