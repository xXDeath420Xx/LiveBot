/*
 * Helpers on the owner's PC that fall silent, clips in a member's own voice that cannot be marked, and a voice training nobody
 * picked up. The first two become lines in the owner console and the weekly report, and go again by themselves; the training is
 * closed once its recordings have expired, and the person reads what happened, whether their voice still works and what to do.
 * A stand-in database and store; the interfaces for the PC and the marking service are the real ones.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);
const pool = (await import('../utils/db.js')).default;
const { clipMarked, helperSeen, look, ownerAttention, pcHelpers, startPcHelpers, stopPcHelpers } = await import('../core/pc-helpers.js');
const { attentionFrom, helpersFrom, lineOf } = await import('../core/pc-helpers-logic.js');
const { createSidecar } = await import('../core/voice-clone/audio.js');
const { createVoiceCloneService } = await import('../core/voice-clone/service.js');
const { createWorkerApi } = await import('../core/voice-clone/worker-api.js');
const { createHighlightWorkerApi } = await import('../core/highlights/worker-api.js');
const { createVaultRelay } = await import('../core/vault-relay/relay.js');
const { LIMITS } = await import('../core/voice-clone/constants.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

const HOUR = 3_600_000, NOW = Date.UTC(2026, 11, 29, 20), ANNA = '100000000000000001';
const TOKEN = 'x'.repeat(40);

/** cron_job_runs, as far as the queries go. */
async function withTable(run) {
    const { execute, query } = pool, rows = new Map(), writes = [];
    const db = { rows, writes, down: false, row: (key) => rows.get(key) };
    pool.execute = async (q, p) => {
        if (db.down) throw new Error('ECONNRESET');
        writes.push(q.replace(/\s+/g, ' ').trim().split(' ').slice(0, 2).join(' '));
        if (/^DELETE/.test(q)) return [{ affectedRows: Number(rows.delete(p[0])) }];
        if (/^UPDATE/.test(q)) { const r = rows.get(p[1]); if (r?.last_ok === 0) Object.assign(r, { last_ok: 1, last_finished_at: p[0] }); return [{}]; }
        const [key, started] = p, old = rows.get(key);
        if (/^INSERT IGNORE/.test(q)) { if (!old) rows.set(key, { job_key: key, last_started_at: started, last_finished_at: null, last_ok: null, last_error: null }); return [{}]; }
        if (/VALUES \(\?, \?, 0, \?\)/.test(q)) rows.set(key, { job_key: key, last_finished_at: old?.last_finished_at ?? null, last_started_at: old?.last_ok === 0 && /last_started_at = IF\(last_ok = 0, last_started_at, VALUES\(last_started_at\)\), last_ok = 0/.test(q) ? old.last_started_at : started, last_ok: 0, last_error: p[2] });
        else rows.set(key, { job_key: key, last_started_at: old?.last_started_at ?? started, last_finished_at: p[2], last_ok: 1, last_error: p[3] ?? old?.last_error ?? null });
        return [{}];
    };
    pool.query = async (q) => { if (db.down) throw new Error('ECONNRESET'); assert.match(q, /FROM cron_job_runs WHERE job_key LIKE 'pc:%' OR job_key = 'voice:marks'/); return [[...rows.values()]]; };
    try { await run(db); } finally { Object.assign(pool, { execute, query }); }
}
const words = (list) => list.map((a) => lineOf(a, (d) => d.toISOString().slice(0, 16)));

test('a helper that calls is noted, at most every five minutes, and trouble with the database never reaches it', () => withTable(async (db) => {
    db.down = true;
    await helperSeen('voice-training', { now: NOW });
    db.down = false;
    for (const after of [1000, 60_000, 6 * 60_000]) await helperSeen('voice-training', { now: NOW + after });
    assert.equal(db.writes.length, 2);
    assert.deepEqual([db.row('pc:voice-training').last_started_at.getTime(), db.row('pc:voice-training').last_finished_at.getTime()], [NOW + 1000, NOW + 6 * 60_000]);
}));

