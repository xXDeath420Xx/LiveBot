/*
 * One player of Destiny 2: who they are, their characters, numbers, clears, weapons and equipment, made of Bungie's answers (bungie.js).
 *
 * A player is { type, id, name }: the platform and number of the account Bungie counts with, and the Bungie name. Whatever an answer lacks
 * is null or an empty list here, never a guess: components are left out when somebody keeps them private, and old accounts lack fields.
 */
import { askBungie, BungieError, remember } from './bungie.js';
import { names, neededNames } from './definitions.js';

const MINUTE = 60_000;
const CLASS = ['Titan', 'Hunter', 'Warlock'];
const RACE = ['Human', 'Awoken', 'Exo'];
const PLATFORM = { 1: 'Xbox', 2: 'PlayStation', 3: 'Steam', 4: 'Battle.net', 5: 'Stadia', 6: 'Epic Games' };
const PRIVATE_COMPONENT = 2;          // ComponentPrivacySetting.Private
const NOT_COMPLETED = 4;              // DestinyRecordState.ObjectiveNotCompleted
export const platformName = (type) => PLATFORM[type] || 'another platform';

const digits = (v) => (/^\d{1,20}$/.test(String(v ?? '')) ? String(v) : null);
const time = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) && t > 0 ? t : null; };
/** The number behind a statistic, or null. */
const stat = (stats, key) => { const v = stats?.[key]?.basic?.value; return Number.isFinite(v) ? v : null; };

// ── who ─────────────────────────────────────────────────────────────────────────────────────

/** "Name#1234" as Bungie's search takes it, or null. */
export function parseBungieName(text) {
    const m = /^(.{1,32}?)\s*#\s*(\d{1,4})$/u.exec(String(text || '').trim());
    return m ? { displayName: m[1].trim(), displayNameCode: Number(m[2]) } : null;
}
/** The name with its number in four digits, as the game shows it. Without a number (very old accounts) the bare name. */
export function bungieName(card) {
    const name = card?.bungieGlobalDisplayName || card?.displayName || card?.LastSeenDisplayName || 'Unknown player';
    const code = card?.bungieGlobalDisplayName ? card.bungieGlobalDisplayNameCode : null;
    return (Number.isInteger(code) ? `${name}#${String(code).padStart(4, '0')}` : name).slice(0, 60);
}

/**
 * The accounts that can be asked for, out of one person's search result. With cross save every platform is in the list and names the one
 * that counts (crossSaveOverride); the others only answer "no such account".
 */
export function accountsThatCount(list) {
    const cards = (Array.isArray(list) ? list : []).filter((c) => digits(c?.membershipId) && PLATFORM[c.membershipType]);
    const primary = cards.filter((c) => c.crossSaveOverride && c.crossSaveOverride === c.membershipType);
    if (primary.length) return primary;
    const free = cards.filter((c) => !c.crossSaveOverride);
    return free.length ? free : cards.slice(0, 1);
}

const player = (card) => ({ type: card.membershipType, id: digits(card.membershipId), name: bungieName(card) });

/** The player with a Bungie name. Somebody with several platforms and no cross save: the one played last. Throws a BungieError. */
export async function findPlayer(text, { maxWait } = {}) {
    const name = parseBungieName(text);
    if (!name) throw new BungieError('not_found', { message: 'A Bungie name looks like Name#1234. The game shows it with the number.' });
    return remember(`who:${name.displayName.toLowerCase()}#${name.displayNameCode}`, 60 * MINUTE, async () => {
        const accounts = accountsThatCount(await askBungie('/Destiny2/SearchDestinyPlayerByBungieName/-1/', { body: name, maxWait }));
        if (!accounts.length) throw new BungieError('not_found', { message: 'Nobody in Destiny 2 has that Bungie name. Check the spelling and the number.' });
        return playedLast(accounts, { maxWait });
    });
}

/** Of the accounts of one person, the one they played last. */
export async function playedLast(accounts, { maxWait } = {}) {
    const first = player(accounts[0]);
    if (accounts.length === 1) return first;
    const linked = await askBungie(`/Destiny2/${first.type}/Profile/${first.id}/LinkedProfiles/`, { maxWait }).catch((err) => { if (err.kind === 'busy' || err.kind === 'maintenance') throw err; return null; });
    const played = new Map((linked?.profiles || []).map((p) => [digits(p.membershipId), time(p.dateLastPlayed) ?? 0]));
    return accounts.map(player).sort((a, b) => (played.get(b.id) ?? 0) - (played.get(a.id) ?? 0))[0];
}

// ── the profile ─────────────────────────────────────────────────────────────────────────────

