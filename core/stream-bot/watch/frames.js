/*
 * Game watcher (2026-12-13): the pictures a Game watcher page sends, kept on disk so every process sees them (the dashboard
 * workers receive them; automations may run elsewhere). Under the overlay media folder of the profile
 * (<STREAM_BOT_MEDIA_DIR>/<profile>/watch), which is left out of both backups (owner 2026-12-11) and removed with the
 * profile's media on a /privacy delete (overlays/media.js removeProfileMedia).
 *
 *   watch/recent/<ms>-<n>.jpg            the last RECENT_MS of pictures (older ones are removed on each new one)
 *   watch/examples/<label>/<ms>-<n>.jpg  examples saved by the "save the last seconds as examples" step (e.g. cart_hit)
 *   watch/examples/_normal/…             one picture a minute of ordinary play, as the other side of every example set;
 *                                        those near a saved moment are removed (they may show it too)
 *
 *   isJpeg(buffer)
 *   createWatchStore({ dir?, now?, limits? })
 *     addFrame(profileId, buffer)              → { ok, at } | { ok: false, error: 'bad_frame' }
 *     saveExamples(profileId, label, seconds)  → { ok, saved } | { ok: false, error: 'bad_label' | 'no_frames' | 'full' }
 *     summary(profileId)                       → { lastFrameAt, labels: { label: count }, files, bytes, seen: { label: { day, counted, lastAt } } }
 *                                                (seen: the detector's log, detector.js, over the last 24 hours)
 *     examples(profileId, label)               → file names, newest first       exampleFile(profileId, label, name) → its path | null
 *     removeExample(profileId, label, name)    → true when it was there
 *     removeLabel(profileId, label)            → true
 *   momentName(label)                          how a page calls it: 'Ordinary play', 'Not cart_hit (look-alikes)', 'cart_hit'
 *   WATCH_STORE_LIMITS  300 KB a picture, 30 s kept, a normal picture every 60 s (300 at most), 800 examples / 100 MB a profile
 * Pictures are of the streamer's own game, as shown on stream; no viewer data. Nothing here is logged.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { mediaDir } from '../overlays/media.js';

export const WATCH_STORE_LIMITS = Object.freeze({ frameBytes: 300 * 1024, recentMs: 30_000, normalEveryMs: 60_000, normalMax: 300, files: 800, totalBytes: 100 * 1024 * 1024 });
export const LABEL = /^[a-z0-9_-]{1,32}$/;
export const NORMAL = '_normal';
export const momentName = (label) => (label === NORMAL ? 'Ordinary play' : label.startsWith('not_') ? `Not ${label.slice(4)} (look-alikes)` : label);

const isLabel = (l) => l === NORMAL || LABEL.test(String(l));
export const isJpeg = (b) => Buffer.isBuffer(b) && b.length > 100 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const stamp = (name) => { const m = /^(\d{13})-\d{1,6}\.jpg$/.exec(String(name)); return m ? Number(m[1]) : null; };

export function watchDir(profileId, base = mediaDir()) {
    const id = Number(profileId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('bad profile id');
    return path.join(base, String(id), 'watch');
}

export function createWatchStore({ dir = null, now = () => Date.now(), limits = {} } = {}) {
    const L = { ...WATCH_STORE_LIMITS, ...limits };
    const root = (pid) => watchDir(pid, dir || mediaDir());
    const recentDir = (pid) => path.join(root(pid), 'recent');
    const examplesDir = (pid) => path.join(root(pid), 'examples');
    const labelDir = (pid, label) => path.join(examplesDir(pid), label);
    const names = async (d) => { try { return await fs.readdir(d); } catch { return []; } };
    let seq = 0;
    const fileName = (at) => `${at}-${process.pid % 1000}${String(seq = (seq + 1) % 1000).padStart(3, '0')}.jpg`;

    async function usage(pid) {
        const labels = {};
        let files = 0;
        let bytes = 0;
        for (const label of await names(examplesDir(pid))) {
            if (!isLabel(label)) continue;
            const list = (await names(labelDir(pid, label))).filter((n) => stamp(n) != null);
            labels[label] = list.length;
            files += list.length;
            for (const n of list) { try { bytes += (await fs.stat(path.join(labelDir(pid, label), n))).size; } catch { /* gone meanwhile */ } }
        }
        return { labels, files, bytes };
    }

    return {
        async addFrame(pid, buf) {
            if (!isJpeg(buf) || buf.length > L.frameBytes) return { ok: false, error: 'bad_frame' };
            const at = now();
            const d = recentDir(pid);
            await fs.mkdir(d, { recursive: true });
            const name = fileName(at);
            await fs.writeFile(path.join(d, name), buf);
            for (const n of await names(d)) {
                const t = stamp(n);
                if (t == null || at - t > L.recentMs) await fs.unlink(path.join(d, n)).catch(() => {});
            }
            // One picture of ordinary play a minute, while there is room.
            const nd = labelDir(pid, NORMAL);
            const normals = (await names(nd)).map(stamp).filter((t) => t != null);
            if (normals.length < L.normalMax && at - (normals.length ? Math.max(...normals) : 0) >= L.normalEveryMs) {
                const u = await usage(pid);
                if (u.files < L.files && u.bytes + buf.length <= L.totalBytes) {
                    await fs.mkdir(nd, { recursive: true });
                    await fs.writeFile(path.join(nd, name), buf);
                }
            }
            return { ok: true, at };
        },

        async saveExamples(pid, label, seconds) {
            const lb = String(label ?? '').trim().toLowerCase();
            if (!LABEL.test(lb) || lb === NORMAL) return { ok: false, error: 'bad_label' };
            const s = Math.min(10, Math.max(1, Math.round(Number(seconds) || 4)));
            const at = now();
            const d = recentDir(pid);
            const pick = (await names(d)).filter((n) => { const t = stamp(n); return t != null && t <= at && at - t <= s * 1000; }).sort();
            if (!pick.length) return { ok: false, error: 'no_frames' };
            const u = await usage(pid);
            if (u.files >= L.files || u.bytes >= L.totalBytes) return { ok: false, error: 'full' };
            const out = labelDir(pid, lb);
            await fs.mkdir(out, { recursive: true });
            const already = new Set(await names(out));   // two saves close together share pictures: each is kept once
            let saved = 0;
            let bytes = u.bytes;
            for (const n of pick) {
                if (already.has(n)) continue;
                if (u.files + saved >= L.files) break;
                try {
                    const size = (await fs.stat(path.join(d, n))).size;
                    if (bytes + size > L.totalBytes) break;
                    await fs.copyFile(path.join(d, n), path.join(out, n));
                    bytes += size;
                    saved++;
                } catch { /* pruned meanwhile */ }
            }
            // Ordinary-play pictures from around this moment may show it too: they would teach the wrong thing.
            const nd = labelDir(pid, NORMAL);
            for (const n of await names(nd)) {
                const t = stamp(n);
                if (t != null && t >= at - s * 1000 - 10_000 && t <= at + 1000) await fs.unlink(path.join(nd, n)).catch(() => {});
            }
            return { ok: true, saved };
        },

        async summary(pid) {
            const recent = (await names(recentDir(pid))).map(stamp).filter((t) => t != null);
            const u = await usage(pid);
            const seen = {};
            try {
                const day = now() - 86_400_000;
                for (const line of (await fs.readFile(path.join(root(pid), 'detections.jsonl'), 'utf8')).split('\n')) {
                    if (!line) continue;
                    let d; try { d = JSON.parse(line); } catch { continue; }
                    if (!LABEL.test(String(d.label)) || !(d.at >= day)) continue;
                    const x = seen[d.label] ||= { day: 0, counted: 0, lastAt: null };
                    x.day++; if (d.counted) x.counted++; x.lastAt = Math.max(x.lastAt || 0, d.at);
                }
            } catch { /* no detections yet */ }
            return { lastFrameAt: recent.length ? Math.max(...recent) : null, ...u, seen };
        },

        async examples(pid, label) {
            return isLabel(label) ? (await names(labelDir(pid, label))).filter((n) => stamp(n) != null).sort().reverse() : [];
        },
        exampleFile: (pid, label, name) => (isLabel(label) && stamp(name) != null ? path.join(labelDir(pid, label), name) : null),
        async removeExample(pid, label, name) {
            if (!isLabel(label) || stamp(name) == null) return false;
            return fs.unlink(path.join(labelDir(pid, label), name)).then(() => true, () => false);
        },

        async removeLabel(pid, label) {
            const lb = String(label ?? '');
            if (!isLabel(lb)) return false;
            await fs.rm(labelDir(pid, lb), { recursive: true, force: true });
            return true;
        },
    };
}
