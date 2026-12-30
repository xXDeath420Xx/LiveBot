/*
 * A greenhouse in the middle of the game for scripts/twitch-host/check.mjs: the answers of the game's API (services/cfx) built from the
 * game's own catalogue and rules, without a database. Only what the panel asks for on its first two tabs. Nothing is changed by playing.
 */
import { catalogView } from '../../services/cfx/store/game.js';
import { UPGRADE_NODES } from '../../services/cfx/config/catalog.js';
import { REVIEW_SAVE } from '../../services/cfx/store/review.js';
import { xpForLevel } from '../../services/cfx/domain/economy.js';
import { demandPct, demandChangePct, dayIndex, dayString } from '../../services/cfx/domain/market.js';
import * as R from '../../services/cfx/domain/rules.js';

const MIN = 60_000;

export function gameState(now = Date.now()) {
    const catalog = catalogView();
    const S = REVIEW_SAVE;
    const today = dayIndex(now);
    const levels = { ...S.upgrades };
    const effects = R.effectsFor(levels);
    const open = catalog.varieties.filter((v) => v.unlockLevel <= S.level);
    const growing = (slot, varietyId, doneMin, leftMin) => ({ slot, plantSeq: 1, status: leftMin > 0 ? 'growing' : 'ready', varietyId, plantedAtMs: now - doneMin * MIN, readyAtMs: now + leftMin * MIN,
        watered: slot % 2 === 0, waterableAtMs: null, boostsUsed: [] });
    const xp = xpForLevel(S.level) + Math.floor((xpForLevel(S.level + 1) - xpForLevel(S.level)) * 0.4);
    return {
        version: 1, etag: `1.${today}.0`, serverTimeMs: now, day: dayString(today),
        account: { id: 1, displayName: 'Juniper', status: 'active', cash: 25_400, xp, level: S.level, levelStartXp: xpForLevel(S.level), nextLevelXp: xpForLevel(S.level + 1), prestige: 0, tutorialStep: 0, review: false, renameAvailableAtMs: null },
        effects,
        plots: [growing(1, 1, 20, 0), growing(2, 2, 12, 9), growing(3, 4, 30, 48), growing(4, 5, 5, 95), { slot: 5, plantSeq: 1, status: 'empty' }, { slot: 6, plantSeq: 1, status: 'empty' }],
        plotsOwned: 6,
        inventory: { seeds: S.seeds.map(([varietyId, quantity]) => ({ varietyId, quantity })), produce: S.produce.map(([varietyId, quality, quantity]) => ({ varietyId, quality, quantity })), boosts: S.boosts.map(([boostId, quantity]) => ({ boostId, quantity })) },
        discovered: open.map((v) => ({ varietyId: v.id, harvested: 12 })), hybrids: [],
        upgrades: UPGRADE_NODES.map((n) => ({ code: n.code, level: levels[n.code] || 0, maxLevel: n.maxLevel, next: R.nextUpgrade(n, levels[n.code] || 0), requirementsMet: R.requirementsMet(n, levels) })),
        staff: [], offlineCapMs: 12 * 60 * MIN, breeding: [],
        orders: [{ id: 1, buyer: 'Rowan', varietyId: 1, minQuality: 0, quantity: 12, rewardCash: 640, rewardXp: 40, expiresAtMs: now + 300 * MIN }],
        daily: { claimedToday: true, streak: 4, nextReward: null, nextDayAtMs: (today + 1) * 1440 * MIN },
        market: open.map((v) => ({ varietyId: v.id, demandPct: demandPct(v.id, today), changePct: demandChangePct(v.id, today) })),
        quests: { daily: [], weekly: [], dailyKey: 'd', weeklyKey: 'w', dailyResetsAtMs: (today + 1) * 1440 * MIN, weeklyResetsAtMs: (today + 3) * 1440 * MIN, claimable: 0 },
        season: null, achievements: { unlocked: 6, total: 40, claimable: 0 }, notifications: { unread: 0, more: false },
        replant: { count: 0, minLevel: 25, available: false, bonus: null, next: null }, cosmetics: { decorations: [], badges: [], maxPlaced: 6 }, review: null,
    };
}

/** (method, path) → { status, body }: the game's answers for the panel. */
export function gameAnswer(method, path) {
    const p = path.replace(/^\/gh-api\/api\/v2/, '').replace(/\?.*$/, '');
    if (p === '/catalog') return { status: 200, body: { catalog: catalogView() } };
    if (p === '/auth/twitch-ext') return { status: 200, body: { token: 'stand-in', expiresAt: Date.now() + 3_600_000, refreshToken: null, accountId: 1, identityId: 1, platform: 'twitch', notice: null } };
    if (p === '/state') return { status: 200, body: { state: gameState() } };
    if (p === '/review') return { status: 200, body: { review: { enabled: false } } };
    return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Not in this stand-in.' } } };
}
