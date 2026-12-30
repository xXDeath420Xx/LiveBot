/**
 * XP curves: how much XP each level costs. One place for the formula that leveling-manager, the
 * rank card, the public leaderboard, /level and the dashboard's member XP panel all use.
 *
 * user_levels keeps `level` plus `xp`, the XP earned inside the current level. xpForLevel(n) is the
 * cost of reaching level n from level n-1, so a member's total XP is the costs of levels 1..level
 * plus `xp`.
 *
 * level_config.xp_curve (migration 560) picks the curve per server:
 *   default        5n^2 + 50n + 100      CertiFried's own curve
 *   arcane_linear  100(n-1) + 75         Arcane's "Linear" curve at multiplier 1: level 0 -> 1 costs
 *                                        75, then each level costs 100 more. Servers that move from
 *                                        Arcane keep the same level for the same XP.
 *   mee6           5(n-1)^2 + 50(n-1) + 100   MEE6's curve (its public documentation, levels_xp.md), which is ours one
 *                                        level earlier. Servers that move from MEE6 keep the same level for the same XP.
 */
export const XP_CURVES = ['default', 'arcane_linear', 'mee6'];

export const XP_CURVE_LABELS = {
    default: 'CertiFried (gets steeper each level)',
    arcane_linear: 'Linear (100 more XP each level, like Arcane)',
    mee6: 'MEE6 (the same XP gives the same level as there)',
};

export function normalizeCurve(curve) {
    return XP_CURVES.includes(curve) ? curve : 'default';
}

/** XP needed to go from level n-1 to level n. */
export function xpForLevel(level, curve = 'default') {
    const n = Math.max(0, Math.floor(Number(level) || 0));
    if (normalizeCurve(curve) === 'arcane_linear') return Math.max(1, 100 * (n - 1) + 75);
    if (curve === 'mee6') return xpForLevel(Math.max(0, n - 1));
    return 5 * n * n + 50 * n + 100;
}

/** Total XP of a member at `level` with `xp` earned inside it. */
export function totalXp(level, xp = 0, curve = 'default') {
    let total = Math.max(0, Number(xp) || 0);
    const top = Math.max(0, Math.floor(Number(level) || 0));
    for (let i = 1; i <= top; i++) total += xpForLevel(i, curve);
    return total;
}

/** { level, xp } for a total XP amount: the level reached and the XP left over inside it. */
export function levelFromTotal(total, curve = 'default') {
    let rest = Math.max(0, Math.floor(Number(total) || 0));
    let level = 0;
    while (rest >= xpForLevel(level + 1, curve)) {
        rest -= xpForLevel(level + 1, curve);
        level++;
    }
    return { level, xp: rest };
}