const isPrivate = (component) => component?.privacy === PRIVATE_COMPONENT && !component.data;

/** The titles somebody has: [{ title, gilded }], gilded being how often. `records`: component Records. */
export function sealsOf(answer, seals) {
    const all = { ...Object.assign({}, ...Object.values(answer?.characterRecords?.data || {}).map((c) => c.records || {})), ...(answer?.profileRecords?.data?.records || {}) };
    const out = new Map();   // some titles exist several times, one for each season: they are one here
    for (const [hash, title, gilding] of seals) {
        const r = all[hash];
        if (!r || !Number.isInteger(r.state) || r.state & NOT_COMPLETED) continue;
        out.set(title, { title, gilded: (out.get(title)?.gilded || 0) + (Number(all[gilding]?.completedCount) || 0) });
    }
    return [...out.values()].sort((a, b) => b.gilded - a.gilded || a.title.localeCompare(b.title));
}

export function shapeProfile(answer, seals = []) {
    const p = answer?.profile?.data;
    const titles = new Map(seals.map(([hash, title]) => [hash, title]));
    const characters = Object.values(answer?.characters?.data || {}).map((c) => ({
        id: digits(c.characterId), cls: CLASS[c.classType] || 'Guardian', race: RACE[c.raceType] || null,
        power: Number(c.light) || null, minutes: Number(c.minutesPlayedTotal) || 0, played: time(c.dateLastPlayed), title: titles.get(String(c.titleRecordHash)) || null,
    })).sort((a, b) => (b.played ?? 0) - (a.played ?? 0));
    return {
        name: p?.userInfo ? bungieName(p.userInfo) : null,
        platform: p?.userInfo ? platformName(p.userInfo.membershipType) : null,
        played: time(p?.dateLastPlayed) ?? characters[0]?.played ?? null,
        characters,
        charactersPrivate: isPrivate(answer?.characters),
        minutes: characters.reduce((n, c) => n + c.minutes, 0),
        guardianRank: Number(p?.lifetimeHighestGuardianRank) || null,
        triumphs: Number(answer?.profileRecords?.data?.lifetimeScore) || null,
        seals: answer?.profileRecords?.data ? sealsOf(answer, seals) : null,
        sealsPrivate: isPrivate(answer?.profileRecords),
        sealsUnnamed: false,
    };
}

const at = (who) => `/Destiny2/${Number(who.type)}/Profile/${digits(who.id)}/`;
const account = (who) => `/Destiny2/${Number(who.type)}/Account/${digits(who.id)}`;
const key = (what, who) => `${what}:${who.type}:${who.id}`;

/** Characters, power, time played, titles. `titles: false` leaves the triumphs out: they are a megabyte. */
export async function profileOf(who, { titles = true, maxWait } = {}) {
    const known = await names();
    const ask = async () => shapeProfile(await askBungie(`${at(who)}?components=100,200${titles && known.version ? ',900' : ''}`, { maxWait }), known.seals);
    // Without the names of the titles the rest is still worth an answer, but not worth remembering.
    if (!known.version) return { ...await ask(), seals: null, sealsUnnamed: true };
    return remember(key(`profile${titles ? '+' : ''}`, who), 2 * MINUTE, ask);
}

// ── numbers ─────────────────────────────────────────────────────────────────────────────────

/** What can be asked for: the number of the mode for Bungie (none: it is in the totals of the account), and whether it is against people. */
export const MODES = Object.freeze({
    pve: { label: 'PvE, everything', total: 'allPvE' },
    pvp: { label: 'Crucible, everything', total: 'allPvP', versus: true },
    trials: { label: 'Trials of Osiris', mode: 84, versus: true },
    ironbanner: { label: 'Iron Banner', mode: 19, versus: true },
    competitive: { label: 'Crucible, competitive', mode: 69, versus: true },
    gambit: { label: 'Gambit', mode: '63,75', versus: true },   // Gambit, and Gambit Prime of former years
    // Four modes for Bungie. None is part of another (in DestinyActivityModeDefinition all four have the parent "strikes"), and in the game's
    // 4,069 activities (DestinyActivityDefinition.activityModeTypes, December 2026) 338 have 46, 19 have 16, 9 have 47, one has 17 and none
    // has two of them: added up, nothing counts twice. The same holds for 63 (52 activities) and 75 (8).
    nightfall: { label: 'Nightfall', mode: '16,17,46,47' },
});

