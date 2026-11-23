/*
 * Where own-voice files live (design 3.4, 5.2), all encrypted with the voice's data key:
 *
 *   <DATA_DIR>/<voice>/samples/<sample id>.wav.enc     22.05 kHz mono 16-bit WAV (training format)
 *   <DATA_DIR>/<voice>/model/<sha256>.onnx.enc         the trained Piper model
 *   <SHM_DIR>/<voice>-<sha8>.onnx (+ .onnx.json)       the decrypted inference copy, mode 0600, removed after 15 min idle,
 *                                                     on delete, suspend and at start-up
 * DATA_DIR is ~/certifried-data/voice. Modes (2026-11-22): the data dir, each voice dir and its model/ dir are 0750 and
 * model files 0640, so the backup account (death, in the certifried group) can read the ENCRYPTED models; samples/
 * stays 0700 with 0600 files and the /dev/shm copies stay 0600 (owner only). Before this everything was 0700/0600 and
 * every off-site backup failed on the folder. Samples are left out of backups (scripts/backup/remote.sh); the
 * encrypted models are backed up and expire from backups within 7 days of a delete.
 *
 *   createVoiceFiles({ dataDir, shmDir })
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, SHM_DIR } from './constants.js';

const SAFE = /^[a-z0-9_-]{6,40}$/i;

export function createVoiceFiles({ dataDir = DATA_DIR, shmDir = SHM_DIR } = {}) {
    const voiceDir = (voiceId) => {
        if (!SAFE.test(String(voiceId))) throw new Error('bad voice id');
        return path.join(dataDir, String(voiceId));
    };
    const ensure = async (dir, mode = 0o700) => { await fs.mkdir(dir, { recursive: true, mode }); await fs.chmod(dir, mode).catch(() => {}); return dir; };
    // A voice dir is group-readable (0750) so the backup can reach model/; samples/ below it stays 0700.
    const ensureVoiceDir = async (voiceId) => ensure(voiceDir(voiceId), 0o750);

    /** Bring existing files to the modes above (they were all 0700/0600 before 2026-11-22). Never throws. */
    async function fixModes() {
        let voices = [];
        try { voices = await fs.readdir(dataDir, { withFileTypes: true }); } catch { return; }
        for (const v of voices) {
            if (!v.isDirectory() || !SAFE.test(v.name)) continue;
            const vdir = path.join(dataDir, v.name);
            await fs.chmod(vdir, 0o750).catch(() => {});
            const mdir = path.join(vdir, 'model');
            let models = [];
            try { models = await fs.readdir(mdir); } catch { continue; }
            await fs.chmod(mdir, 0o750).catch(() => {});
            for (const f of models) if (f.endsWith('.onnx.enc')) await fs.chmod(path.join(mdir, f), 0o640).catch(() => {});
        }
    }

    async function wipeShm(voiceId = null) {
        let n = 0;
        let list = [];
        try { list = await fs.readdir(shmDir); } catch { return 0; }
        for (const f of list) {
            if (voiceId && !f.startsWith(`${voiceId}-`)) continue;
            await fs.rm(path.join(shmDir, f), { force: true }).then(() => { n++; }, () => {});
        }
        return n;
    }

    return {
        dataDir, shmDir, voiceDir,
        async init() { await ensure(dataDir, 0o750); await ensure(shmDir, 0o700); await fixModes(); },
        sampleName: (sampleId) => `${Number(sampleId)}.wav.enc`,
        async writeSample(voiceId, sampleId, sealed) {
            await ensureVoiceDir(voiceId);
            const dir = await ensure(path.join(voiceDir(voiceId), 'samples'), 0o700);
            const file = path.join(dir, `${Number(sampleId)}.wav.enc`);
            await fs.writeFile(file, sealed, { mode: 0o600 });
            return path.basename(file);
        },
        async readSample(voiceId, fileName) {
            if (!/^\d+\.wav\.enc$/.test(String(fileName))) throw new Error('bad sample file');
            return fs.readFile(path.join(voiceDir(voiceId), 'samples', fileName));
        },
        async removeSample(voiceId, fileName) {
            if (!/^\d+\.wav\.enc$/.test(String(fileName || ''))) return false;
            await fs.rm(path.join(voiceDir(voiceId), 'samples', fileName), { force: true });
            return true;
        },
        async removeAllSamples(voiceId) {
            const dir = path.join(voiceDir(voiceId), 'samples');
            let n = 0;
            try { n = (await fs.readdir(dir)).length; } catch { return 0; }
            await fs.rm(dir, { recursive: true, force: true });
            return n;
        },
        async writeModel(voiceId, sha, sealed) {
            if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('bad model hash');
            await ensureVoiceDir(voiceId);
            const dir = await ensure(path.join(voiceDir(voiceId), 'model'), 0o750);
            const file = path.join(dir, `${sha}.onnx.enc`);
            await fs.writeFile(file, sealed, { mode: 0o640 });
            await fs.chmod(file, 0o640).catch(() => {});
        },
        async readModel(voiceId, sha) {
            if (!/^[0-9a-f]{64}$/.test(String(sha))) throw new Error('bad model hash');
            return fs.readFile(path.join(voiceDir(voiceId), 'model', `${sha}.onnx.enc`));
        },
        async removeOtherModels(voiceId, keepSha) {
            const dir = path.join(voiceDir(voiceId), 'model');
            let list = [];
            try { list = await fs.readdir(dir); } catch { return 0; }
            let n = 0;
            for (const f of list) if (f !== `${keepSha}.onnx.enc`) { await fs.rm(path.join(dir, f), { force: true }); n++; }
            return n;
        },
        /** The inference copy in /dev/shm: write it if missing. Returns the .onnx path. */
        async shmModel(voiceId, sha, onnx, json) {
            await ensure(shmDir);
            const base = path.join(shmDir, `${voiceId}-${String(sha).slice(0, 12)}.onnx`);
            try { await fs.access(base); } catch {
                await fs.writeFile(`${base}.json`, json, { mode: 0o600 });
                await fs.writeFile(base, onnx, { mode: 0o600 });
            }
            return base;
        },
        wipeShm,
        async removeVoiceDir(voiceId) {
            const dir = voiceDir(voiceId);
            let exists = true;
            try { await fs.access(dir); } catch { exists = false; }
            await fs.rm(dir, { recursive: true, force: true });
            return exists;
        },
        async voiceDirExists(voiceId) { try { await fs.access(voiceDir(voiceId)); return true; } catch { return false; } },
    };
}

export default { createVoiceFiles };
