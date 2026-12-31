/*
 * Answers of Bungie's API as scripts/bungie-check.mjs saw their shape on 30 December 2026. Everybody and every number in them is made up.
 */
export const ME = '4611686010000000001';
export const TITAN = '2305843000000000001', WARLOCK = '2305843000000000002', GONE = '2305843000000000003';

export const RAID = 101, RAID_MASTER = 102, DUNGEON = 201, STRIKE = 301, RIFLE = 401, RIFLE_AGAIN = 402, HELMET = 403, SUBCLASS = 404;
export const SEAL = 501, SEAL_GILDING = 502, SEAL_OPEN = 503, M_RAID = 601, M_WEEK = 602, M_NAMELESS = 603;
export const NAMES = {
    version: '1:test',
    activities: { [RAID]: 'Glass Vault: Standard', [RAID_MASTER]: 'Glass Vault: Master', [DUNGEON]: 'Deep Pit', [STRIKE]: 'A Strike' },
    raids: { [RAID]: 'Glass Vault', [RAID_MASTER]: 'Glass Vault' }, dungeons: { [DUNGEON]: 'Deep Pit' },
    items: { [RIFLE]: ['Good Rifle', 'Hand Cannon', 5], [RIFLE_AGAIN]: ['Good Rifle', 'Hand Cannon', 5], [HELMET]: ['Odd Hat', 'Helmet', 6], [SUBCLASS]: ['Sunbreaker', 'Titan Subclass', 5] },
    seals: [[String(SEAL), 'Rivensbane', String(SEAL_GILDING)], [String(SEAL_OPEN), 'Conqueror', null]],
    wares: { 700: 'Strange Coin', 701: 'Exotic Cipher' },
    milestones: { [M_RAID]: ['Glass Vault', 'Evil stirs.'], [M_WEEK]: ['Weekly Mission', 'One mission.'] },
};

const s = (value) => ({ basic: { value, displayValue: String(value) } });
export const allTime = (o) => ({ allTime: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, s(v)])) });
export const card = (type, id, override = 0) => ({
    membershipType: type, membershipId: id, crossSaveOverride: override, applicableMembershipTypes: [], isPublic: true,
    displayName: 'on a console', bungieGlobalDisplayName: 'Sample Guardian', bungieGlobalDisplayNameCode: 42,
});

/** One person with cross save: three rows, and only the one named by crossSaveOverride can be asked for. */
export const SEARCH = [card(3, '4611686010000000002', 2), card(2, ME, 2), card(1, '4611686010000000003', 2)];

