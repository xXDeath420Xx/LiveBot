/**
 * !tokes / !help / !commands
 * Display available commands
 */

import logger from '../../../utils/logger.js';
import { isGameOn } from '../game-switches.js';

// Each command carries its game switch (game-switches.js); a game the channel has not switched on is not listed.
const COMMAND_CATEGORIES = {
    tokes: {
        name: 'Toke Tracking',
        commands: [
            { game: 'tokes', cmd: '!lit', aliases: ['!blaze', '!burn', '!toke'], desc: 'Track a toke' },
            { game: 'spark', cmd: '!spark', aliases: ['!daily', '!ignite'], desc: 'Daily claim with streaks' },
            { game: 'tokes', cmd: '!fireboard', aliases: ['!fb', '!top'], desc: 'Leaderboard (add: global, streaks, level)' },
            { game: 'tokes', cmd: '!embers', aliases: ['!globallit'], desc: 'Global stats' }
        ]
    },
    sessions: {
        name: 'Smoke Sessions',
        commands: [
            { game: 'sessions', cmd: '!sesh', aliases: ['!circle'], desc: 'Start a smoke session (add: joint/blunt/bong/pipe/dab/vape)' },
            { game: 'sessions', cmd: '!hit', aliases: ['!puff'], desc: 'Take a hit / join session' },
            { game: 'sessions', cmd: '!pass', aliases: ['!next'], desc: 'Pass to next person' },
            { game: 'sessions', cmd: '!doused', aliases: ['!endsesh'], desc: 'End the session' }
        ]
    },
    strains: {
        name: 'Strain Info',
        commands: [
            { game: 'strains', cmd: '!strain', aliases: ['!lookup'], desc: 'Look up a strain (or: random)' },
            { game: 'strains', cmd: '!lineage', aliases: ['!genetics'], desc: 'Strain genetics/lineage' }
        ]
    },
    fun: {
        name: 'Fun',
        commands: [
            { game: 'trivia', cmd: '!trivia', aliases: ['!ct'], desc: 'Start trivia' },
            { game: 'trivia', cmd: '!a/!b/!c/!d', aliases: [], desc: 'Answer trivia' },
            { game: 'strains', cmd: '!elevated', aliases: ['!thoughts', '!stoned'], desc: 'Random stoned thought' }
        ]
    }
};

function parseFeats(raw) {
    try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
}

/** The categories (with only their commands that are on) for a channel's switches; empty categories drop out. */
export function visibleCategories(feats) {
    const out = {};
    for (const [key, cat] of Object.entries(COMMAND_CATEGORIES)) {
        const commands = cat.commands.filter((c) => isGameOn(feats, c.game));
        if (commands.length) out[key] = { ...cat, commands };
    }
    return out;
}

export async function tokesHelpCommand(ctx) {
    const { username, reply, args } = ctx;

    try {
        const categories = visibleCategories(ctx.channel?.features_enabled ? parseFeats(ctx.channel.features_enabled) : null);

        // Check if asking for specific category
        const category = args[0]?.toLowerCase();

        if (category && Object.hasOwn(categories, category)) {
            const cat = categories[category];
            const cmds = cat.commands.map(c => {
                const aliases = c.aliases.length > 0 ? ` (${c.aliases.join(', ')})` : '';
                return `${c.cmd}${aliases}: ${c.desc}`;
            }).join(' | ');

            reply(`${cat.name}: ${cmds}`);
            return;
        }

        // Show overview
        const overview = Object.entries(categories).map(([key, cat]) => {
            const mainCmds = cat.commands.slice(0, 2).map(c => c.cmd).join(', ');
            return `${cat.name}: ${mainCmds}...`;
        }).join(' | ');

        reply(`CertiFriedUtility Commands: ${overview} | More: !tokes <category> (${Object.keys(categories).join(', ')})`);

    } catch (error) {
        logger.error('[TokesHelpCommand] Error', { error: error.message });
        reply(`${username}, couldn't load commands. Try again!`);
    }
}
