// Installing an approved own-voice model into piper_models (core/voice-clone/install.js), on a temp folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installModelFiles, rollbackModelFiles, listRollbacks, currentModel, ROLLBACK_DIR } from '../core/voice-clone/install.js';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
let clock = Date.parse('2026-11-21T06:00:00Z');
const now = () => (clock += 1000);

async function voiceDir() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vc-install-'));
    await fs.mkdir(path.join(dir, 'medium'));
    await fs.writeFile(path.join(dir, 'medium', 'en_GB-bear-medium.onnx'), Buffer.from('OLD-MODEL'));
    await fs.writeFile(path.join(dir, 'medium', 'en_GB-bear-medium.onnx.json'), JSON.stringify({ certifried: { gender: 'male', lengthScale: 1.15 } }));
    return dir;
}
const read = (dir, f) => fs.readFile(path.join(dir, 'medium', f), 'utf8');

test('the approved model replaces the live one under the same names, the old pair kept', async () => {
    const dir = await voiceDir();
    const onnx = Buffer.from('NEW-MODEL');
    const r = await installModelFiles(dir, { onnx, json: '{"certifried":{"lengthScale":1.0}}', expectedSha256: sha(onnx), meta: { voiceId: 'vc1' }, now });
    assert.equal(r.onnxPath, path.join(dir, 'medium', 'en_GB-bear-medium.onnx'));
    assert.equal(await read(dir, 'en_GB-bear-medium.onnx'), 'NEW-MODEL');
    assert.equal(JSON.parse(await read(dir, 'en_GB-bear-medium.onnx.json')).certifried.lengthScale, 1.0);
    const sets = await listRollbacks(dir);
    assert.equal(sets.length, 1);
    assert.equal(sets[0].manifest.previousSha256, sha(Buffer.from('OLD-MODEL')));
    assert.equal(sets[0].manifest.voiceId, 'vc1');
    assert.equal(await fs.readFile(path.join(r.rollback, 'en_GB-bear-medium.onnx'), 'utf8'), 'OLD-MODEL');
    // nothing temporary is left beside the model, and the live model is still found
    assert.deepEqual((await fs.readdir(path.join(dir, 'medium'))).sort(), ['en_GB-bear-medium.onnx', 'en_GB-bear-medium.onnx.json']);
    assert.equal(await currentModel(dir), r.onnxPath);
});

test('a model that does not match the approved SHA-256 changes nothing', async () => {
    const dir = await voiceDir();
    await assert.rejects(installModelFiles(dir, { onnx: Buffer.from('TAMPERED'), json: '{}', expectedSha256: sha(Buffer.from('APPROVED')), now }), /SHA-256/);
    assert.equal(await read(dir, 'en_GB-bear-medium.onnx'), 'OLD-MODEL');
    assert.deepEqual(await listRollbacks(dir), []);
});

test('a config Piper could not read is refused before anything is written', async () => {
    const dir = await voiceDir();
    await assert.rejects(installModelFiles(dir, { onnx: Buffer.from('NEW'), json: '{not json', now }));
    assert.equal(await read(dir, 'en_GB-bear-medium.onnx'), 'OLD-MODEL');
    assert.deepEqual((await fs.readdir(path.join(dir, 'medium'))).length, 2);
});

test('installing the model that is already live is a no-op', async () => {
    const dir = await voiceDir();
    const r = await installModelFiles(dir, { onnx: Buffer.from('OLD-MODEL'), json: '{}', now });
    assert.equal(r.unchanged, true);
    assert.deepEqual(await listRollbacks(dir), []);
});

test('rolling back restores the previous pair and keeps the replaced one', async () => {
    const dir = await voiceDir();
    await installModelFiles(dir, { onnx: Buffer.from('NEW-MODEL'), json: '{"v":2}', now });
    const r = await rollbackModelFiles(dir, { now });
    assert.equal(await read(dir, 'en_GB-bear-medium.onnx'), 'OLD-MODEL');
    assert.equal(JSON.parse(await read(dir, 'en_GB-bear-medium.onnx.json')).certifried.gender, 'male');
    const sets = await listRollbacks(dir);
    assert.equal(sets.length, 1, 'the set restored is removed, the model it replaced is kept');
    assert.equal(sets[0].manifest.rollbackOf, r.restored);
    assert.equal(await fs.readFile(path.join(dir, ROLLBACK_DIR, sets[0].stamp, 'en_GB-bear-medium.onnx'), 'utf8'), 'NEW-MODEL');
    // and back again
    await rollbackModelFiles(dir, { now });
    assert.equal(await read(dir, 'en_GB-bear-medium.onnx'), 'NEW-MODEL');
});

test('only the newest rollback sets are kept', async () => {
    const dir = await voiceDir();
    for (let i = 1; i <= 5; i++) await installModelFiles(dir, { onnx: Buffer.from(`MODEL-${i}`), json: '{}', keep: 3, now });
    const sets = await listRollbacks(dir);
    assert.equal(sets.length, 3);
    assert.equal(await fs.readFile(path.join(dir, ROLLBACK_DIR, sets[0].stamp, 'en_GB-bear-medium.onnx'), 'utf8'), 'MODEL-4');
    assert.equal(await read(dir, 'en_GB-bear-medium.onnx'), 'MODEL-5');
});

test('nothing to go back to is an error, and a folder without a model cannot be installed into', async () => {
    const dir = await voiceDir();
    await assert.rejects(rollbackModelFiles(dir, { now }), /no earlier model/);
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'vc-empty-'));
    await assert.rejects(installModelFiles(empty, { onnx: Buffer.from('X'), json: '{}', now }), /no current \.onnx/);
});

test('approval installs through the activation hook, and the console has the rollback action', async () => {
    const src = (p) => fs.readFile(new URL(`../${p}`, import.meta.url), 'utf8');
    const service = await src('core/voice-clone/service.js');
    assert.match(service, /for \(const fn of activateHooks\)/);
    assert.match(service, /onActivated: \(fn\) =>/);
    const legacy = await src('core/voice-clone/legacy.js');
    assert.match(legacy, /service\.onActivated\?\.\(\(v\) => installApproved\(v\)\)/);
    assert.match(legacy, /expectedSha256: v\.model_sha256/);
    assert.match(await src('dashboard/routes/voice-clone.js'), /case 'rollback-model': return vc\.legacy\.rollbackInstalled/);
    assert.match(await src('utils/piper-worker.js'), /export function forgetModel\(modelPath\)/);
});