export const PROFILE = {
    profile: { data: { userInfo: card(2, ME, 2), dateLastPlayed: '2023-01-15T10:00:00Z', lifetimeHighestGuardianRank: 7 }, privacy: 1 },
    characters: { privacy: 1, data: {
        [TITAN]: { characterId: TITAN, light: 10, minutesPlayedTotal: '6000', dateLastPlayed: '2022-01-01T10:00:00Z', classType: 0, raceType: 0 },
        [WARLOCK]: { characterId: WARLOCK, light: 1810, minutesPlayedTotal: '30', dateLastPlayed: '2023-01-15T10:00:00Z', classType: 2, raceType: 1, titleRecordHash: SEAL },
    } },
    profileRecords: { privacy: 1, data: { lifetimeScore: 12345, records: { [SEAL]: { state: 67 }, [SEAL_GILDING]: { state: 1, completedCount: 2 }, [SEAL_OPEN]: { state: 4 } } } },
};
export const ACCOUNT = {
    mergedAllCharacters: { results: {
        allPvE: allTime({ activitiesEntered: 100, activitiesCleared: 80, kills: 5000, deaths: 250, assists: 900, secondsPlayed: 360000, precisionKills: 1000, bestSingleGameKills: 120, longestKillSpree: 60 }),
        allPvP: allTime({ activitiesEntered: 60, activitiesWon: 33, kills: 600, deaths: 500, assists: 100, killsDeathsRatio: 18, secondsPlayed: 7200 }),
    } },
    characters: [{ characterId: GONE, deleted: true }, { characterId: TITAN, deleted: false }, { characterId: WARLOCK, deleted: false }],
};
const act = (hash, clears, fastest) => ({ activityHash: hash, values: { activityCompletions: s(clears), fastestCompletionMsForActivity: s(fastest) } });
export const ACTIVITIES = {
    [TITAN]: { activities: [act(RAID, 3, 3_000_000), act(DUNGEON, 1, 0), act(STRIKE, 50, 500_000)] },
    [WARLOCK]: { activities: [act(RAID_MASTER, 2, 2_500_000), act(RAID, 0, 0), act(999, 9, 9)] },
    [GONE]: { activities: [act(RAID, 1, 4_000_000)] },
};
const run = (hash, at, completed) => ({
    period: at, activityDetails: { referenceId: hash, instanceId: '1', mode: 4 }, values: { completed: s(completed), activityDurationSeconds: s(3661), kills: s(10) },
});
export const HISTORY = { [TITAN]: { activities: [run(RAID, '2022-01-01T08:00:00Z', 0)] }, [WARLOCK]: { activities: [run(RAID_MASTER, '2023-01-15T08:00:00Z', 1)] } };
const gun = (hash, kills, precision) => ({ referenceId: hash, values: { uniqueWeaponKills: s(kills), uniqueWeaponPrecisionKills: s(precision) } });
export const WEAPONS = { [TITAN]: { weapons: [gun(RIFLE, 100, 50), gun(999, 5000, 0)] }, [WARLOCK]: { weapons: [gun(RIFLE_AGAIN, 20, 10), gun(HELMET, 0, 0)] } };
export const EQUIPMENT = {
    characterEquipment: { privacy: 1, data: { [WARLOCK]: { items: [
        { itemHash: HELMET, itemInstanceId: '9', bucketHash: 3448274439 }, { itemHash: RIFLE, itemInstanceId: '8', bucketHash: 1498876634 },
        { itemHash: SUBCLASS, bucketHash: 3284755031 }, { itemHash: 5, bucketHash: 4274335291 },
    ] } } },
    itemComponents: { instances: { data: { 8: { primaryStat: { value: 1800 } } } } },
};

export const CLAN_ID = '7000001';
export const CLAN = { detail: { groupId: CLAN_ID, name: 'Sample Clan', groupType: 1, memberCount: 3, motto: 'We *try*', clanInfo: { clanCallsign: 'SMPL' } } };
export const memberId = (n) => `46116860100000001${String(n).padStart(2, '0')}`;
export const member = (n, extra = {}) => ({
    memberType: 2, isOnline: false, lastOnlineStatusChange: '1700000000', groupId: CLAN_ID, joinDate: '2020-01-01T00:00:00Z',
    destinyUserInfo: { ...card(3, memberId(n)), bungieGlobalDisplayName: `Guardian ${n}`, bungieGlobalDisplayNameCode: n }, ...extra,
});
export const page = (members) => ({ results: members, totalResults: members.length, hasMore: false, useTotalResults: true });

/** The last Tuesday 17:00 UTC. */
export function lastReset(now = Date.now()) {
    const d = new Date(now);
    d.setUTCHours(17, 0, 0, 0);
    while (d.getUTCDay() !== 2 || d.getTime() > now) d.setUTCDate(d.getUTCDate() - 1);
    return d.getTime();
}

/** Milestones of a week that began at `from` (ms). */
export function milestones(from, days = 7) {
    const dates = { startDate: new Date(from).toISOString(), endDate: new Date(from + days * 86_400_000).toISOString() };
    return {
        [M_WEEK]: { milestoneHash: M_WEEK, order: 20, activities: [{ activityHash: STRIKE }], ...dates },
        [M_RAID]: { milestoneHash: M_RAID, order: 10, activities: [{ activityHash: RAID }, { activityHash: RAID_MASTER }, { activityHash: DUNGEON }], ...dates },
        [M_NAMELESS]: { milestoneHash: M_NAMELESS, order: 1 },
    };
}

