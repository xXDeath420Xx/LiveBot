#!/usr/bin/env node
/**
 * Asks Bungie's API once for everything the Destiny 2 pages use and prints what came back: the HTTP status,
 * Bungie's own error code, and the names and types of the fields. Read-only: the two POST calls are searches.
 *
 *   node --env-file=.env scripts/bungie-check.mjs 'Name#1234' [--clan <clan id>] [--only <part of a label>]
 *
 * The key comes from BUNGIE_API_KEY in the environment. Never printed: the key, request headers, the values of
 * any field, the name that was asked for, ids, and the text of an error (it can repeat what was asked).
 * Exit code: 0 when every call that is needed answered, 1 when one did not, 2 when it could not start.
 */
import { pathToFileURL } from 'node:url';

export const BASE = 'https://www.bungie.net/Platform';
const USER_AGENT = 'CertiFried (+https://certifriedmultitool.com)';
const PAUSE_MS = 700;
const TIMEOUT_MS = 30000;
const MAX_WAIT_S = 60;

const NUMBER_KEY = /^-?\d+$/;
const LOCALE_KEY = /^[a-z]{2}(-[a-z]{2,4})?$/;
const PLAIN_KEY = /^[A-Za-z0-9_$.:-]{1,80}$/;
// Dictionaries from a statistic to its value: every entry looks the same, so the names come once and the shape once.
const STAT_MAPS = new Set(['allTime', 'allTimeTier1', 'allTimeTier2', 'allTimeTier3', 'values']);

/** The kind of a value, never the value itself. */
export function kindOf(value) {
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
    if (typeof value !== 'string') return typeof value;
    if (value === '') return 'string (empty)';
    if (/^-?\d+$/.test(value)) return 'string (digits)';
    if (/^\d{4}-\d\d-\d\dT/.test(value)) return 'string (date)';
    if (/^(https?:\/)?\/[^\s]*$/.test(value)) return 'string (path)';
    return 'string';
}

/**
 * The fields under `value` as lines "path: kinds". Lists and dictionaries with ids or languages as keys are
 * folded into one entry; a field that is missing in some of the entries is marked "optional".
 */
export function shapeOf(value, { maxLines = 400 } = {}) {
    const fields = new Map();   // path -> { kinds, parents seen with it }
    const parents = new Map();  // path -> how many objects were seen there
    const statNames = new Map();
    const note = (path, kind) => {
        if (!fields.has(path)) fields.set(path, { kinds: new Set(), seen: 0 });
        const f = fields.get(path);
        f.kinds.add(kind);
        f.seen++;
    };
    const walk = (v, path, depth) => {
        if (v === null || typeof v !== 'object') { note(path, kindOf(v)); return; }
        if (Array.isArray(v)) {
            note(path, v.length ? 'list' : 'list (empty)');
            for (const item of v) walk(item, `${path}[]`, depth + 1);
            return;
        }
        note(path, 'object');
        parents.set(path, (parents.get(path) || 0) + 1);
        const keys = Object.keys(v);
        if (!keys.length || depth > 14) return;
        const last = path.split('.').pop();
        if (keys.every((k) => NUMBER_KEY.test(k))) {
            for (const k of keys) walk(v[k], `${path}.<number>`, depth + 1);
        } else if (keys.length > 4 && keys.every((k) => LOCALE_KEY.test(k))) {
            for (const k of keys) walk(v[k], `${path}.<language>`, depth + 1);
        } else if (STAT_MAPS.has(last) && keys.every((k) => v[k] && typeof v[k] === 'object')) {
            if (!statNames.has(path)) statNames.set(path, new Set());
            for (const k of keys) {
                statNames.get(path).add(PLAIN_KEY.test(k) ? k : '<other>');
                walk(v[k], `${path}.<statistic>`, depth + 1);
            }
        } else {
            for (const k of keys) walk(v[k], `${path}.${PLAIN_KEY.test(k) ? k : '<other>'}`, depth + 1);
        }
    };
    walk(value, 'Response', 0);

    const lines = [];
    for (const [path, f] of fields) {
        const parent = path.slice(0, path.lastIndexOf('.'));
        const folded = path.endsWith('[]') || path.endsWith('>');
        const optional = !folded && parents.has(parent) && f.seen < parents.get(parent);
        lines.push(`${path}: ${[...f.kinds].sort().join(' | ')}${optional ? ' (optional)' : ''}`);
        if (statNames.has(path)) lines.push(`${path} has: ${[...statNames.get(path)].sort().join(', ')}`);
    }
    if (lines.length <= maxLines) return lines;
    return [...lines.slice(0, maxLines), `... and ${lines.length - maxLines} more fields`];
}

