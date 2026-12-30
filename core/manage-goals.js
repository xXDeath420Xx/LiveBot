/**
 * "What do you want to do?" on the server overview: the common jobs people bring to the bot, in their words,
 * each with the pages that do it in the order to set them up. For admins who know what they want but not what
 * the feature is called (the dashboard has 160+ pages, filed by feature).
 *
 * steps are page keys (core/manage-nav.js). resolveGoals(nav) drops a step whose page is not in this
 * server's menu and a goal left with none, and takes each step's label from the menu, so a renamed page
 * never shows a stale name. tests/manage-goals.test.js checks every step is a real page.
 */

export const GOALS = Object.freeze([
    { id: 'welcome', title: 'Welcome new members', desc: 'Greet people, check they are real, and give them their first roles.',
        steps: ['welcome', 'verification', 'role-manager', 'reaction-roles'] },
    { id: 'protect', title: 'Stop spam, raids and scams', desc: 'Block raids and nukes, filter scam links, and catch spam before anyone sees it.',
        steps: ['security', 'advanced-protection', 'automod', 'phishing'] },
    { id: 'moderate', title: 'Moderate members', desc: 'Warnings, timeouts and bans with a record of every action.',
        steps: ['moderation', 'ai-moderation', 'quarantine'] },
    { id: 'logs', title: 'Keep a record of what happens', desc: 'Log edits, deletes, joins, leaves and changes to a channel.',
        steps: ['logging', 'action-log', 'message-lookup', 'weekly-recap'] },
    { id: 'live', title: 'Announce when someone goes live', desc: 'Twitch, Kick and YouTube go-live posts, a live role, and what happens when the stream ends.',
        steps: ['streamers', 'announcements', 'stream-ended', 'role-sync'] },
    { id: 'voice', title: 'Have the bot in voice', desc: 'Read chat aloud, live captions and translated captions, with or without music.',
        steps: ['voice-stay', 'voice-reader', 'voice-transcription', 'translation'] },
    { id: 'music', title: 'Play music', desc: 'A music player with a DJ role, plus a soundboard.',
        steps: ['music', 'soundboard'] },
    { id: 'active', title: 'Reward active members', desc: 'Levels for chatting, achievements, and a starboard for the best posts.',
        steps: ['leveling', 'achievements', 'starboard'] },
    { id: 'community', title: 'Run giveaways, polls and events', desc: 'Giveaways, polls, suggestions and events people sign up for.',
        steps: ['giveaways', 'polls', 'suggestions', 'event-reminders'] },
    { id: 'support', title: 'Help members who need staff', desc: 'Support tickets, application forms and a private line to staff.',
        steps: ['tickets', 'forms', 'modmail'] },
    { id: 'schedule', title: 'Post things on a schedule', desc: 'Scheduled messages, reminders, sticky messages and a question of the day.',
        steps: ['scheduled-messages', 'reminders', 'sticky', 'qotd'] },
    { id: 'feeds', title: 'Share posts from other sites', desc: 'Social feeds, TikTok, free games and game news.',
        steps: ['feeds', 'tiktok', 'free-games', 'game-news'] },
    { id: 'fun', title: 'Add games and an economy', desc: 'Chat games, minigames, a server currency and collecting games.',
        steps: ['games', 'minigames', 'economy', 'owo'] },
    { id: 'move', title: 'Move over from another bot', desc: 'Find which of your other bots this one can replace, and bring their settings over.',
        steps: ['takeover', 'csv', 'commands'] },
]);

/**
 * The goals for this server's menu.
 * @param {{ items?: { page: string, title: string }[] }[]} nav  buildManageNav() sections
 * @returns {{ id: string, title: string, desc: string, steps: { page: string, title: string }[] }[]}
 */
export function resolveGoals(nav) {
    const titles = new Map();
    for (const sec of nav || []) for (const it of sec.items || []) if (it?.page) titles.set(it.page, it.title || it.page);
    const out = [];
    for (const g of GOALS) {
        const steps = g.steps.filter(p => titles.has(p)).map(p => ({ page: p, title: titles.get(p) }));
        if (steps.length) out.push({ id: g.id, title: g.title, desc: g.desc, steps });
    }
    return out;
}

export default { GOALS, resolveGoals };