test('what stopped a worker last is kept with its time, also when it called a moment ago', () => withTable(async (db) => {
    await helperSeen('highlights', { now: NOW });
    await helperSeen('highlights', { now: NOW + 1000, error: { at: '2026-12-29T17:20:00.1234567Z', text: 'The key could not be read.\r\n\u0007  at line 3' + 'x'.repeat(900) } });
    const [h] = await pcHelpers(NOW + 2000);
    assert.deepEqual([h.lastErrorAt, h.lastError.slice(0, 41), h.lastError.length], ['2026-12-29T17:20:00.123Z', 'The key could not be read.   at line 3xxx', 400]);
    await helperSeen('highlights', { now: NOW + 9 * 60_000 });
    assert.equal((await pcHelpers(NOW))[0].lastErrorAt, '2026-12-29T17:20:00.123Z', 'the next call without one leaves it');
    for (const [error, at] of [[{ text: 'no time' }, NOW + 3000], [{ at: 'soon', text: 'x' }, NOW + 3000], [{ at: '2030-01-01T00:00:00Z', text: 'a clock that is wrong' }, NOW + 3000]]) {
        await helperSeen('highlights', { now: at, error });
        assert.equal((await pcHelpers(NOW))[0].lastErrorAt, new Date(at).toISOString());
    }
    const before = db.row('pc:highlights').last_error;
    for (const error of [{}, 'text', { text: '' }]) await helperSeen('highlights', { now: NOW + 20 * 60_000, error });
    assert.equal(db.row('pc:highlights').last_error, before);
}));

test('silent for a whole day, or never heard since it is watched, is one line with the time and what to do; a night is not', () => {
    const row = (key, watched, seen) => ({ job_key: `pc:${key}`, last_started_at: new Date(NOW - watched * HOUR), last_finished_at: seen === null ? null : new Date(NOW - seen * HOUR), last_ok: 1, last_error: null });
    const rows = [row('voice-training', 900, 850), row('highlights', 900, 23), row('send-to-pc', 25, null), row('model-link', 5, 1)];
    assert.deepEqual(helpersFrom(rows, NOW).map((h) => [h.key, h.quietSince && Math.round((NOW - h.quietSince) / HOUR)]), [['voice-training', 850], ['highlights', null], ['send-to-pc', 25], ['model-link', null]]);
    assert.deepEqual(words(attentionFrom(rows, NOW)), [
        'Voice training on your PC has not answered since 2026-11-24T10:00. Start the PC. If it is on, worker.log in %LOCALAPPDATA%\\CertiFriedVoiceWorker says why.',
        'Send to PC on your PC has not answered since 2026-12-28T19:00. Start the PC. If it is on, receiver.log in %LOCALAPPDATA%\\CertiFriedVaultReceiver says why.',
    ]);
    assert.deepEqual([helpersFrom([], NOW), attentionFrom([], NOW)], [[], []], 'nothing is set up: nothing is claimed');
});

test('only helpers that are set up are watched, and one that no longer is, is forgotten', () => withTable(async (db) => {
    db.rows.set('pc:send-to-pc', { job_key: 'pc:send-to-pc', last_started_at: new Date(0), last_finished_at: new Date(0), last_ok: 1, last_error: null });
    let asked = 0;
    const deps = { reachable: async () => false, marks: async () => { asked++; return true; } };
    try {
        await startPcHelpers({ env: { VOICE_WORKER_TOKEN: TOKEN, HIGHLIGHTS_WORKER_TOKEN: 'short' }, deps });
        assert.deepEqual([...db.rows.keys()], ['pc:voice-training']);
        assert.deepEqual(await ownerAttention(), []);
        await look({ ...deps, reachable: async () => true });
        assert.deepEqual([...db.rows.keys()], ['pc:voice-training', 'pc:model-link'], 'the link is watched from the first time it is there');
        assert.equal(asked, 0, 'marking had not failed');
    } finally { stopPcHelpers(); }
}));

