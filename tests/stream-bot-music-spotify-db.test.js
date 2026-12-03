import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { makeTables, makeProfile, fakeEncryption } from './fixtures/stream-bot-tables.js';
import { spotifyAccountsDdl, SPOTIFY_ACCOUNT_TABLES } from '../migrations/524_stream_bot_spotify_accounts.js';
import { createSpotifyAccounts } from '../core/stream-bot/music/spotify-web.js';
import { musicExport, spotifyAccountDelete } from '../core/stream-bot/music/privacy.js';

/*
 * The Spotify Web API link's table (migration 524, stream_bot_spotify_accounts) on throwaway tables: the SQL rows of
 * core/stream-bot/music/spotify-web.js (link, refresh, revoke, unlink), one row per profile, the tokens only encrypted,
 * the /privacy export without tokens, the delete count, and the ON DELETE CASCADE with the profile. Spotify is a fake.
 */
let T, store;
test.before(async () => {
    T = await makeTables(pool, 's');
    for (const sql of spotifyAccountsDdl(T.prefix)) await pool.query(sql);
    store = T.store;
});
test.after(async () => {
    for (const n of [...SPOTIFY_ACCOUNT_TABLES].reverse()) await pool.query(`DROP TABLE IF EXISTS \`${T.prefix}${n}\``);
    await T.drop();
    await pool.end().catch(() => {});
});

const clock = { t: Date.parse('2026-12-01T18:00:00Z') };
function http() {
    let n = 0;
    return async (req) => {
        if (req.url === 'https://accounts.spotify.com/api/token') {
            if (req.form.grant_type === 'authorization_code') return { status: 200, data: { access_token: 'AT-0', refresh_token: 'RT-0', expires_in: 3600, scope: 'user-read-recently-played' } };
            if (req.form.refresh_token === 'RT-dead') return { status: 400, data: { error: 'invalid_grant' } };
            n++;
            return { status: 200, data: { access_token: `AT-${n}`, refresh_token: `RT-${n}`, expires_in: 3600 } };
        }
        if (req.url === 'https://api.spotify.com/v1/me') return { status: 200, data: { id: 'maplehollow', display_name: 'Maple Hollow' } };
        return { status: 404, data: null };
    };
}

test('link, refresh, unlink and privacy on the real table', async () => {
    const p = await makeProfile(store);
    const acc = createSpotifyAccounts({ db: pool, prefix: T.prefix, encryption: fakeEncryption, http: http(), now: () => clock.t, clientId: 'cid', clientSecret: 'cs' });
    await acc.link(p.id, { code: 'c', redirectUri: 'https://x/cb' });
    await acc.link(p.id, { code: 'c', redirectUri: 'https://x/cb' });   // again: the same row is replaced
    const [rows] = await pool.query(`SELECT * FROM \`${T.prefix}spotify_accounts\` WHERE profile_id = ?`, [p.id]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].spotify_user_id, 'maplehollow');
    assert.equal(JSON.stringify(rows[0]).includes('AT-0') || JSON.stringify(rows[0]).includes('RT-0'), false, 'tokens only encrypted');
    assert.equal(await acc.accessToken(p.id), 'AT-0');
    clock.t += 3600_000;
    assert.equal(await acc.accessToken(p.id), 'AT-1', 'refreshed and saved');
    assert.equal(await acc.accessToken(p.id), 'AT-1', 'read back from the row');
    const st = await acc.status(p.id);
    assert.equal(st.linked, true);
    assert.equal(st.displayName, 'Maple Hollow');

    const ex = await musicExport(pool, { profileId: p.id, accounts: [], prefix: T.prefix, playLogTable: `${T.prefix}no_play_log` });
    const row = ex.tables[`${T.prefix}spotify_accounts`][0];
    assert.equal(row.spotify_user_id, 'maplehollow');
    assert.equal(/AT-|RT-|_enc/.test(JSON.stringify(ex.tables[`${T.prefix}spotify_accounts`])), false, 'no token in the export');

    // Spotify took the access back: marked revoked, not deleted silently.
    await pool.query(`UPDATE \`${T.prefix}spotify_accounts\` SET refresh_enc = ?, expires_ms = 0 WHERE profile_id = ?`, [JSON.stringify(fakeEncryption.encrypt('RT-dead')), p.id]);
    assert.equal(await acc.accessToken(p.id), null);
    assert.equal((await acc.status(p.id)).status, 'revoked');

    assert.equal(await acc.unlink(p.id), true);
    assert.equal((await acc.status(p.id)).linked, false);

    await acc.link(p.id, { code: 'c', redirectUri: 'https://x/cb' });
    assert.deepEqual(await spotifyAccountDelete(pool, p.id, T.prefix), { [`${T.prefix}spotify_accounts`]: 1 });
    await acc.link(p.id, { code: 'c', redirectUri: 'https://x/cb' });
    await pool.query(`DELETE FROM \`${T.prefix}profiles\` WHERE id = ?`, [p.id]);
    const [[left]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${T.prefix}spotify_accounts\` WHERE profile_id = ?`, [p.id]);
    assert.equal(Number(left.n), 0, 'deleted with the profile (ON DELETE CASCADE)');
});