/** One mode in numbers, or null when Bungie counted nothing there. K/D is worked out here, so that it is always kills divided by deaths. */
export function shapeNumbers(allTime) {
    const played = stat(allTime, 'activitiesEntered');
    if (!played) return null;
    const kills = stat(allTime, 'kills'), deaths = stat(allTime, 'deaths');
    return {
        played, won: stat(allTime, 'activitiesWon'), cleared: stat(allTime, 'activitiesCleared'), kills, deaths, assists: stat(allTime, 'assists'),
        kd: kills === null || deaths === null ? null : kills / Math.max(deaths, 1),
        precision: stat(allTime, 'precisionKills'), seconds: stat(allTime, 'secondsPlayed'), bestGame: stat(allTime, 'bestSingleGameKills'), streak: stat(allTime, 'longestKillSpree'),
    };
}

/** Several modes as one: added up, and the best of the best. */
export function addNumbers(list) {
    const all = list.filter(Boolean);
    if (all.length < 2) return all[0] || null;
    const over = (key, how) => { const v = all.map((n) => n[key]).filter((x) => x !== null); return v.length ? how(v) : null; };
    const sum = (v) => v.reduce((a, b) => a + b, 0), most = (v) => Math.max(...v);
    const out = Object.fromEntries(['played', 'won', 'cleared', 'kills', 'deaths', 'assists', 'precision', 'seconds'].map((k) => [k, over(k, sum)]));
    return { ...out, kd: out.kills === null || out.deaths === null ? null : out.kills / Math.max(out.deaths, 1), bestGame: over('bestGame', most), streak: over('streak', most) };
}

/** The account as a whole: PvE and Crucible over all characters, deleted ones too, and the ids of the characters. */
export const accountOf = (who, { maxWait } = {}) => remember(key('account', who), 10 * MINUTE, async () => {
    const answer = await askBungie(`${account(who)}/Stats/?groups=General`, { maxWait });
    const all = answer?.mergedAllCharacters?.results || {};
    return {
        pve: shapeNumbers(all.allPvE?.allTime), pvp: shapeNumbers(all.allPvP?.allTime),
        characters: (answer?.characters || []).map((c) => ({ id: digits(c.characterId), deleted: c.deleted === true })).filter((c) => c.id),
    };
});

export async function numbersOf(who, mode, options = {}) {
    const m = MODES[mode];
    if (m.total) return (await accountOf(who, options))[mode];
    return remember(key(`mode${m.mode}`, who), 10 * MINUTE, async () => {
        const answer = await askBungie(`${account(who)}/Character/0/Stats/?groups=General&periodType=AllTime&modes=${m.mode}`, options);
        return addNumbers(Object.values(answer || {}).map((m) => shapeNumbers(m?.allTime)));
    });
}

// ── raids and dungeons ──────────────────────────────────────────────────────────────────────

const MAX_CHARACTERS = 8;   // three that are played, and the deleted ones, whose clears count too

/** Clears of each raid and dungeon: { raids: [{ name, clears, fastest }], dungeons }, most first. `answers`: AggregateActivityStats of each character. */
export function countClears(answers, known) {
    const add = (kind) => {
        const byName = new Map();
        for (const a of answers.flatMap((x) => x?.activities || [])) {
            const name = known[kind][a.activityHash];
            const clears = stat(a.values, 'activityCompletions');
            if (!name || !clears) continue;
            const row = byName.get(name) || { name, clears: 0, fastest: null };
            row.clears += clears;
            const fastest = stat(a.values, 'fastestCompletionMsForActivity');
            if (fastest > 0) row.fastest = Math.min(row.fastest ?? Infinity, fastest);
            byName.set(name, row);
        }
        return [...byName.values()].sort((a, b) => b.clears - a.clears || a.name.localeCompare(b.name));
    };
    return { raids: add('raids'), dungeons: add('dungeons') };
}

export const clearsOf = (who, { maxWait } = {}) => remember(key('clears', who), 10 * MINUTE, async () => {
    const known = await neededNames();
    const { characters } = await accountOf(who, { maxWait });
    const answers = [];
    for (const c of [...characters].sort((a, b) => a.deleted - b.deleted).slice(0, MAX_CHARACTERS)) {
        answers.push(await askBungie(`${account(who)}/Character/${c.id}/Stats/AggregateActivityStats/`, { maxWait }).catch((err) => {
            if (err.kind === 'not_found' && c.deleted) return null;   // Bungie forgets some deleted characters
            throw err;
        }));
    }
    return countClears(answers, known);
});