/** "Name#1234" as the two parts of Bungie's search; null when it is not such a name. */
export function splitName(text) {
    const m = /^(.{1,60})#(\d{1,4})$/u.exec(String(text || '').trim());
    return m ? { displayName: m[1].trim(), displayNameCode: Number(m[2]) } : null;
}

/** Runs every call one after the other. `ask` and `print` are given in the tests. */
export async function runCheck({ key, name, clanId = null, only = null, fetchImpl = fetch, print = console.log,
    wait = (ms) => new Promise((r) => { setTimeout(r, ms); }) }) {
    const failed = [];
    let first = true;

    /**
     * One call. `where` is the path as it may be printed, with {names} for the parts that are ids; `parts` fills
     * them. Returns Response, or null when there was none.
     */
    async function call(label, method, where, { parts = {}, query = '', body = null, needed = true, show = shapeOf } = {}) {
        const quiet = only && !label.toLowerCase().includes(only.toLowerCase());
        const missing = Object.entries(parts).find(([, v]) => v === null || v === undefined || v === '');
        const shown = `${method} ${where}${query}`;
        if (missing) {
            if (!quiet) print(`\n## ${label}\n${shown}\nnot asked: ${missing[0]} is not known from the calls before`);
            if (needed) failed.push(label);
            return null;
        }
        if (!first) await wait(PAUSE_MS);
        first = false;
        const path = where.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(String(parts[k])));
        const started = Date.now();
        let status = 0; let size = 0; let answer = null; let problem = null;
        try {
            const res = await fetchImpl(`${BASE}${path}${query}`, {
                method,
                headers: { 'X-API-Key': key, 'User-Agent': USER_AGENT, Accept: 'application/json',
                    ...(body ? { 'Content-Type': 'application/json' } : {}) },
                body: body ? JSON.stringify(body) : undefined,
                redirect: 'manual', // a redirect would carry the key to wherever it points
                signal: AbortSignal.timeout(TIMEOUT_MS),
            });
            status = res.status;
            const text = await res.text();
            size = Buffer.byteLength(text);
            try { answer = JSON.parse(text); } catch { problem = 'the answer is not JSON'; }
        } catch (err) {
            // Only the kind of the failure: a message can contain the header or the address.
            problem = `no answer (${String(err?.cause?.code || err?.name || 'error').replace(/[^\w-]/g, '')})`;
        }
        const code = Number.isInteger(answer?.ErrorCode) ? answer.ErrorCode : null;
        const ok = status === 200 && code === 1;
        const throttle = Number(answer?.ThrottleSeconds) || 0;
        if (!ok && needed) failed.push(label);
        if (!quiet || !ok) {
            print(`\n## ${label}\n${shown}`);
            print(`HTTP ${status || '-'}, ErrorCode ${code ?? '-'} (${String(answer?.ErrorStatus ?? '-').replace(/[^\w-]/g, '')}), `
                + `ThrottleSeconds ${throttle}, ${Math.max(1, Math.round(size / 1024))} kB, ${Date.now() - started} ms`);
            if (problem) print(problem);
            if (!quiet && ok) for (const line of show(answer.Response)) print(`  ${line}`);
        }
        if (throttle) await wait(Math.min(throttle, MAX_WAIT_S) * 1000);
        return ok ? answer.Response ?? null : null;
    }

    await call('Settings', 'GET', '/Settings/', {
        show: (r) => Object.entries(r?.systems || {})
            .filter(([k]) => /destiny|d2|clan|group|milestone|vendor|stats/i.test(k) && PLAIN_KEY.test(k))
            .map(([k, v]) => `systems.${k}.enabled: ${v?.enabled === true}`).sort(),
    });
    await call('Manifest', 'GET', '/Destiny2/Manifest/', {
        show: (r) => [...shapeOf({ ...r, jsonWorldComponentContentPaths: {} }),
            `component files (en): ${Object.keys(r?.jsonWorldComponentContentPaths?.en || {}).filter((k) => PLAIN_KEY.test(k)).join(', ')}`],
    });

    const found = await call('Search by name', 'POST', '/Destiny2/SearchDestinyPlayerByBungieName/-1/', { body: name });
    await call('Search, nobody has the name', 'POST', '/Destiny2/SearchDestinyPlayerByBungieName/-1/', {
        body: { displayName: 'nobody-certifried-check', displayNameCode: 1 }, needed: false });

    // With cross save the search gives the account that counts; without it, the first one is as good as another.
    const list = Array.isArray(found) ? found : [];
    const card = list.find((c) => c.crossSaveOverride && c.crossSaveOverride === c.membershipType) || list[0] || {};
    const who = { membershipType: card.membershipType, membershipId: card.membershipId };
    const profile = '/Destiny2/{membershipType}/Profile/{membershipId}/';
    const account = '/Destiny2/{membershipType}/Account/{membershipId}';

    await call('Linked profiles', 'GET', `${profile}LinkedProfiles/`, { parts: who });
    const basic = await call('Profile and characters', 'GET', profile, { parts: who, query: '?components=100,200' });
    await call('Equipment', 'GET', profile, { parts: who, query: '?components=205,300,304,305' });
    await call('Loadouts', 'GET', profile, { parts: who, query: '?components=206', needed: false });
    await call('Records', 'GET', profile, { parts: who, query: '?components=900' });
    await call('Presentation nodes', 'GET', profile, { parts: who, query: '?components=700', needed: false });
    await call('Metrics', 'GET', profile, { parts: who, query: '?components=1100', needed: false });

    await call('Account statistics', 'GET', `${account}/Stats/`, { parts: who, query: '?groups=General,Weapons' });
    await call('Statistics by mode', 'GET', `${account}/Character/0/Stats/`, {
        parts: who, query: '?groups=General&periodType=AllTime&modes=4,82,16,17,46,47,5,84,19,69,70,63,75' });
    const characters = Object.keys(basic?.characters?.data || {});
    const one = { ...who, characterId: characters[0] };
    await call('Raid history', 'GET', `${account}/Character/{characterId}/Stats/Activities/`, { parts: one, query: '?mode=4&count=5&page=0' });
    await call('Dungeon history', 'GET', `${account}/Character/{characterId}/Stats/Activities/`, { parts: one, query: '?mode=82&count=5&page=0' });
    await call('Weapons', 'GET', `${account}/Character/{characterId}/Stats/UniqueWeapons/`, { parts: one });
    const activities = await call('Activities added up', 'GET', `${account}/Character/{characterId}/Stats/AggregateActivityStats/`, { parts: one });

    const groups = await call('Clan of a player', 'GET', '/GroupV2/User/{membershipType}/{membershipId}/0/1/', { parts: who });
    const clan = clanId || groups?.results?.[0]?.group?.groupId || null;
    const detail = await call('Clan', 'GET', '/GroupV2/{clanId}/', { parts: { clanId: clan } });
    await call('Clan by name', 'POST', '/GroupV2/NameV2/', {
        parts: { 'clan name': detail?.detail?.name }, body: { groupName: detail?.detail?.name, groupType: 1 } });
    await call('Clan members', 'GET', '/GroupV2/{clanId}/Members/', { parts: { clanId: clan }, query: '?currentpage=1' });
    await call('Clan that does not exist', 'GET', '/GroupV2/1/', { needed: false });

    const milestones = await call('Milestones', 'GET', '/Destiny2/Milestones/');
    const milestone = Object.keys(milestones || {})[0];
    await call('Text of a milestone', 'GET', '/Destiny2/Milestones/{hash}/Content/', { parts: { hash: milestone }, needed: false });
    await call('One definition', 'GET', '/Destiny2/Manifest/DestinyMilestoneDefinition/{hash}/', { parts: { hash: milestone }, needed: false });
    await call('One activity', 'GET', '/Destiny2/Manifest/DestinyActivityDefinition/{hash}/', {
        parts: { hash: activities?.activities?.[0]?.activityHash }, needed: false });
    // Bungie marks this one as a preview. Used for Xûr: how many vendors have sales says whether he is here (public data of the game).
    await call('Public vendors', 'GET', '/Destiny2/Vendors/', { query: '?components=400,401,402',
        show: (r) => [...shapeOf(r), `vendors with sales: ${Object.keys(r?.sales?.data || {}).filter((h) => NUMBER_KEY.test(h)).join(', ') || 'none'}`] });

    print(failed.length ? `\nNot as needed: ${failed.join('; ')}` : '\nEvery call that is needed answered.');
    return { failed };
}

function argument(args, flag) {
    const at = args.indexOf(flag);
    return at === -1 ? null : args.splice(at, 2)[1] || null;
}

async function main() {
    const args = process.argv.slice(2);
    const clanId = argument(args, '--clan');
    const only = argument(args, '--only');
    const name = splitName(args[0]);
    const key = String(process.env.BUNGIE_API_KEY || '').trim();
    if (!name || (clanId && !/^\d{1,19}$/.test(clanId))) {
        console.error("Usage: node --env-file=.env scripts/bungie-check.mjs 'Name#1234' [--clan <clan id>] [--only <part of a label>]");
        return 2;
    }
    if (!/^[\x21-\x7e]+$/.test(key)) {
        console.error(key ? 'BUNGIE_API_KEY holds characters that cannot be sent.' : 'BUNGIE_API_KEY is not set in the environment.');
        return 2;
    }
    const { failed } = await runCheck({ key, name, clanId, only });
    return failed.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = await main().catch((err) => {
        console.error(`Stopped: ${err?.name || 'error'}`);
        return 2;
    });
}
