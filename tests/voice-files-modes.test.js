import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createVoiceFiles } from '../core/voice-clone/files.js';

// The backup account reads ENCRYPTED models through the certifried group; raw recordings stay owner-only.
const mode = async (p) => (await fs.stat(p)).mode & 0o777;

test('models are group-readable, samples and shm stay owner-only', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vfm-'));
    const dataDir = path.join(root, 'voice'), shmDir = path.join(root, 'shm');
    const prev = process.umask(0o022);
    try {
        const f = createVoiceFiles({ dataDir, shmDir });
        await f.init();
        assert.equal(await mode(dataDir), 0o750);
        assert.equal(await mode(shmDir), 0o700);
        await f.writeSample('voice_abc123', 1, Buffer.from('s'));
        await f.writeModel('voice_abc123', 'a'.repeat(64), Buffer.from('m'));
        const v = path.join(dataDir, 'voice_abc123');
        assert.equal(await mode(v), 0o750);
        assert.equal(await mode(path.join(v, 'samples')), 0o700);
        assert.equal(await mode(path.join(v, 'samples', '1.wav.enc')), 0o600);
        assert.equal(await mode(path.join(v, 'model')), 0o750);
        assert.equal(await mode(path.join(v, 'model', 'a'.repeat(64) + '.onnx.enc')), 0o640);
    } finally { process.umask(prev); await fs.rm(root, { recursive: true, force: true }); }
});

test('init fixes the old all-0700/0600 layout without touching samples', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vfm-'));
    const dataDir = path.join(root, 'voice'), shmDir = path.join(root, 'shm');
    try {
        const v = path.join(dataDir, 'voice_old123');
        await fs.mkdir(path.join(v, 'model'), { recursive: true, mode: 0o700 });
        await fs.mkdir(path.join(v, 'samples'), { recursive: true, mode: 0o700 });
        for (const d of [dataDir, v, path.join(v, 'model'), path.join(v, 'samples')]) await fs.chmod(d, 0o700);
        const m = path.join(v, 'model', 'b'.repeat(64) + '.onnx.enc');
        await fs.writeFile(m, 'x', { mode: 0o600 });
        await fs.writeFile(path.join(v, 'samples', '2.wav.enc'), 'y', { mode: 0o600 });
        await createVoiceFiles({ dataDir, shmDir }).init();
        assert.equal(await mode(dataDir), 0o750);
        assert.equal(await mode(v), 0o750);
        assert.equal(await mode(path.join(v, 'model')), 0o750);
        assert.equal(await mode(m), 0o640);
        assert.equal(await mode(path.join(v, 'samples')), 0o700);
        assert.equal(await mode(path.join(v, 'samples', '2.wav.enc')), 0o600);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});