test('clips that cannot be marked are one line since the first failure; the next one that works clears it', () => withTable(async (db) => {
    await clipMarked(null, NOW - 60_000);
    await clipMarked(new Error('sidecar failed'), NOW);
    await clipMarked(new Error('sidecar timed out'), NOW + 61_000);
    assert.deepEqual(words(await ownerAttention(NOW + 62_000)), ['Clips in a member\'s own voice cannot be marked since 2026-12-29T20:00, an ordinary voice speaks instead. The log of voice-sidecar says why.']);
    assert.equal(db.row('voice:marks').last_error, 'sidecar timed out');
    await clipMarked(null, NOW + 70_000);
    assert.deepEqual(await ownerAttention(NOW + 71_000), []);
    const { length } = db.writes;
    for (let i = 0; i < 50; i++) await clipMarked(null, NOW + 72_000 + i * 1000);
    assert.equal(db.writes.length, length, 'a voice that speaks a lot does not write at every clip');
    await clipMarked(new Error('sidecar failed'), NOW + HOUR);
    assert.deepEqual((await ownerAttention(NOW + HOUR)).map((a) => a.since.getTime()), [NOW + HOUR], 'a new failure counts from itself');
    db.down = true;
    await clipMarked(null, NOW + 2 * HOUR); await clipMarked(new Error('x'), NOW + 2 * HOUR);
    db.down = false;
    // Nobody speaks: the ten minute look asks the service until it works, and then no more.
    let asked = 0;
    for (const [works, left] of [[false, 1], [true, 0], [true, 0]]) {
        await look({ reachable: async () => false, marks: async () => { asked++; return works; } });
        assert.equal((await ownerAttention()).length, left);
    }
    assert.equal(asked, 2);
}));

test('every clip that is marked, or not, is told; the health answer is the one of the service', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-mark-')), socket = path.join(dir, 's.sock'), told = [];
    let works = false;
    const server = http.createServer((req, res) => {
        const [code, body] = req.url === '/health' ? [200, JSON.stringify({ ok: works, models: ['wm_gen'] })] : works ? [200, 'RIFF'] : [500, '{"error":"sidecar failed"}'];
        req.resume().on('end', () => { res.writeHead(code); res.end(body); });
    });
    await new Promise((r) => server.listen(socket, r));
    try {
        const sidecar = createSidecar({ socket, onMark: (err) => told.push(err?.message ?? 'marked') });
        assert.equal(await sidecar.health(), false, 'loaded models are not enough');
        await assert.rejects(sidecar.watermark(Buffer.from('x'), 1), /sidecar failed/);
        works = true;
        assert.deepEqual([await sidecar.health(), (await sidecar.watermark(Buffer.from('x'), 1)).toString()], [true, 'RIFF']);
        assert.deepEqual(told, ['sidecar failed', 'marked']);
    } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('all three interfaces for the PC note a helper that has the key, with what stopped it last, and nobody else', async () => {
    const seen = [], errors = [], live = async () => true;
    const apis = {
        voice: createWorkerApi({ service: {}, store: { expiredLeases: async () => [], gpuSecondsOn: async () => 0 }, files: {}, sidecar: {}, piper: {}, ownerLive: live, token: TOKEN, seen: (e) => { seen.push('voice'); if (e) errors.push(e.text); } }),
        highlights: createHighlightWorkerApi({ service: {}, store: {}, ownerLive: live, token: TOKEN, seen: (e) => { seen.push('highlights'); if (e) errors.push(e.text); } }),
        relay: createVaultRelay({ store: { staleInbound: async () => [] }, ownerLive: live, token: TOKEN, onSeen: () => seen.push('relay') }),
    };
    for (const [name, api] of Object.entries(apis)) {
        const server = await new Promise((r) => { const s = api.app.listen(0, '127.0.0.1', () => r(s)); });
        const url = `http://127.0.0.1:${server.address().port}${name === 'relay' ? '/receiver/hello' : '/v1/lease'}`;
        const call = (token) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ last_error: { at: '2026-12-29T17:20:00Z', text: `${name} stopped` }, local: { scratch_encrypted: true }, folderBytes: 0, freeBytes: 0, parts: [] }) }).then((r) => r.status);
        try {
            assert.equal(await call('y'.repeat(40)), 401);
            assert.deepEqual(seen, [], `${name}: a wrong key is nobody`);
            assert.equal(await call(TOKEN), 200, name);
            assert.ok(seen.length && seen.every((s) => s === name));
            if (name === 'voice') {   // it waits for its hours or for the graphics card: it says so, and gets no job
                const alive = await fetch(url.replace('/lease', '/alive'), { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ waiting: ['outside_window'], last_error: { at: '2026-12-29T17:20:00Z', text: 'before the wait' } }) });
                assert.deepEqual([alive.status, await alive.json()], [200, { ok: true }]);
                assert.equal(errors.pop(), 'before the wait');
            }
        } finally { server.close(); api.close?.(); seen.length = 0; }
    }
    assert.deepEqual(errors, ['voice stopped', 'highlights stopped']);
});

