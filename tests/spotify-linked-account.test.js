/*
 * A member's own Spotify account from linking to unlinking (core/spotify-connect-manager.js). go-librespot is a small
 * stand-in that answers the way it does, in a folder of its own: no Spotify account and no network is touched.
 * The sign-in is kept encrypted in the database; its plain copy, which go-librespot needs, exists only while it runs.
 */
import './fixtures/test-log-dir.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotify-linked-'));
const bin = path.join(dir, 'go-librespot');
fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs'), http = require('node:http'), path = require('node:path');
const dir = process.argv[3], signIn = path.join(dir, 'state.json');
const port = Number(/port: (\\d+)/.exec(fs.readFileSync(path.join(dir, 'config.yml'), 'utf8'))[1]);
http.createServer((req, res) => {
    if (req.url.startsWith('/login')) fs.writeFileSync(signIn, JSON.stringify({ username: 'robin', data: 'made-up-sign-in-'.repeat(5) }));
    res.end(JSON.stringify({ username: 'robin' }));
}).listen(port, '127.0.0.1', () => { if (!fs.existsSync(signIn)) console.log('visit the following link: http://127.0.0.1:' + port + '/authorize'); });
setTimeout(() => process.exit(), 60000);   // never left behind, whatever happens to the test
`, { mode: 0o755 });
process.env.SPOTIFY_GLR_BIN = bin;
process.env.SPOTIFY_ACCOUNTS_DIR = path.join(dir, 'accounts');
process.env.SPOTIFY_USER_IDLE_MS = '2000';   // starting one takes about 0.6 s
process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);
const pool = (await import('../utils/db.js')).default;
const spotify = await import('../core/spotify-connect-manager.js');

const ROBIN = '100000000000000001', ID = `u_${ROBIN}`;
const signInFile = path.join(dir, 'accounts', ID, 'state.json');
const links = new Map();   // spotify_links: user_id -> credentials
pool.execute = pool.query = async (q, p = []) => {
    if (/^\s*INSERT INTO spotify_links/.test(q)) links.set(p[0], p[1]);
    if (/^\s*DELETE FROM `?spotify_links/.test(q)) links.delete(p[0]);
    if (/information_schema/.test(q)) return [[{ t: 'spotify_links', c: 'user_id' }]];   // the only table there is
    return [/FROM spotify_links/.test(q) && links.has(p[0]) ? [{ credentials: links.get(p[0]) }] : []];
};
const until = async (what, done) => { for (let i = 0; i < 100; i++) { if (done()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail(`waited 5 s: ${what}`); };
test.after(() => { spotify.releaseGuild('g1'); return spotify.unlink(ROBIN).finally(() => fs.rmSync(dir, { recursive: true, force: true })); });

async function link() {
    const url = new URL(await spotify.startLink(ROBIN));
    return spotify.finishLink(ROBIN, `http://127.0.0.1:${url.port}/login?code=abc`);
}

test('linking: the sign-in is stored encrypted, and no plain copy stays behind', async () => {
    assert.deepEqual(await link(), { username: 'robin' });
    assert.ok(links.has(ROBIN));
    assert.doesNotMatch(links.get(ROBIN), /made-up-sign-in/);
    assert.equal(fs.existsSync(signInFile), false);
});

test('playing: their own account starts once, stays while it plays, and is signed out when idle', async () => {
    const session = await spotify.getSessionForUser(ROBIN);
    assert.equal(session.id, ID);
    assert.match(fs.readFileSync(signInFile, 'utf8'), /made-up-sign-in/, 'go-librespot reads it here');
    assert.equal(spotify.acquire(session, 'g1'), true);
    await new Promise((r) => setTimeout(r, 2300));                            // longer than the idle time
    assert.equal(await spotify.getSessionForUser(ROBIN), session, 'the next song uses the same one');
    spotify.releaseGuild('g1');
    await until('signed out when idle', () => !spotify.getSession(ID));
    assert.equal(fs.existsSync(signInFile), false, 'and the plain copy is gone');
});

test('unlinking during a song: the song may end, no other one starts, and nothing of the sign-in is left', async () => {
    const session = await spotify.getSessionForUser(ROBIN);
    spotify.acquire(session, 'g1');
    await spotify.unlink(ROBIN);
    assert.equal(spotify.getSession(ID), session, 'the running song is not cut off');
    assert.equal(await spotify.getSessionForUser(ROBIN), null);
    spotify.releaseGuild('g1');
    await until('stopped after the song', () => !spotify.getSession(ID));
    assert.equal(fs.existsSync(signInFile), false);
    assert.equal(links.size, 0);
});

test('/privacy delete: the link goes, and so does a plain copy a hard restart left behind', async () => {
    const privacy = await import('../core/privacy-manager.js');
    const nothing = { deleteFor: async () => ({ deleted: {}, anonymised: {} }), viewerAccounts: async () => [] };
    privacy.setGamePrivacyForTests(nothing);
    privacy.setStreamBotPrivacyForTests(nothing);
    await link();
    fs.writeFileSync(signInFile, 'made-up-sign-in');
    const { failed } = await privacy.deleteUserData(ROBIN);
    assert.deepEqual([links.size, fs.existsSync(signInFile)], [0, false]);
    assert.ok(!failed.includes('spotify_sign_in'));
});
