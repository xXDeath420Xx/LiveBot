/*
 * What the numbers in Bungie's answers are called: raids, dungeons, weapons, titles, milestones.
 *
 * Bungie's definitions ("the manifest") are 120 MB of JSON for what we show. One process fetches them (the main bot, once an hour it looks
 * whether the version changed: refreshDefinitions, from jobs/destiny-scheduler.js), a child process makes one small file of names out of them
 * (definitions-worker.mjs), and every other process reads that file when somebody first asks for something, not when it starts.
 * Until the file is there, a name is missing and the answer says so in general words.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import logger from '../../utils/logger.js';
import { askBungie, BungieError } from './bungie.js';

const FOLDER = fileURLToPath(new URL('../../data/destiny/', import.meta.url));
const WORKER = fileURLToPath(new URL('./definitions-worker.mjs', import.meta.url));
const LOOK_AGAIN_MS = 10 * 60_000;
const BUILD_LIMIT_MS = 5 * 60_000;
const NAMES_FORMAT = 2;   // goes up when definitions-worker.mjs keeps something else
const FILES = ['DestinyActivityDefinition', 'DestinyRecordDefinition', 'DestinyMilestoneDefinition', 'DestinyVendorDefinition', 'DestinyInventoryItemLiteDefinition'];

const EMPTY = Object.freeze({ version: null, activities: {}, raids: {}, dungeons: {}, items: {}, seals: [], milestones: {}, wares: {} });
let have = { names: EMPTY, changed: 0, looked: 0 };
let reading = null;
let given = null;   // names a test gave

const fileIn = (folder) => path.join(folder, 'names-en.json');
const failedIn = (folder) => path.join(folder, 'names-failed.json');

/** The names, from memory; the file is looked at again every ten minutes. Never throws. Who asks during a look waits for it. */
export async function names({ folder = FOLDER, now = Date.now() } = {}) {
    if (given) return given;
    if (now - have.looked < (have.names === EMPTY ? 30_000 : LOOK_AGAIN_MS)) return have.names;
    return reading ??= look(folder, now).finally(() => { reading = null; });
}
async function look(folder, now) {
    try {
        const { mtimeMs } = await fs.stat(fileIn(folder));
        if (mtimeMs !== have.changed) have = { names: { ...EMPTY, ...JSON.parse(await fs.readFile(fileIn(folder), 'utf8')) }, changed: mtimeMs, looked: now };
    } catch (err) {
        if (err.code !== 'ENOENT') logger.warn(`[Destiny] the names could not be read: ${err.message}`);
    }
    have.looked = now;
    return have.names;
}
/** The names, or a BungieError 'names' while there are none: nothing is worked out without them, and nothing false is remembered. */
export async function neededNames() {
    const known = await names();
    if (!known.version) throw new BungieError('names');
    return known;
}
/** For tests: these names instead of the file; null for the file again. */
export function _useNames(value) { given = value && { ...EMPTY, ...value }; have = { names: EMPTY, changed: 0, looked: 0 }; reading = null; }

function build(input, out) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--max-old-space-size=1024', WORKER, out], { stdio: ['pipe', 'ignore', 'pipe'], env: {} });
        let said = '';
        const limit = setTimeout(() => child.kill('SIGKILL'), BUILD_LIMIT_MS);
        child.stderr.on('data', (chunk) => { said = (said + chunk).slice(-300); });
        child.stdin.on('error', () => { /* it ended first; its end says why */ });
        child.on('error', (err) => { said = err.message; });
        child.on('close', (code) => { clearTimeout(limit); if (code === 0) resolve(); else reject(new Error(said.trim() || 'it took too long')); });
        child.stdin.end(JSON.stringify(input));
    });
}

// A version whose file could not be made: the next tries are an hour, six hours and then a day apart. Each costs 120 MB and a gigabyte of memory,
// so the wait is written down next to the names: a restart does not begin again.
const WAITS = [1, 6, 24].map((h) => h * 3_600_000);
const NEVER = Object.freeze({ version: null, times: 0, until: 0 });
const lastFailure = (folder) => fs.readFile(failedIn(folder), 'utf8').then((t) => ({ ...NEVER, ...JSON.parse(t) }), () => NEVER);

/** Look whether Bungie has a new version, and make the file again if so. Returns 'same', 'made', 'waiting' (after a failure) or throws. */
export async function refreshDefinitions({ folder = FOLDER, make = build } = {}) {
    const manifest = await askBungie('/Destiny2/Manifest/', { maxWait: 30_000 });
    const files = manifest?.jsonWorldComponentContentPaths?.en || {};
    if (!manifest?.version || FILES.some((f) => !files[f])) throw new Error('the manifest names no files');
    const version = `${NAMES_FORMAT}:${manifest.version}`;
    const out = fileIn(folder);
    const now = await fs.readFile(out, 'utf8').then((t) => JSON.parse(t).version, () => null);
    if (now === version) return 'same';
    const failed = await lastFailure(folder);
    if (failed.version === version && Date.now() < failed.until) return 'waiting';
    try {
        await fs.mkdir(folder, { recursive: true });
        await make({ version, files: Object.fromEntries(FILES.map((f) => [f, files[f]])) }, out);
    } catch (err) {
        const times = failed.version === version ? failed.times + 1 : 1;
        await fs.writeFile(failedIn(folder), JSON.stringify({ version, times, until: Date.now() + WAITS[Math.min(times, WAITS.length) - 1] })).catch(() => { /* then the next hour tries again */ });
        throw err;
    }
    await fs.rm(failedIn(folder), { force: true });
    have.looked = 0;
    logger.info('[Destiny] the names were made again for a new version of the game');
    return 'made';
}
