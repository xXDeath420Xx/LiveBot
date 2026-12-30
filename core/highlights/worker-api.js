/*
 * Stream highlights: the job API for the owner's PC (the voice worker pattern, core/voice-clone/worker-api.js). A small
 * Express app inside CertiFriedUtility on 127.0.0.1 only (HIGHLIGHTS_WORKER_API_PORT, default 4651). The PC reaches it
 * through its own SSH local forward (PC 127.0.0.1:18651 -> server 127.0.0.1:4651): nothing is public, the PC listens on
 * nothing.
 *
 * What the PC does: it looks for the owner's own local recording of the stream (OBS's recording folder, or a file the
 * owner put in the drop folder), measures loudness and finds laughter, shouting and cheering on the RTX 5080, and sends
 * back only timestamps and scores. Audio never leaves the PC and nothing is downloaded from Twitch or Kick.
 *
 * Auth: "Authorization: Bearer <HIGHLIGHTS_WORKER_TOKEN>" (constant-time) on every call, plus the per-lease token
 * ("X-Lease-Token") on a job's calls; only its SHA-256 is stored.
 *
 *   POST /v1/lease               { worker_id } → { job: null, refusal } | { job: { job_id, lease_token, started_at, ended_at,
 *                                platform, vod_id, vod_created_at } }   refusal: owner_live (unknown counts as live)
 *   POST /v1/jobs/:id/result     { source: 'local_recording'|'vod_file'|'none', peaks: [{ at, kind, score }] }  (≤ 400 peaks)
 *   POST /v1/jobs/:id/fail       { error }
 *
 *   createHighlightWorkerApi({ service, store, ownerLive, token, logger, now, seen }) → { app, listen(port), close() }
 *     seen(): the helper called
 */
import crypto from 'node:crypto';
import express from 'express';
import { AUDIO_LEASE_MS, AUDIO_MAX_AGE_MS } from './service.js';

export const WORKER_API_PORT = Number(process.env.HIGHLIGHTS_WORKER_API_PORT) || 4651;
const KINDS = new Set(['loud', 'laugh', 'shout', 'cheer']);
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/** The PC's peaks, cleaned: inside the stream (with a minute of slack), known kinds, scores 0..1, at most 400. */
export function cleanPeaks(peaks, { startedAt, endedAt }) {
    const lo = new Date(startedAt).getTime() - 60_000;
    const hi = new Date(endedAt).getTime() + 60_000;
    const out = [];
    for (const p of Array.isArray(peaks) ? peaks : []) {
        const at = new Date(p?.at).getTime();
        if (!Number.isFinite(at) || at < lo || at > hi || !KINDS.has(p?.kind)) continue;
        const score = Math.max(0, Math.min(1, Number(p.score) || 0));
        if (score > 0) out.push({ at: new Date(at).toISOString(), kind: p.kind, score: Math.round(score * 1000) / 1000 });
        if (out.length >= 400) break;
    }
    return out;
}

export function createHighlightWorkerApi({ service, store, ownerLive, token = process.env.HIGHLIGHTS_WORKER_TOKEN, logger = null, now = () => Date.now(), seen = () => {} } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[HighlightsWorkerApi] ${msg}`, meta); } catch { /* ignore */ } };
    const app = express();
    app.disable('x-powered-by');
    const tokenBuf = token ? Buffer.from(String(token)) : null;
    const bearerOk = (req) => {
        if (!tokenBuf || tokenBuf.length < 32) return false;
        const h = String(req.get('authorization') || '');
        const got = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
        return got.length === tokenBuf.length && crypto.timingSafeEqual(got, tokenBuf);
    };
    app.use((req, res, next) => {
        const ip = req.socket.remoteAddress || '';
        if (!/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(ip)) return res.status(403).json({ error: 'loopback only' });
        if (!bearerOk(req)) return res.status(401).json({ error: 'unauthorised' });
        void seen();
        return next();
    });
    const json = express.json({ limit: '64kb' });
    const wrap = (fn) => async (req, res) => {
        try { await fn(req, res); } catch (err) {
            log('warn', 'call failed', { path: req.path, error: err?.message });
            if (!res.headersSent) res.status(err?.status || 500).json({ error: err?.status ? err.message : 'server error' });
        }
    };
    async function jobFor(req) {
        const id = Number(req.params.id);
        const s = Number.isInteger(id) ? await store.streamById(id) : null;
        const lt = String(req.get('x-lease-token') || '');
        if (!s || s.audioState !== 'leased' || !s.audioLeaseHash || !lt || sha256(lt) !== s.audioLeaseHash) throw Object.assign(new Error('unknown job or lease'), { status: 404 });
        return s;
    }
    const liveSafe = async () => { try { return (await ownerLive()) !== false; } catch { return true; } };

    app.post('/v1/lease', json, wrap(async (req, res) => {
        if (req.body?.last_error) void seen(req.body.last_error);   // what stopped it before it could tell anybody
        if (await liveSafe()) return res.json({ job: null, refusal: 'owner_live' });
        const s = await store.nextAudioJob(new Date(now() - AUDIO_MAX_AGE_MS));
        if (!s) return res.json({ job: null, refusal: null });
        const leaseToken = crypto.randomBytes(32).toString('base64url');
        if (!(await store.leaseAudio(s.id, { tokenHash: sha256(leaseToken), until: new Date(now() + AUDIO_LEASE_MS) }))) return res.json({ job: null, refusal: null });
        log('info', 'audio job leased', { streamId: s.id, worker: String(req.body?.worker_id || '').slice(0, 40) });
        res.json({ job: {
            job_id: s.id, lease_token: leaseToken, platform: s.platform, started_at: s.startedAt.toISOString(), ended_at: s.endedAt.toISOString(),
            vod_id: s.vodId, vod_created_at: s.vodCreatedAt ? s.vodCreatedAt.toISOString() : null, leased_until: new Date(now() + AUDIO_LEASE_MS).toISOString(),
        } });
    }));

    app.post('/v1/jobs/:id/result', json, wrap(async (req, res) => {
        const s = await jobFor(req);
        const b = req.body || {};
        const source = ['local_recording', 'vod_file', 'none'].includes(b.source) ? b.source : 'none';
        const peaks = source === 'none' ? [] : cleanPeaks(b.peaks, s);
        const r = await service.applyAudio(s.id, { source, peaks });
        res.json({ ok: true, peaks: peaks.length, reranked: r.reranked });
    }));

    app.post('/v1/jobs/:id/fail', json, wrap(async (req, res) => {
        const s = await jobFor(req);
        await service.applyAudio(s.id, { error: String(req.body?.error || 'analysis failed').slice(0, 250) });
        res.json({ ok: true });
    }));

    app.use((req, res) => res.status(404).json({ error: 'not found' }));

    let server = null;
    return {
        app,
        listen(port = WORKER_API_PORT) {
            if (!tokenBuf || tokenBuf.length < 32) { log('info', 'HIGHLIGHTS_WORKER_TOKEN not set: the PC audio API stays off'); return null; }
            server = app.listen(port, '127.0.0.1', () => log('info', `listening on 127.0.0.1:${port}`));
            server.on('error', (err) => log('warn', 'could not listen', { error: err?.message }));
            return server;
        },
        close() { try { server?.close(); } catch { /* closed */ } },
    };
}

export default { createHighlightWorkerApi, cleanPeaks, WORKER_API_PORT };