/** The store as far as the housekeeping and the page ask it. */
const SILENT = { quietSince: new Date(NOW - 850 * HOUR), lastSeenAt: new Date(NOW - 850 * HOUR) };
function voices(list, helper = SILENT) {
    const events = [];
    const store = {
        voicesWithSamplesToPurge: async () => [], idleVoices: async () => [], listVoices: async () => [], countLive: async () => 1,
        queuedJobs: async () => list.filter((v) => v.job.state === 'queued').map((v) => ({ ...v.job })),
        closeQueuedJob: async (id, error) => { const v = list.find((x) => x.job.id === id); if (v.takenMeanwhile) v.job.state = 'leased'; if (v.job.state !== 'queued') return false; Object.assign(v.job, { state: 'failed', error }); return true; },
        voiceById: async (id) => list.find((v) => v.id === id) ?? null, liveVoiceOf: async (owner) => list.find((v) => v.owner_user_id === owner) ?? null,
        setVoiceStatus: async (id, status, from) => { const v = list.find((x) => x.id === id); if (!from || from.includes(v.status)) v.status = status; },
        sampleSummary: async (id) => { const v = list.find((x) => x.id === id); return { count: v.minutes ? 9 : 0, ms: v.minutes * 60_000, firstAt: v.minutes ? new Date(NOW) : null }; },
        latestJobFor: async (id) => list.find((v) => v.id === id).job, queuePosition: async () => 0, getInvite: async () => ({ user_id: ANNA, revoked_at: null }),
        consentById: async () => ({ consent_method: 'live_check' }), lastEvents: async () => [], countEvents: async () => 0, addEvent: async (e) => { events.push(e); },
    };
    const service = createVoiceCloneService({ store, files: {}, sidecar: { health: async () => true }, transcribe: null, decode: null, env: { VOICE_KEK: 'ab'.repeat(32) }, trainingHelper: async () => helper });
    return { service, events };
}
const voice = (id, over = {}) => ({ id, owner_user_id: ANNA, display_name: 'Anna', status: 'queued', created_at: new Date(NOW), centroid_encrypted: 'x', model_sha256: null, approved_at: null, legacy_voice_id: null, features: {}, tuning: {}, minutes: 0, ...over, job: { id: Number(id.slice(1)), voice_id: id, state: 'queued', created_at: new Date(Date.UTC(2026, 10, 21, 4, 34)), total_steps: 10, ...over.job } });

