import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createStudioAppAuthRouter, redirectUri, BASE_PATH } from '../dashboard/routes/auth-studio-app.js';

/*
 * The CertiFried Studio app's Twitch sign-in server (dashboard/routes/auth-studio-app.js), driven over HTTP the way the app's
 * OBS sign-in code calls it (frontend/oauth/OAuth.cpp: a form POST, every answer read as JSON, any HTTP error = "no answer").
 * A fake axios stands in for Twitch; nothing leaves this process.
 */
const ENV = { TWITCH_CLIENT_ID: 'cfclientid123', TWITCH_CLIENT_SECRET: 'cfsecret456', DASHBOARD_URL: 'https://certifriedmultitool.com/' };
const quietLog = { info() {}, warn() {}, error() {} };

function twitchError(status, message) {
    const e = new Error(`Request failed with status code ${status}`);
    e.response = { status, data: { status, message } };
    return e;
}

async function serve(deps, fn) {
    const app = express();
    app.use('/', createStudioAppAuthRouter({ log: quietLog, env: ENV, ...deps }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try { return await fn(base); } finally { server.close(); }
}

const postForm = (base, fields) => fetch(`${base}${BASE_PATH}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
});

test('redirect sends the sign-in window to Twitch with CertiFried\'s app, the registered callback and only the stream-key scope', async () => {
    await serve({}, async (base) => {
        const r = await fetch(`${base}${BASE_PATH}/redirect`, { redirect: 'manual' });
        assert.equal(r.status, 302);
        const to = new URL(r.headers.get('location'));
        assert.equal(to.origin + to.pathname, 'https://id.twitch.tv/oauth2/authorize');
        assert.equal(to.searchParams.get('client_id'), 'cfclientid123');
        assert.equal(to.searchParams.get('redirect_uri'), 'https://certifriedmultitool.com/auth/studio-app/v1/twitch/callback');
        assert.equal(to.searchParams.get('response_type'), 'code');
        assert.equal(to.searchParams.get('scope'), 'channel:read:stream_key');
        assert.equal(to.searchParams.get('force_verify'), 'true');
        assert.equal(r.headers.get('cache-control'), 'no-store');
    });
});

test('the callback URL starts with the app\'s OAUTH_BASE_URL, as OAuthLogin::urlChanged requires', () => {
    assert.ok(redirectUri(ENV).startsWith('https://certifriedmultitool.com/auth/studio-app/'));
});

test('callback: a code gets a plain "close this window" page that leaks no Referer and is not cached', async () => {
    await serve({}, async (base) => {
        const r = await fetch(`${base}${BASE_PATH}/callback?code=abc123&scope=channel%3Aread%3Astream_key`);
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
        assert.equal(r.headers.get('cache-control'), 'no-store');
        assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
        const html = await r.text();
        assert.match(html, /Signed in to Twitch/);
        assert.doesNotMatch(html, /abc123/);
    });
});

test('callback: a refusal says it was cancelled and escapes Twitch\'s text', async () => {
    await serve({}, async (base) => {
        const r = await fetch(`${base}${BASE_PATH}/callback?error=access_denied&error_description=%3Cscript%3Ex%3C%2Fscript%3E`);
        const html = await r.text();
        assert.match(html, /Twitch sign-in was cancelled/);
        assert.doesNotMatch(html, /<script>/);
        assert.match(html, /&lt;script&gt;/);
    });
});

test('token: an authorization code is exchanged with the server-side secret and the registered redirect URI', async () => {
    const calls = [];
    const http = { post: async (url, body, opts) => { calls.push({ url, opts }); return { data: { access_token: 'acc', refresh_token: 'ref', expires_in: 14400, scope: ['channel:read:stream_key'], token_type: 'bearer' } }; } };
    await serve({ http }, async (base) => {
        const r = await postForm(base, { action: 'redirect', client_id: 'cfclientid123', grant_type: 'authorization_code', code: 'thecode' });
        assert.equal(r.status, 200);
        assert.deepEqual(await r.json(), { access_token: 'acc', refresh_token: 'ref', expires_in: 14400 });
        assert.equal(r.headers.get('cache-control'), 'no-store');
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://id.twitch.tv/oauth2/token');
    assert.deepEqual(calls[0].opts.params, {
        client_id: 'cfclientid123', client_secret: 'cfsecret456', grant_type: 'authorization_code', code: 'thecode',
        redirect_uri: 'https://certifriedmultitool.com/auth/studio-app/v1/twitch/callback',
    });
});

test('token: a refresh token is refreshed', async () => {
    const calls = [];
    const http = { post: async (url, body, opts) => { calls.push(opts.params); return { data: { access_token: 'acc2', refresh_token: 'ref2', expires_in: 13000 } }; } };
    await serve({ http }, async (base) => {
        const r = await postForm(base, { action: 'redirect', client_id: 'cfclientid123', grant_type: 'refresh_token', refresh_token: 'oldref' });
        assert.deepEqual(await r.json(), { access_token: 'acc2', refresh_token: 'ref2', expires_in: 13000 });
    });
    assert.deepEqual(calls[0], { client_id: 'cfclientid123', client_secret: 'cfsecret456', grant_type: 'refresh_token', refresh_token: 'oldref' });
});

test('token: Twitch refusing (bad code, or a refresh token from stock OBS\'s app) becomes invalid_grant with HTTP 200', async () => {
    const http = { post: async () => { throw twitchError(400, 'Invalid refresh token'); } };
    await serve({ http }, async (base) => {
        const r = await postForm(base, { action: 'redirect', client_id: 'cfclientid123', grant_type: 'refresh_token', refresh_token: 'obsref' });
        assert.equal(r.status, 200);
        assert.deepEqual(await r.json(), { error: 'invalid_grant', error_description: 'Invalid refresh token' });
    });
});

test('token: Twitch down becomes server_error with HTTP 200, not invalid_grant (the app must not drop the sign-in)', async () => {
    const http = { post: async () => { const e = new Error('timeout'); e.code = 'ECONNABORTED'; throw e; } };
    await serve({ http }, async (base) => {
        const r = await postForm(base, { action: 'redirect', client_id: 'cfclientid123', grant_type: 'refresh_token', refresh_token: 'ref' });
        assert.equal(r.status, 200);
        assert.equal((await r.json()).error, 'server_error');
    });
    const http5 = { post: async () => { throw twitchError(503, 'unavailable'); } };
    await serve({ http: http5 }, async (base) => {
        const r = await postForm(base, { action: 'redirect', client_id: 'cfclientid123', grant_type: 'authorization_code', code: 'c' });
        assert.equal((await r.json()).error, 'server_error');
    });
});

test('token: another app\'s client id, a missing code and an unknown grant are refused without calling Twitch', async () => {
    let called = 0;
    const http = { post: async () => { called++; return { data: {} }; } };
    await serve({ http }, async (base) => {
        assert.equal((await (await postForm(base, { client_id: 'someoneelse', grant_type: 'authorization_code', code: 'c' })).json()).error, 'invalid_client');
        assert.equal((await (await postForm(base, { client_id: 'cfclientid123', grant_type: 'authorization_code' })).json()).error, 'invalid_request');
        assert.equal((await (await postForm(base, { client_id: 'cfclientid123', grant_type: 'authorization_code', code: 'bad code!' })).json()).error, 'invalid_request');
        assert.equal((await (await postForm(base, { client_id: 'cfclientid123', grant_type: 'password' })).json()).error, 'unsupported_grant_type');
        assert.equal((await (await postForm(base, { client_id: 'cfclientid123', grant_type: 'refresh_token' })).json()).error, 'invalid_grant');
    });
    assert.equal(called, 0);
});

test('token: an answer without tokens is a server_error, and the server says so when it has no Twitch secret', async () => {
    const http = { post: async () => ({ data: { access_token: 'only' } }) };
    await serve({ http }, async (base) => {
        assert.equal((await (await postForm(base, { client_id: 'cfclientid123', grant_type: 'authorization_code', code: 'c' })).json()).error, 'server_error');
    });
    const app = express();
    app.use('/', createStudioAppAuthRouter({ log: quietLog, env: { TWITCH_CLIENT_ID: 'cfclientid123' } }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const r = await postForm(`http://127.0.0.1:${server.address().port}`, { client_id: 'cfclientid123', grant_type: 'authorization_code', code: 'c' });
        assert.equal(r.status, 200);
        assert.equal((await r.json()).error, 'server_error');
    } finally { server.close(); }
});

test('nothing logged ever contains a code, token or the secret', async () => {
    const lines = [];
    const log = { info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) };
    const cases = [
        { post: async () => { throw twitchError(400, 'Invalid authorization code'); } },
        { post: async () => { throw new Error('boom'); } },
        { post: async () => ({ data: {} }) },
    ];
    for (const http of cases) {
        const app = express();
        app.use('/', createStudioAppAuthRouter({ log, env: ENV, http }));
        const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
        try {
            await postForm(`http://127.0.0.1:${server.address().port}`, { client_id: 'cfclientid123', grant_type: 'authorization_code', code: 'secretcode999' });
            await postForm(`http://127.0.0.1:${server.address().port}`, { client_id: 'cfclientid123', grant_type: 'refresh_token', refresh_token: 'secretref999' });
        } finally { server.close(); }
    }
    assert.ok(lines.length > 0);
    for (const l of lines) assert.doesNotMatch(String(l), /secretcode999|secretref999|cfsecret456/);
});
