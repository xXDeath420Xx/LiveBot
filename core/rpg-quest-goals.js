/*
 * What each RPG quest asks for, and how fights count towards it (29 December 2026).
 *
 * dnd_character_quests.progress goes from 0 to 100. Every enemy a quest is about that the character defeats raises it, wherever that
 * happens: /rpg combat (core/rpg-combat-manager.js), a dungeon room (core/rpg-dungeon-manager.js) or the story master's fights
 * (core/rpg-ai-dm.js). They all call recordKills() with the names of the fallen.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';

// Numbers that divide 100, so the last one makes it exactly 100. In a dungeon enemies are called "Goblin #2" or "Ogre (Boss)".
const GOALS = {
    'goblin cleanup': { count: 5, one: 'goblin', many: 'goblins', match: /\bgoblin/i },
    'rats in the cellar': { count: 4, one: 'giant rat', many: 'giant rats', match: /\bgiant rat/i },
    'bandit bounty': { count: 4, one: 'bandit', many: 'bandits', match: /\bbandit/i },
    'the restless dead': { count: 5, one: 'skeleton', many: 'skeletons', match: /\bskeleton/i },
    "spider's nest": { count: 4, one: 'giant spider', many: 'giant spiders', match: /\bspider/i },
    'ogre hunt': { count: 1, one: 'ogre', many: 'ogres', match: /\bogre/i },
    'tomb of the wight': { count: 1, one: 'wight', many: 'wights', match: /\bwight/i },
    'slay the dragon': { count: 1, one: 'dragon', many: 'dragons', match: /\bdragon\b(?! cultist)/i },
};
// A quest somebody adds to the table later can be finished too: any five enemies.
const ANY = { count: 5, one: 'enemy', many: 'enemies', match: /./ };

const key = (name) => String(name || '').toLowerCase().replace(/[‘’]/g, "'").trim();
export const goalOf = (quest) => GOALS[key(quest?.quest_name)] || ANY;

/** "Defeat 5 goblins" */
export function goalText(quest) {
    const g = goalOf(quest);
    return `Defeat ${g.count} ${g.count === 1 ? g.one : g.many}`;
}

/** "3 of 5 goblins" */
export function progressText(quest, progress) {
    const g = goalOf(quest);
    return `${Math.min(g.count, Math.round((Number(progress) || 0) * g.count / 100))} of ${g.count} ${g.count === 1 ? g.one : g.many}`;
}

/** Where to find them, for the player: "Skeleton (level 2): `/rpg combat fight enemy_id:42`". '' when no enemy of the list fits. */
export async function whereToFind(quest) {
    const goal = goalOf(quest);
    if (goal === ANY) return 'Any enemy from `/rpg combat enemies` counts.';
    // /rpg combat enemies shows the zone the character is in; the enemies of a quest are often in another one
    const [enemies] = await pool.execute('SELECT enemy_id, enemy_name, level FROM dnd_enemies ORDER BY level, enemy_id');
    return enemies.filter((e) => goal.match.test(e.enemy_name)).slice(0, 3)
        .map((e) => `${e.enemy_name} (level ${e.level}): \`/rpg combat fight enemy_id:${e.enemy_id}\``).join('\n');
}

/**
 * Count defeated enemies towards the character's quests.
 * @param {number} characterId
 * @param {string[]} names  the enemies that fell in this fight
 * @returns {Promise<string[]>} one line per quest that moved, for the player. Never throws: a fight must not fail because of a quest.
 */
export async function recordKills(characterId, names) {
    const fallen = (names || []).map(String);
    if (!characterId || !fallen.length) return [];
    try {
        const [quests] = await pool.execute(
            `SELECT cq.id, cq.progress, q.quest_id, q.quest_name
               FROM dnd_character_quests cq JOIN dnd_quests q ON q.quest_id = cq.quest_id
              WHERE cq.character_id = ? AND cq.status = 'active' AND cq.progress < 100`, [characterId]);
        const lines = [];
        for (const q of quests) {
            const goal = goalOf(q);
            const hits = fallen.filter((name) => goal.match.test(name)).length;
            if (!hits) continue;
            const step = hits * 100 / goal.count;
            await pool.execute("UPDATE dnd_character_quests SET progress = LEAST(100, progress + ?) WHERE id = ? AND status = 'active'", [step, q.id]);
            const now = Math.min(100, Number(q.progress) + step);
            lines.push(now >= 100
                ? `**${q.quest_name}** is done. Turn it in with \`/rpg quest complete quest_id:${q.quest_id}\`.`
                : `**${q.quest_name}**: ${progressText(q, now)}`);
        }
        return lines;
    } catch (error) {
        logger.error(`[RPGQuests] Kills were not counted for character ${characterId}: ${error.message}`);
        return [];
    }
}

export default { goalOf, goalText, progressText, whereToFind, recordKills };