/** Xûr with a helmet, a rifle for nothing, a cipher, and an entry of his menu; `here: false`: an answer without him. */
export const vendors = (here = true) => ({
    vendorGroups: { data: { groups: [] } },
    vendors: { data: here ? { 2190858386: { vendorHash: 2190858386, nextRefreshDate: '2026-01-06T17:00:00Z', enabled: true }, 5: { vendorHash: 5, enabled: true } } : { 5: { vendorHash: 5, enabled: true } } },
    sales: { data: here ? { 2190858386: { saleItems: {
        3: { vendorItemIndex: 3, itemHash: 701, quantity: 1, costs: [{ itemHash: 700, quantity: 23 }] }, 1: { vendorItemIndex: 1, itemHash: RIFLE, quantity: 1, costs: [] },
        2: { vendorItemIndex: 2, itemHash: HELMET, quantity: 1, costs: [{ itemHash: 700, quantity: 41 }] }, 4: { vendorItemIndex: 4, itemHash: 999, quantity: 1, costs: [] },
    } } } : {} },
});
/** Who signed in, as GetMembershipsForCurrentUser says it. */
export const SIGNED_IN = { destinyMemberships: SEARCH, primaryMembershipId: ME, bungieNetUser: { membershipId: '77' } };

/** A stand-in for Bungie: { fetch, calls }. `over(path)` may return { status, body } or { response } for an address. */
export function bungie(over = () => null) {
    const calls = [];
    const answer = (p, search, body) => {
        if (p.includes('SearchDestinyPlayer')) return body.displayName === 'Nobody' ? [] : SEARCH;
        if (p.endsWith('/Members/')) return page([member(1, { isOnline: true, memberType: 5 }), member(2), member(3)]);
        if (p.includes('/GroupV2/User/')) return { results: [{ member: { memberType: 2 }, group: CLAN.detail }], hasMore: false };
        if (p.includes('/Vendors/')) return vendors();
        if (p.endsWith('GetMembershipsForCurrentUser/')) return SIGNED_IN;
        if (p.startsWith('/GroupV2/')) return CLAN;
        if (p.includes('/Milestones/')) return milestones(lastReset());
        const character = /Character\/(\d+)\//.exec(p)?.[1];
        if (p.endsWith('AggregateActivityStats/')) return ACTIVITIES[character];
        if (p.endsWith('UniqueWeapons/')) return WEAPONS[character];
        if (p.endsWith('Stats/Activities/')) return HISTORY[character];
        if (character === '0') return { trials_of_osiris: {} };
        if (p.includes('/Account/')) return ACCOUNT;
        return search.includes('205') ? EQUIPMENT : PROFILE;
    };
    return {
        calls,
        async fetch(url, options) {
            const u = new URL(url), p = u.pathname.replace('/Platform', '');
            calls.push({ path: p + u.search, options });
            if (p === '/App/OAuth/token/') { const t = over(p) || {}; return { status: t.status || 200, headers: new Headers(), json: async () => t.token ?? { access_token: 'token-of-a-test', token_type: 'Bearer', expires_in: 3600, membership_id: '77' } }; }
            const o = over(p + u.search) || {};
            if (o.throws) throw o.throws;
            const response = 'response' in o ? o.response : 'body' in o ? null : answer(p, u.search, JSON.parse(options.body || 'null'));
            const body = 'body' in o ? o.body : { Response: response, ErrorCode: 1, ErrorStatus: 'Success', ThrottleSeconds: 0, Message: 'Ok' };
            return { status: o.status || 200, headers: new Headers(o.headers), json: async () => { if (typeof body === 'string') throw new SyntaxError('not JSON'); return body; } };
        },
    };
}
export const refusal = (status, code, throttle = 0) => ({ status, body: { ErrorCode: code, ErrorStatus: 'X', ThrottleSeconds: throttle, Message: 'text of the error' } });
