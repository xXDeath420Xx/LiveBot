/*
 * Makes the small list of names (core/destiny/definitions.js) out of Bungie's definition files, in a process of its own: together they are
 * 120 MB of JSON. It knows no secret, asks for public files only, and writes the result to the file it is given.
 *
 *   node definitions-worker.mjs <out file>      stdin: { version, files: { DestinyActivityDefinition: '/common/...json', ... } }
 */
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const RAID = 2043403989;      // DestinyActivityTypeDefinition "Raid"
const DUNGEON = 608898761;    // "Dungeon"
const RAID_MODE = 4, DUNGEON_MODE = 82;
export const XUR = 2190858386; // DestinyVendorDefinition "Xûr", the one in the game now
const SHOWN_ITEMS = new Set([2, 3, 16, 24]);   // armour, weapon, subclass, ghost

const nameOf = (d) => d?.displayProperties?.name || '';

/** "Vault of Glass: Master" is Vault of Glass. All the weeks and returns of the Pantheon are one. */
export function activityName(a) {
    const name = a.originalDisplayProperties?.name || nameOf(a);
    return /pantheon|^featured (encore|reprise):/i.test(`${name} ${nameOf(a)}`) ? 'The Pantheon' : name.split(':')[0].trim();
}

/** 'raid', 'dungeon' or null. The type decides; older entries have only their modes. A type comes first: a raid can be marked with the mode of a dungeon. */
export function activityKind(a) {
    if (a.activityTypeHash === RAID) return 'raid';
    if (a.activityTypeHash === DUNGEON) return 'dungeon';
    const modes = [...(a.activityModeTypes || []), a.directActivityModeType];
    return modes.includes(RAID_MODE) ? 'raid' : modes.includes(DUNGEON_MODE) ? 'dungeon' : null;
}

/** The parts of the definitions the bot shows. `d` holds the files by their short names. */
export function distill({ activities = {}, items = {}, records = {}, milestones = {}, vendors = {} }) {
    const out = { activities: {}, raids: {}, dungeons: {}, items: {}, seals: [], milestones: {}, wares: {} };
    for (const [hash, a] of Object.entries(activities)) {
        const name = nameOf(a);
        if (!name) continue;
        out.activities[hash] = name;
        const kind = activityKind(a);
        if (kind) out[kind === 'raid' ? 'raids' : 'dungeons'][hash] = activityName(a);
    }
    for (const [hash, i] of Object.entries(items)) {
        if (SHOWN_ITEMS.has(i.itemType) && nameOf(i)) out.items[hash] = [nameOf(i), i.itemTypeDisplayName || '', i.inventory?.tierType || 0];
    }
    for (const [hash, r] of Object.entries(records)) {
        if (!r.titleInfo?.hasTitle || r.forTitleGilding) continue;
        const title = Object.values(r.titleInfo.titlesByGender || {})[0];
        if (title) out.seals.push([hash, title, r.titleInfo.gildingTrackingRecordHash ? String(r.titleInfo.gildingTrackingRecordHash) : null]);
    }
    // Everything Xûr can have, and what is paid with, by number; the names follow when the items are read.
    for (const ware of vendors[XUR]?.itemList || []) for (const { itemHash } of [ware, ...(ware.currencies || [])]) out.wares[itemHash] = null;
    for (const [hash, m] of Object.entries(milestones)) if (nameOf(m)) out.milestones[hash] = [nameOf(m), m.displayProperties.description || ''];
    return out;
}

async function main() {
    let text = '';
    for await (const chunk of process.stdin) text += chunk;
    const { version, files } = JSON.parse(text);
    const read = async (name) => {
        const path = files[name];
        if (!/^\/common\/destiny2_content\/json\/[\w/.-]+\.json$/.test(path || '')) throw new Error(`no file for ${name}`);
        const res = await fetch(`https://www.bungie.net${path}`, { headers: { 'User-Agent': 'CertiFried (+https://certifriedmultitool.com)' }, signal: AbortSignal.timeout(120_000) });
        if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
        return res.json();
    };
    // One after the other, and only a part of each is kept: the largest is 60 MB.
    const part = {};
    for (const [key, name] of [['activities', 'DestinyActivityDefinition'], ['records', 'DestinyRecordDefinition'], ['milestones', 'DestinyMilestoneDefinition'], ['vendors', 'DestinyVendorDefinition'], ['items', 'DestinyInventoryItemLiteDefinition']]) {
        const file = await read(name);
        const made = distill({ [key]: file });
        for (const [k, v] of Object.entries(made)) if (!part[k] || Object.keys(v).length) part[k] = v;
        if (key === 'items') part.wares = Object.fromEntries(Object.keys(part.wares).filter((h) => nameOf(file[h])).map((h) => [h, nameOf(file[h])]));
    }
    for (const k of ['raids', 'dungeons', 'items', 'seals']) if (!Object.keys(part[k]).length) throw new Error(`no ${k} in the definitions`);
    const out = process.argv[2];
    await fs.writeFile(`${out}.${process.pid}.tmp`, JSON.stringify({ version, ...part }));
    await fs.rename(`${out}.${process.pid}.tmp`, out);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((err) => { console.error(err.message); process.exitCode = 1; });
}
