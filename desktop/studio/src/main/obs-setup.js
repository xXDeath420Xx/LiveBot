'use strict';
/*
 * "Set up OBS for CertiFried": the opt-in changes behind the checklist. Each runs only on its own click.
 *
 *   installTheme({ srcDir, themesDir, now })   copy the three CertiFried Styles (.ovt) into OBS's themes folder
 *                                              (%APPDATA%\obs-studio\themes); a file of the same name that differs is
 *                                              kept as <name>.certifried-backup-<time>. Does not switch the theme.
 *   themeInstalled({ srcDir, themesDir })      true when every file is there and identical
 *   validateTheme(text)                        sanity check of an .ovt (meta block, ids, variable names)
 *   STARTER_SCENES / planStarterScenes(sceneNames, picks)   which starter scenes do not exist yet
 *   matchStarterScenes(sceneNames, picks)      for each starter scene, the OBS scene that already plays its part:
 *                                              the person's pick, else its name or a common alias ("START", "BRB",
 *                                              "Intermission", "Outro"...), compared without case or punctuation
 *   createStarterScenes(obs, names, picks)     obs-websocket CreateScene + a centred text source per scene; a starter
 *                                              scene that already has a match (by name, alias or pick) is never made
 */
const fs = require('node:fs');
const path = require('node:path');

const THEME_FILES = ['CertiFried.ovt', 'CertiFried_Light.ovt', 'CertiFried_Sand.ovt'];

function stamp(now) {
    const d = new Date(now);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function themesDirFor(obsDir) { return path.join(obsDir, 'themes'); }

function validateTheme(text) {
    const t = String(text);
    const meta = t.match(/@OBSThemeMeta\s*\{([^}]*)\}/);
    if (!meta) return { ok: false, error: 'no @OBSThemeMeta block' };
    const field = (k) => (meta[1].match(new RegExp(`${k}:\\s*'([^']*)'\\s*;`)) || [])[1];
    for (const k of ['name', 'id', 'extends', 'author', 'dark']) if (!field(k)) return { ok: false, error: `meta ${k} missing` };
    const vars = t.match(/@OBSThemeVars\s*\{([^}]*)\}/);
    if (!vars) return { ok: false, error: 'no @OBSThemeVars block' };
    for (const line of vars[1].split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('/*'))) {
        if (!/^--[A-Za-z0-9_]+:\s*[^;]+;$/.test(line)) return { ok: false, error: `bad variable line: ${line}` };
    }
    return { ok: true, id: field('id'), extends: field('extends'), name: field('name'), dark: field('dark') === 'true' };
}

function themeInstalled({ srcDir, themesDir }) {
    return THEME_FILES.every((f) => {
        try { return fs.readFileSync(path.join(themesDir, f)).equals(fs.readFileSync(path.join(srcDir, f))); } catch { return false; }
    });
}

function installTheme({ srcDir, themesDir, now = Date.now() }) {
    fs.mkdirSync(themesDir, { recursive: true });
    const copied = [];
    const backups = [];
    for (const f of THEME_FILES) {
        const src = fs.readFileSync(path.join(srcDir, f));
        const dst = path.join(themesDir, f);
        if (fs.existsSync(dst)) {
            if (fs.readFileSync(dst).equals(src)) { copied.push(f); continue; }
            const b = `${dst}.certifried-backup-${stamp(now)}`;
            fs.copyFileSync(dst, b, fs.constants.COPYFILE_EXCL);
            backups.push(path.basename(b));
        }
        const tmp = `${dst}.certifried-${process.pid}.tmp`;
        fs.writeFileSync(tmp, src);
        fs.renameSync(tmp, dst);
        copied.push(f);
    }
    return { themesDir, copied, backups };
}

const STARTER_SCENES = Object.freeze([
    { name: 'Starting Soon', text: 'Starting soon', aliases: ['start', 'starting', 'starting soon', 'stream starting', 'pre-stream', 'intro', 'countdown'] },
    { name: 'Be Right Back', text: 'Be right back', aliases: ['brb', 'be right back', 'break', 'intermission', 'away', 'pause'] },
    { name: 'Stream Ending', text: 'Thanks for watching', aliases: ['end', 'ending', 'stream ending', 'outro', 'offline', 'goodbye', 'thanks for watching'] },
]);

// Words that say nothing about a scene's part ("BRB Scene", "Starting Soon Screen", "The End").
const NOISE = new Set(['scene', 'screen', 'the', 'my', 'overlay', 'page']);
// Picks: { [starter name]: OBS scene name } to use that scene, '' (or missing) for automatic, CREATE to make a new one.
const CREATE = '__create__';