test('a training nobody picked up is closed when its recordings are gone, and the voice goes back to what it was', async () => {
    const list = [voice('v1', { legacy_voice_id: 'anna' }), voice('v2', { model_sha256: 'x', approved_at: new Date(NOW) }), voice('v3', { minutes: LIMITS.minTrainingMinutes }), voice('v4', { minutes: 6, legacy_voice_id: 'x' }), voice('v5', { minutes: 6 }), voice('v6', { takenMeanwhile: true })];
    const { service, events } = voices(list);
    assert.equal((await service.runJanitor()).trainingsClosed, 3);
    assert.deepEqual(list.map((v) => [v.job.state, v.status]), [['failed', 'consent_ok'], ['failed', 'active'], ['queued', 'queued'], ['queued', 'queued'], ['failed', 'consent_ok'], ['leased', 'queued']]);
    assert.match(list[0].job.error, /did not get to it before the recordings were deleted, 30 days after they were made/);
    assert.deepEqual(events.map((e) => [e.event, e.voiceId]), [['training_closed_no_recordings', 'v1'], ['training_closed_no_recordings', 'v2'], ['training_closed_no_recordings', 'v5']]);
    assert.equal((await service.runJanitor()).trainingsClosed, 0, 'once');
});

async function page(v, helper = SILENT) {
    const views = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dashboard', 'views');
    const { service } = voices([v], helper);
    if (v.close) await service.runJanitor();
    const html = await createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'stream-bot/voice.ejs'), {
        user: { id: ANNA, username: 'anna' }, active: 'voice', pageTitle: 'Your voice', ready: true, state: await service.state({ id: ANNA }), consent: { sections: [], version: 'v3', sha: 'x' }, states: [],
        limits: { minMinutes: 15, legacyMinutes: 5, maxMinutes: 60, keepDays: 30, chars: 300 }, tuningChoices: { speed: ['normal'], clarity: ['clean'] },
    });
    const section = /<section class="cf-section" id="vc-status">[\s\S]*?<\/section>/.exec(html)[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    assert.doesNotMatch(section, /undefined|null|NaN|Invalid/);
    return section;
}

test('the person reads what happened, whether their voice still works, and what to do', async () => {
    const old = await page(voice('v1', { legacy_voice_id: 'anna', close: true }));
    assert.match(old, /Your voice works as before\. There are no recordings to train it anew from\./);
    assert.match(old, /The last training did not work: the training computer did not get to it before the recordings were deleted, 30 days after they were made\. It was asked for on \d+ Nov 2026 \./);
    assert.match(old, /You do not have to do anything\. If you want your voice trained anew, give the CertiFried owner new recordings of you, at least 5 minutes\./);
    assert.doesNotMatch(old, /recordings you already made|works again/, 'they are gone, and the computer is still silent');
    const again = await page(voice('v1', { legacy_voice_id: 'anna', close: true }), { quietSince: null, lastSeenAt: new Date(NOW) });
    assert.match(again, /The training computer works again now\. You do not have to do anything\. If you want your voice trained anew, give the CertiFried owner new recordings of you/);
    assert.doesNotMatch(again, /has not answered/);
    assert.doesNotMatch(await page(voice('v1', { close: true }), { quietSince: null, lastSeenAt: null }), /works again|has not answered/, 'never heard: nothing is claimed');
    const own = await page(voice('v1', { close: true }));
    assert.match(own, /record at least 15 minutes again below and start the training/);
    assert.match(own, /The training computer has not answered since \d+ Nov 2026 \./);
    const waiting = await page(voice('v1', { minutes: 20 }));
    assert.match(waiting, /Waiting to be trained.*If it is not done by \d+ \w+ 20\d\d , your recordings are deleted, 30 days after you made them, and this page will say so\./);
    assert.match(waiting, /The training computer has not answered since \d+ Nov 2026 \./);
    const kept = await page(voice('v1', { legacy_voice_id: 'anna', status: 'consent_ok', minutes: 9, job: { state: 'cancelled' } }));
    assert.match(kept, /from the recordings you already made/);
    assert.doesNotMatch(kept, /did not work/);
});
