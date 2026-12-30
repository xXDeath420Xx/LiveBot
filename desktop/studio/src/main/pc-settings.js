'use strict';
/*
 * Studio 0.2.31: the Voice tab's PC control settings (voice.pc), checked in the main process before they are saved, and
 * the "What can I say" list. No Electron here, so both are tested directly.
 *
 *   cleanPcPatch(patch, { appIds, openWithIds = appIds, exists, current, picked, browsers = [] })  -> { ok: true, value } | { ok: false, error }
 *       patch    the part of voice.pc to change: { enabled?, whileLive?, leadWord?, folders?, nicknames?, openWith? }; other keys are
 *                ignored, and only the keys it has are in value (a list replaces the whole saved list)
 *       appIds   the ids of the apps scanned from the Start menu (pc-lists.js: 'a-<slug>')
 *       openWithIds  the ones that may open files: the desktop programs (F3: Store apps never take a file)
 *       exists   (path) -> true when the path is a folder on this PC; asked only for a path in newFolderPaths()
 *       current  the saved voice.pc: a nickname or open-with entry already saved stays allowed after its app goes, and
 *                a folder whose path is already saved is not checked again (an unplugged drive or an offline NAS never
 *                blocks renaming or removing another folder)
 *       browsers browser ids found on this PC (web-browser found()); a saved current.browser stays allowed after its browser goes
 *       picked   (path) -> true when the streamer picked that path in the folder dialog (main.js voice:pc-pick-folder);
 *                H9: a new network path (\\server\share) is accepted, and looked up, only then
 *       enabled    a boolean
 *       whileLive  a boolean (Task 12b: keep PC control on while streaming; off pauses it while live)
 *       leadWord   trimmed, spaces squeezed, at most MAX_NAME characters; voice-match normalise() of it (what pc-voice
 *                  compares, one word or several) must keep two letters or digits, so a filler ("um") is refused;
 *                  saved as it is listened for (H7: "um computer" is saved as "computer", see usedLead);
 *                  empty = keep the saved one (left out of value)
 *       names      (folders, nicknames) need a letter A to Z or a digit: what is said is matched by those (H8)
 *       folders    at most MAX_LIST { name, path }: name 1..MAX_NAME characters, not one of KNOWN_FOLDERS, no two alike;
 *                  path a full Windows path (C:\... or \\server\share\...; no "..", no \\?\ or \\.\ device paths) that
 *                  exists (checked only when it is new or changed); a new \\server\share path only when picked (H9)
 *       nicknames  at most MAX_LIST { name, app }: name 1..MAX_NAME characters, no two alike; app a scanned app id
 *       openWith   at most MAX_LIST openWithIds, duplicates dropped (R27: the only programs a file is handed to)
 *       sites      at most MAX_LIST { name, url } (voice browser): name as a nickname's (letter or digit, 1..MAX_NAME, no two
 *                  alike; it may match an app nickname, they are other lists); url stored as web-address nicknameUrl() gives it
 *       browser    'auto', one of `browsers` (the ids found on this PC) or the one already saved
 *       webGuessAi, webFirstResult  booleans;  webAiModel  a model name, 1..MAX_MODEL of A-Z a-z 0-9 . _ : / -
 *       One bad part refuses the whole patch, with a message for the streamer.
 *   newFolderPaths(patch, current, { picked })  -> string[]   the full paths in patch.folders that are not saved yet (at
 *       most MAX_LIST + 1, no duplicates; a network path only when picked, H9): the only ones the caller looks up on
 *       disk, asynchronously, before cleanPcPatch
 *   isNetworkPath(path)  -> boolean   \\server\share or //server/share
 *   pcHelpGroups(leadWord)  -> [{ title, items: [{ say, label }], note? }]   every action of pc-commands.json once, by area;
 *                           the Browser group's note says that "wrong site" closes the tab in front and how to get it back
 *       (Apps, Windows, Sound, Media, Files and folders, Other): say = '<lead word>, <its example>', label = pc-labels.js
 */
const path = require('node:path');
const COMMANDS = require('./pc-commands.json');
const { pcLabel } = require('./pc-labels');
const { normalise } = require('./voice-match');
const { nicknameUrl } = require('./web-address');

