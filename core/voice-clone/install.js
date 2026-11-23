/*
 * Installing an approved own-voice model into the live Piper voices folder (piper_models/<locale>/<voice>/...),
 * for voices that live there (legacy voices such as piper_models/en_GB/bear; see legacy.js).
 *
 *   installModelFiles(voiceDir, { onnx, json, expectedSha256, meta, keep })
 *       Replaces the voice's .onnx and .onnx.json in place, under the names they already have (the reader and the
 *       voice list find the voice by that path, so nothing else changes). For each file:
 *         1. the new bytes are written to a temp file next to it and fsynced, and the .onnx is checked against the
 *            approved SHA-256;
 *         2. the current file is hard-linked into <voiceDir>/.rollback/<stamp>/ (copied if a link is not possible);
 *         3. the temp file is renamed over the current one: rename(2) on one filesystem is atomic, so a reader opens
 *            either the old model or the new one, never a half-written file.
 *       The .json goes first and the .onnx last. Up to `keep` rollback sets are kept (default 3), newest first.
 *   rollbackModelFiles(voiceDir)
 *       Puts back the newest rollback set the same way (the model it replaces is itself kept as a rollback set), and
 *       removes the set it restored.
 *   listRollbacks(voiceDir) → [{ stamp, manifest }]
 *
 * Pure filesystem: no database, no Discord; the caller stops the Piper workers for the path afterwards.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const ROLLBACK_DIR = '.rollback';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** The voice's current .onnx (searched below voiceDir, ignoring rollback sets), or null. */
export async function currentModel(voiceDir) {
    let entries = [];
    try { entries = await fs.readdir(voiceDir, { recursive: true }); } catch { return null; }
    const hits = entries.map(String)
        .filter((f) => f.endsWith('.onnx') && !f.split(path.sep).includes(ROLLBACK_DIR) && !f.includes('.new-'))
        .sort();
    return hits.length ? path.join(voiceDir, hits[0]) : null;
}

function stampNow(now) {
    // 20261121T063000123Z-1a2b: sorts by time; the suffix keeps two installs in the same millisecond apart.
    return `${new Date(now()).toISOString().replace(/[-:.]/g, '')}-${crypto.randomBytes(2).toString('hex')}`;
}

async function writeSynced(file, buf) {
    const fh = await fs.open(file, 'wx', 0o644);
    try { await fh.writeFile(buf); await fh.sync(); } finally { await fh.close(); }
}

async function keepCopy(src, dest) {
    try { await fs.link(src, dest); } catch (e) {
        if (e.code === 'ENOENT') return false;
        await fs.copyFile(src, dest);
    }
    return true;
}

/**
 * @param {string} voiceDir
 * @param {{onnx:Buffer, json:string|Buffer, expectedSha256?:string, meta?:object, keep?:number, now?:() => number}} opts
 * @returns {Promise<{onnxPath:string, rollback:string|null, sha256:string}>}
 */
export async function installModelFiles(voiceDir, { onnx, json, expectedSha256 = null, meta = {}, keep = 3, now = () => Date.now() } = {}) {
    if (!Buffer.isBuffer(onnx) || !onnx.length) throw new Error('no model to install');
    const jsonBuf = Buffer.isBuffer(json) ? json : Buffer.from(String(json ?? ''), 'utf8');
    JSON.parse(jsonBuf.toString('utf8'));   // refuse a config Piper could not read
    const sum = sha256(onnx);
    if (expectedSha256 && sum !== expectedSha256) throw new Error('the model does not match the approved SHA-256');

    const onnxPath = await currentModel(voiceDir);
    if (!onnxPath) throw new Error(`no current .onnx under ${voiceDir}`);
    const jsonPath = `${onnxPath}.json`;
    const stamp = stampNow(now);
    const tmpOnnx = `${onnxPath}.new-${stamp}`;
    const tmpJson = `${jsonPath}.new-${stamp}`;

    let previousSha256 = null;
    try { previousSha256 = sha256(await fs.readFile(onnxPath)); } catch { /* unreadable: still replaced */ }
    if (previousSha256 === sum) return { onnxPath, rollback: null, sha256: sum, unchanged: true };

    const rbDir = path.join(voiceDir, ROLLBACK_DIR, stamp);
    try {
        await writeSynced(tmpJson, jsonBuf);
        await writeSynced(tmpOnnx, onnx);
        if (sha256(await fs.readFile(tmpOnnx)) !== sum) throw new Error('the written model does not read back the same');
        await fs.mkdir(rbDir, { recursive: true, mode: 0o755 });
        await keepCopy(onnxPath, path.join(rbDir, path.basename(onnxPath)));
        await keepCopy(jsonPath, path.join(rbDir, path.basename(jsonPath)));
        await fs.writeFile(path.join(rbDir, 'manifest.json'), JSON.stringify({
            replacedAt: new Date(now()).toISOString(), onnx: path.relative(voiceDir, onnxPath),
            previousSha256, installedSha256: sum, ...meta,
        }, null, 2));
    } catch (e) {
        await fs.rm(tmpOnnx, { force: true });
        await fs.rm(tmpJson, { force: true });
        await fs.rm(rbDir, { recursive: true, force: true });
        throw e;
    }
    // The switch: two atomic renames, config first so the new model never starts with the old config.
    await fs.rename(tmpJson, jsonPath);
    await fs.rename(tmpOnnx, onnxPath);
    await pruneRollbacks(voiceDir, keep);
    return { onnxPath, rollback: rbDir, sha256: sum };
}

export async function listRollbacks(voiceDir) {
    const base = path.join(voiceDir, ROLLBACK_DIR);
    let names = [];
    try { names = (await fs.readdir(base, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
    names.sort().reverse();
    const out = [];
    for (const stamp of names) {
        let manifest = null;
        try { manifest = JSON.parse(await fs.readFile(path.join(base, stamp, 'manifest.json'), 'utf8')); } catch { /* no manifest */ }
        out.push({ stamp, manifest });
    }
    return out;
}

async function pruneRollbacks(voiceDir, keep) {
    const sets = await listRollbacks(voiceDir);
    for (const s of sets.slice(Math.max(1, keep))) await fs.rm(path.join(voiceDir, ROLLBACK_DIR, s.stamp), { recursive: true, force: true });
}

/** Restore the newest rollback set. @returns {Promise<{onnxPath:string, restored:string, rollback:string|null}>} */
export async function rollbackModelFiles(voiceDir, { keep = 3, now = () => Date.now() } = {}) {
    const [latest] = await listRollbacks(voiceDir);
    if (!latest) throw new Error('there is no earlier model to go back to');
    const setDir = path.join(voiceDir, ROLLBACK_DIR, latest.stamp);
    const files = await fs.readdir(setDir);
    const onnxName = files.find((f) => f.endsWith('.onnx'));
    if (!onnxName) throw new Error('the rollback set has no model');
    const onnx = await fs.readFile(path.join(setDir, onnxName));
    const json = await fs.readFile(path.join(setDir, `${onnxName}.json`));
    // Installing the old files keeps the model being replaced as its own rollback set (keep + 1 so the
    // set being restored is not pruned before it is removed below).
    const r = await installModelFiles(voiceDir, { onnx, json, meta: { rollbackOf: latest.stamp }, keep: keep + 1, now });
    await fs.rm(setDir, { recursive: true, force: true });
    await pruneRollbacks(voiceDir, keep);
    return { onnxPath: r.onnxPath, restored: latest.stamp, rollback: r.rollback };
}

export default { installModelFiles, rollbackModelFiles, listRollbacks, currentModel, ROLLBACK_DIR };