/** Lower-case words without accents or punctuation: "Pre-Stream!" -> ['pre', 'stream']. */
function sceneWords(name) {
    return String(name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, ' and ')
        .split(/[^a-z0-9]+/).filter((w) => w && !NOISE.has(w));
}
/** The comparison key: the words run together ("Be-Right Back" and "berightback" are the same). */
function sceneKey(name) { return sceneWords(name).join(''); }

/** 2 = the whole name is the starter's name or an alias; 1 = the alias is a run of whole words in it; 0 = no. */
function aliasScore(sceneName, starter) {
    const words = sceneWords(sceneName);
    const key = words.join('');
    if (!key) return 0;
    let best = 0;
    for (const alias of [starter.name, ...starter.aliases]) {
        const a = sceneWords(alias);
        if (a.join('') === key) return 2;
        for (let i = 0; i + a.length <= words.length; i++) {
            if (a.every((w, j) => words[i + j] === w)) { best = 1; break; }
        }
    }
    return best;
}

/**
 * Which existing OBS scene plays each starter scene's part. Each OBS scene fills at most one part.
 * Order: the person's picks, then whole-name matches, then names that contain an alias (e.g. "Stream Starting Soon 2").
 * @returns {Array<{ name, text, match: string|null, how: 'picked'|'name'|'alias'|'contains'|'create'|null }>}
 */
function matchStarterScenes(sceneNames = [], picks = {}) {
    const scenes = [...new Set((sceneNames || []).map(String))];
    const used = new Set();
    const out = STARTER_SCENES.map((s) => ({ name: s.name, text: s.text, match: null, how: null }));
    // 1. picks. A pick of a scene that no longer exists counts as automatic.
    out.forEach((o) => {
        const p = picks?.[o.name];
        if (p === CREATE) { o.how = 'create'; return; }
        if (p && scenes.includes(p) && !used.has(p)) { o.match = p; o.how = 'picked'; used.add(p); }
    });
    // 2. and 3. automatic, best score first, OBS's order within a score.
    for (const tier of [2, 1]) {
        out.forEach((o, i) => {
            if (o.match || o.how === 'create') return;
            const hit = scenes.find((x) => !used.has(x) && aliasScore(x, STARTER_SCENES[i]) === tier);
            if (!hit) return;
            o.match = hit;
            o.how = tier === 2 ? (sceneKey(hit) === sceneKey(o.name) ? 'name' : 'alias') : 'contains';
            used.add(hit);
        });
    }
    // "Make a new one" still never makes a second scene with the starter's own name.
    out.forEach((o) => {
        if (o.how !== 'create') return;
        const same = scenes.find((x) => sceneKey(x) === sceneKey(o.name));
        if (same) { o.match = same; o.how = 'name'; }
    });
    return out;
}

/** The starter scenes to create: those with no match. */
function planStarterScenes(sceneNames = [], picks = {}) {
    const missing = new Set(matchStarterScenes(sceneNames, picks).filter((m) => !m.match).map((m) => m.name));
    return STARTER_SCENES.filter((s) => missing.has(s.name));
}

async function createStarterScenes(obs, names, picks = {}) {
    if (!obs?.connected) { const e = new Error('Connect OBS first.'); e.code = 'obs_not_connected'; throw e; }
    const wanted = STARTER_SCENES.filter((s) => names.includes(s.name));
    const list = await obs.call('GetSceneList');
    const existing = (list.scenes || []).map((s) => s.sceneName);
    const inputs = new Set(((await obs.call('GetInputList')).inputs || []).map((i) => i.inputName));
    const created = [];
    for (const s of planStarterScenes(existing, picks).filter((x) => wanted.includes(x))) {
        await obs.call('CreateScene', { sceneName: s.name });
        let inputName = `${s.name} text`;
        for (let n = 2; inputs.has(inputName); n++) inputName = `${s.name} text ${n}`;
        await obs.call('CreateInput', {
            sceneName: s.name, inputName, inputKind: 'text_gdiplus_v3', sceneItemEnabled: true,
            inputSettings: { text: s.text, font: { face: 'Segoe UI', size: 96, style: 'Bold', flags: 1 }, align: 'center', valign: 'center', color: 0xffffffff },
        });
        inputs.add(inputName);
        created.push(s.name);
    }
    return { created };
}

module.exports = { THEME_FILES, themesDirFor, validateTheme, themeInstalled, installTheme, STARTER_SCENES, STARTER_CREATE: CREATE, sceneKey, matchStarterScenes, planStarterScenes, createStarterScenes };