const MAX_NAME = 40;
const MAX_LIST = 50;
const MAX_PATH = 500;
const MAX_MODEL = 100;
const DEFAULT_LEAD = 'computer';
// pc-lists.js adds these by itself (Screenshots when Pictures\Screenshots exists)
const KNOWN_FOLDERS = Object.freeze(['Desktop', 'Documents', 'Downloads', 'Music', 'Pictures', 'Videos', 'Screenshots']);

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const squeeze = (s) => s.replace(/\s+/g, ' ').trim();
const key = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

class Refused extends Error {}
const refuse = (msg) => { throw new Refused(msg); };

function cleanName(v, what) {
    if (typeof v !== 'string') refuse(`Give each ${what} a name.`);
    const s = squeeze(v);
    if (!s) refuse(`Give each ${what} a name.`);
    // H8: what you say is matched by its letters A to Z and digits (voice-match), so a name with none could never be said
    if (!key(s)) refuse(`"${s.slice(0, MAX_NAME)}" has no letters A to Z or digits, and Studio matches what you say by those. Give the ${what} a name with some, for example "${what === 'folder' ? 'Clips' : 'chat'}".`);
    if (s.length > MAX_NAME) refuse(`A ${what} name can be at most ${MAX_NAME} characters ("${s.slice(0, MAX_NAME)}...").`);
    return s;
}

/**
 * H7: the lead word as pc-voice listens for it (voice-match normalise() drops fillers): whole filler words are left out of
 * what is saved ("um computer" → "computer", "Um, Computer" → "Computer"), so the Voice tab shows what is used; a filler
 * joined to a word by a sign ("um-computer") saves the listened-for words themselves ("computer").
 */