/** The last raids or dungeons somebody was in, newest first. An entry is not a clear: only `completed` says it was finished. */
export function shapeHistory(answers, known) {
    return answers.flatMap((x) => x?.activities || []).map((a) => ({
        name: known.raids[a.activityDetails?.referenceId] || known.dungeons[a.activityDetails?.referenceId] || known.activities[a.activityDetails?.referenceId] || 'An activity without a name',
        at: time(a.period), completed: stat(a.values, 'completed') === 1, seconds: stat(a.values, 'activityDurationSeconds'), kills: stat(a.values, 'kills'),
    })).filter((a) => a.at).sort((a, b) => b.at - a.at);
}

export const historyOf = (who, kind, { maxWait } = {}) => remember(key(`history-${kind}`, who), 5 * MINUTE, async () => {
    const mode = kind === 'raids' ? 4 : 82;
    const { characters } = await accountOf(who, { maxWait });
    const answers = [];
    for (const c of characters.filter((x) => !x.deleted).slice(0, 3)) answers.push(await askBungie(`${account(who)}/Character/${c.id}/Stats/Activities/?mode=${mode}&count=10&page=0`, { maxWait }));
    return shapeHistory(answers, await neededNames()).slice(0, 5);
});

// ── weapons ─────────────────────────────────────────────────────────────────────────────────

/** Weapons by kills. The same weapon exists several times in the game, once for each time it came back: here it is one. */
export function countWeapons(answers, items) {
    const byName = new Map();
    for (const w of answers.flatMap((x) => x?.weapons || [])) {
        const [name, kind] = items[w.referenceId] || [];
        const kills = stat(w.values, 'uniqueWeaponKills');
        if (!name || !kills) continue;
        const row = byName.get(name) || { name, kind, kills: 0, precision: 0 };
        row.kills += kills;
        row.precision += stat(w.values, 'uniqueWeaponPrecisionKills') || 0;
        byName.set(name, row);
    }
    return [...byName.values()].sort((a, b) => b.kills - a.kills || a.name.localeCompare(b.name));
}

export const weaponsOf = (who, { maxWait } = {}) => remember(key('weapons', who), 10 * MINUTE, async () => {
    const { items } = await neededNames();
    const { characters } = await accountOf(who, { maxWait });
    const answers = [];
    for (const c of characters.filter((x) => !x.deleted).slice(0, 3)) answers.push(await askBungie(`${account(who)}/Character/${c.id}/Stats/UniqueWeapons/`, { maxWait }));
    return countWeapons(answers, items);
});

// ── equipment ───────────────────────────────────────────────────────────────────────────────

/** The places of the body in the order they are shown: bucket (DestinyInventoryBucketDefinition) → its name. */
const PLACES = [
    [3284755031, 'Subclass'], [1498876634, 'Kinetic'], [2465295065, 'Energy'], [953998645, 'Power'],
    [3448274439, 'Helmet'], [3551918588, 'Arms'], [14239492, 'Chest'], [20886954, 'Legs'], [1585787867, 'Class item'],
];
const EXOTIC = 6;

/** What each character wears: { [characterId]: [{ place, name, kind, exotic, power }] }. */
export function shapeEquipment(answer, items) {
    const instances = answer?.itemComponents?.instances?.data || {};
    const out = {};
    for (const [id, c] of Object.entries(answer?.characterEquipment?.data || {})) {
        const byBucket = new Map((c.items || []).map((i) => [i.bucketHash, i]));
        out[id] = PLACES.filter(([bucket]) => byBucket.has(bucket)).map(([bucket, place]) => {
            const i = byBucket.get(bucket);
            const [name, kind, tier] = items[i.itemHash] || [];
            return { place, name: name || 'An item without a name', kind: kind || null, exotic: tier === EXOTIC, power: Number(instances[i.itemInstanceId]?.primaryStat?.value) || null };
        });
    }
    return { private: isPrivate(answer?.characterEquipment), characters: out };
}

export const equipmentOf = (who, { maxWait } = {}) => remember(key('equipment', who), 2 * MINUTE, async () => {
    const { items } = await neededNames();
    return shapeEquipment(await askBungie(`${at(who)}?components=205,300`, { maxWait }), items);
});

// ── for the leaderboards ────────────────────────────────────────────────────────────────────

/** The numbers a server compares: read twice a day for people who linked themselves (manager.js). */
export async function boardNumbers(who, { maxWait } = {}) {
    const { raids, dungeons } = await clearsOf(who, { maxWait });
    const { pvp } = await accountOf(who, { maxWait });
    const total = (list) => list.reduce((n, a) => n + a.clears, 0);
    return { raid_clears: total(raids), dungeon_clears: total(dungeons), pvp_matches: pvp?.played ?? 0, pvp_wins: pvp?.won ?? 0, pvp_kd: pvp?.kd ?? null };
}