function usedLead(w) {
    const kept = w.split(' ').filter((t) => normalise(t)).join(' ');
    const parts = kept.split(/[^\p{L}\p{N}‘’ʼ'`]+/u).filter(Boolean);
    return parts.every((p) => normalise(p)) ? kept : normalise(w);
}

function cleanList(v, what) {
    if (!Array.isArray(v)) refuse(`The ${what} must be a list.`);
    if (v.length > MAX_LIST) refuse(`At most ${MAX_LIST} ${what}.`);
    return v;
}

function isFullPath(p) {
    const s = p.replace(/\//g, '\\');
    if (s.startsWith('\\\\?\\') || s.startsWith('\\\\.\\')) return false;              // device paths
    if (!/^[a-zA-Z]:\\/.test(s) && !/^\\\\[^\\]+\\[^\\]+/.test(s)) return false;       // C:\... or \\server\share
    if (s.split('\\').some((part) => part === '..' || part === '.')) return false;
    return path.win32.isAbsolute(s);
}

const savedPaths = (current) => new Set((isObj(current) && Array.isArray(current.folders) ? current.folders : [])
    .filter((f) => isObj(f) && typeof f.path === 'string').map((f) => f.path));

/** H9: a share (\\server\share or //server/share): looking it up makes Windows reach out to that computer. */
const isNetworkPath = (p) => /^[\\/]{2}/.test(String(p));
/** H9: a new network path counts only when the streamer picked it in the folder dialog (picked(path) from main). */
const pickedOk = (picked, p) => { try { return typeof picked === 'function' && picked(p) === true; } catch { return false; } };

function newFolderPaths(patch, current, { picked } = {}) {
    if (!isObj(patch) || !Array.isArray(patch.folders)) return [];
    const saved = savedPaths(current);
    const out = [];
    for (const f of patch.folders.slice(0, MAX_LIST + 1)) {
        const p = isObj(f) ? f.path : null;
        if (typeof p !== 'string' || !p || p.length > MAX_PATH || !isFullPath(p) || saved.has(p) || out.includes(p)) continue;
        if (isNetworkPath(p) && !pickedOk(picked, p)) continue;   // never looked up (H9)
        out.push(p);
    }
    return out;
}

function cleanFolders(v, exists, saved, picked) {
    const seen = new Set();
    const known = new Set(KNOWN_FOLDERS.map(key));
    return cleanList(v, 'folders').map((f) => {
        if (!isObj(f)) refuse('Each folder needs a name and a folder.');
        const name = cleanName(f.name, 'folder');
        const k = key(name);
        if (k === 'screenshots') refuse(`"${name}" is the name Studio already uses for your Pictures\\Screenshots folder. Give this folder another name.`);
        if (known.has(k)) refuse(`"${name}" is always there: ${KNOWN_FOLDERS.slice(0, 5).join(', ')} and ${KNOWN_FOLDERS[5]} need not be added (and Screenshots when Pictures\\Screenshots exists). Give this folder another name.`);
        if (seen.has(k)) refuse(`There is already a folder called "${name}". Give each folder its own name.`);
        seen.add(k);
        if (typeof f.path !== 'string' || !f.path || f.path.length > MAX_PATH || !isFullPath(f.path)) refuse(`"${name}" needs the full path of a folder on this PC. Use Add folder to pick it.`);
        let there = saved.has(f.path);
        if (!there && isNetworkPath(f.path) && !pickedOk(picked, f.path)) refuse(`"${name}" is a network folder. Use Add folder to pick it, so Studio knows you chose it.`);
        if (!there) { try { there = !!exists(f.path); } catch { there = false; } }
        if (!there) refuse(`The folder for "${name}" is no longer there. Remove it or pick it again.`);
        return { name, path: f.path };
    });
}

function cleanNicknames(v, known, saved) {
    const seen = new Set();
    const savedKeys = new Set(saved.filter(isObj).map((n) => `${n.name}\u0000${n.app}`));
    return cleanList(v, 'nicknames').map((n) => {
        if (!isObj(n)) refuse('Each nickname needs a name and an app.');
        const name = cleanName(n.name, 'nickname');
        if (typeof n.app !== 'string' || !n.app) refuse(`Pick the app "${name}" stands for.`);
        if (!known.has(n.app) && !savedKeys.has(`${name}\u0000${n.app}`)) refuse(`The app for "${name}" is not one Studio found in the Start menu. Pick it from the list.`);
        const k = key(name);
        if (seen.has(k)) refuse(`The nickname "${name}" is already used. Give each app its own nickname.`);
        seen.add(k);
        return { name, app: n.app };
    });
}

function cleanSites(v) {
    const seen = new Set();
    return cleanList(v, 'website nicknames').map((n) => {
        if (!isObj(n)) refuse('Each website nickname needs a name and an address.');
        const name = cleanName(n.name, 'nickname');
        const k = key(name);
        if (seen.has(k)) refuse(`The nickname "${name}" is already used. Give each website its own nickname.`);
        seen.add(k);
        const url = typeof n.url === 'string' ? nicknameUrl(n.url) : null;
        if (!url) {
            refuse(`The address for "${name}" is not one Studio can open. Give a website such as orsokuma.com (https only unless you type http://), not an IP address, and at most 300 characters.`);
        }
        return { name, url };
    });
}

function cleanOpenWith(v, known, saved, programs) {
    const was = new Set(saved.filter((x) => typeof x === 'string'));
    const out = [];
    for (const id of cleanList(v, 'programs to open files with')) {
        if (typeof id === 'string' && known.has(id) && !programs.has(id) && !was.has(id)) refuse('Files open only in desktop programs that can be handed a file (not Store apps, nor apps that start through their updater, such as Discord). Pick one from the list.');
        if (typeof id !== 'string' || !id || (!programs.has(id) && !was.has(id))) refuse('Pick the programs to open files with from the list of apps Studio found in the Start menu.');
        if (!out.includes(id)) out.push(id);
    }
    return out;
}

function cleanPcPatch(patch, { appIds = [], openWithIds = appIds, exists = () => false, current = {}, picked = null, browsers = [] } = {}) {
    if (!isObj(patch)) return { ok: false, error: 'Nothing to change.' };
    const known = new Set(Array.isArray(appIds) ? appIds : []);
    const programs = new Set((Array.isArray(openWithIds) ? openWithIds : []).filter((id) => known.has(id)));
    const cur = isObj(current) ? current : {};
    const value = {};
    try {
        if (Object.hasOwn(patch, 'enabled')) {
            if (typeof patch.enabled !== 'boolean') refuse('PC control is either on or off.');
            value.enabled = patch.enabled;
        }
        if (Object.hasOwn(patch, 'whileLive')) {
            if (typeof patch.whileLive !== 'boolean') refuse('Keeping PC voice control on while streaming is either on or off.');
            value.whileLive = patch.whileLive;
        }
        if (Object.hasOwn(patch, 'leadWord')) {
            if (typeof patch.leadWord !== 'string') refuse('The lead word must be a word, such as "computer".');
            const w = squeeze(patch.leadWord);
            if (w) {
                if (w.length > MAX_NAME) refuse(`The lead word can be at most ${MAX_NAME} characters.`);
                if (key(w).length < 2) refuse('The lead word must be a word, such as "computer".');
                if (key(normalise(w)).length < 2) refuse(`Use a real word as the lead word, such as "computer". Filler sounds such as "${w}" are left out of what Whisper writes down.`);
                value.leadWord = usedLead(w);
            }
        }
        if (Object.hasOwn(patch, 'folders')) value.folders = cleanFolders(patch.folders, exists, savedPaths(cur), picked);
        if (Object.hasOwn(patch, 'nicknames')) value.nicknames = cleanNicknames(patch.nicknames, known, Array.isArray(cur.nicknames) ? cur.nicknames : []);
        if (Object.hasOwn(patch, 'sites')) value.sites = cleanSites(patch.sites);
        if (Object.hasOwn(patch, 'browser')) {
            const found = Array.isArray(browsers) ? browsers : [];
            if (typeof patch.browser !== 'string' || !patch.browser || !(patch.browser === 'auto' || found.includes(patch.browser) || patch.browser === cur.browser)) refuse('Pick one of the browsers Studio found on this PC.');
            value.browser = patch.browser;
        }
        if (Object.hasOwn(patch, 'webGuessAi')) {
            if (typeof patch.webGuessAi !== 'boolean') refuse('Guessing a website with the local AI is either on or off.');
            value.webGuessAi = patch.webGuessAi;
        }
        if (Object.hasOwn(patch, 'webFirstResult')) {
            if (typeof patch.webFirstResult !== 'boolean') refuse('Opening the first search result is either on or off.');
            value.webFirstResult = patch.webFirstResult;
        }
        if (Object.hasOwn(patch, 'webAiModel')) {
            const m = patch.webAiModel;
            if (typeof m !== 'string' || !m || m.length > MAX_MODEL || !/^[A-Za-z0-9._:/-]+$/.test(m)) refuse(`The AI model name can be at most ${MAX_MODEL} characters: letters, digits and . _ : / - only.`);
            value.webAiModel = m;
        }
        if (Object.hasOwn(patch, 'openWith')) value.openWith = cleanOpenWith(patch.openWith, known, Array.isArray(cur.openWith) ? cur.openWith : [], programs);
    } catch (e) {
        if (e instanceof Refused) return { ok: false, error: e.message };
        throw e;
    }
    return { ok: true, value };
}

const GROUPS = [
    ['Apps', (id) => id.startsWith('app.')],
    ['Windows', (id) => id.startsWith('window.')],
    ['Sound', (id) => id.startsWith('volume.') || id.startsWith('mic.')],
    ['Media', (id) => id.startsWith('media.')],
    ['Files and folders', (id) => id.startsWith('folder.') || id.startsWith('file.')],
    ['Browser', (id) => id.startsWith('web.') || id.startsWith('tab.')],
];
// a line shown under a group in "What can I say" (final fix 22: "wrong site" closes whatever tab is in front)
const NOTES = new Map([['Browser', '"Wrong site" closes the tab in front, then searches for what you said; "reopen the tab" brings the tab back.']]);

function pcHelpGroups(leadWord) {
    const lead = (typeof leadWord === 'string' && squeeze(leadWord)) || DEFAULT_LEAD;
    const groups = [...GROUPS.map(([title]) => ({ title, items: [], ...(NOTES.has(title) ? { note: NOTES.get(title) } : {}) })), { title: 'Other', items: [] }];
    for (const a of COMMANDS.actions) {
        const i = GROUPS.findIndex(([, test]) => test(a.id));
        groups[i < 0 ? groups.length - 1 : i].items.push({ say: `${lead}, ${a.say}`, label: pcLabel(a.id) });
    }
    return groups;
}

module.exports = { cleanPcPatch, newFolderPaths, isNetworkPath, pcHelpGroups, KNOWN_FOLDERS, MAX_NAME, MAX_LIST };
