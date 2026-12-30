/*
 * The public changelog (/changelog), built from migrations/*.js.
 *
 * Each migration's header comment is written for developers. Visitors see the ones that have a note in USER_NOTES: a title and
 * a line written for the people who use the bot (`written: true`). The others, with the file name as the title and the first
 * paragraph of the header (references only the team can follow taken out: "(register H-660)", "(owner decision 2026-11-18)",
 * "(core/foo.js)", "(docs/bar.md ...)"), are the technical list, which only the bot owner can open (?technical=1).
 * So: a change that people notice gets a note here, under its number, or under its file name when the number is used twice.
 * A migration from 417 on that is not recorded in the migrations table has not been run yet
 * (migrations/run.js records each one it runs; 417-436 were recorded by hand, register H-637), so the
 * page leaves it off rather than announce it early. Before 417 nothing was recorded, so all are shown.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export const FIRST_RECORDED = 417;

/** Not listed: what they made is gone (the sprite tracker, closed on 30 December 2026). */
const GONE = /^\d+_(?:epic_sprite|sprite_|ch7s4_|infinite_recutover)/;

export const USER_NOTES = Object.freeze({
    437: {
        title: 'Greenhouse Tycoon',
        desc: 'Greenhouse Tycoon, a plant-growing game, replaces CertiFried Tycoon. You play it on the website, in a Twitch panel or from Discord, with one save across your sign-ins. Nothing carries over from the old game.',
    },
    438: {
        title: "The old CertiFried Tycoon game's data is deleted",
        desc: "The closed game's tables were removed from the database. Greenhouse Tycoon saves are not affected.",
    },
    439: {
        title: 'How long custom-command storage is kept',
        desc: 'Values that custom commands save with {db:…} (per member) and {sdb:…} (per server) are deleted after 400 days without being read or written.',
    },
    440: {
        title: 'Voice XP survives a restart',
        desc: 'Time spent in a voice channel still earns XP when the bot restarts while you are in it.',
    },
    441: {
        title: 'The birthday role lasts 24 hours',
        desc: 'The birthday role is taken back 24 hours after it is given, instead of when the date changed in UTC.',
    },
    442: {
        title: 'One AI DJ switch',
        desc: 'The Music page and the AI DJ page now share one AI DJ switch. Randomness defaults to 5 out of 10 and the default voice is Amy.',
    },
    443: {
        title: 'AutoMod message spam does what its action says',
        desc: 'A Message spam rule now deletes, warns, mutes, kicks or bans as chosen. Existing rules moved to the new "Delete and time out, longer each time" action, which is how they already behaved.',
    },
    444: {
        title: 'Ticket numbers per server',
        desc: "Each server's tickets are numbered on their own, starting at 1, and a number is never reused. Existing tickets were numbered in the order they were opened.",
    },
    445: {
        title: 'Economy defaults match',
        desc: '/economy, the Economy page and the settings now share one set of defaults, and the economy is on until a server turns it off. The default currency icon is a money bag again.',
    },
    446: {
        title: 'Event schedule links are unique',
        desc: "No two servers can use the same event schedule link, so a public schedule page always shows the right event.",
    },
    447: {
        title: 'One way to pause DMs and invites during a raid',
        desc: '/lockdown dms and /lockdown invites now control the pause; /lockdown dm-pause and /lockdown discord are retired. The raid action that only timed raiders out is now called "Time out raiders".',
    },
    448: {
        title: 'Suggestions can wait for staff approval',
        desc: 'When a server requires approval, a new suggestion goes to staff with Approve and Reject buttons and is posted for voting only once approved.',
    },
    449: {
        title: 'Moderation records, tickets and raid lockdowns are no longer kept forever',
        desc: 'Moderation records are deleted after two years (warnings after one), closed tickets and their transcripts a year after closing, and ended raid lockdowns after 180 days.',
    },
    454: {
        title: 'A bot for your stream chat',
        desc: 'The stream bot works in your Twitch, Kick and YouTube chat: commands, timers, points, song requests, alerts and overlays. You set it up on the website under Stream bot.',
    },
    467: {
        title: 'Watch films together in a voice channel',
        desc: 'Watch Together plays a film or a show in step for everybody in a voice channel, inside Discord. A server chooses its library on the Cinema page.',
    },
    '478_ai_moderation': {
        title: 'AI moderation',
        desc: 'A second look at messages the other filters let through. A catch goes to your moderators as a card; the server decides for each kind of problem whether the bot may do more.',
    },
    485: {
        title: 'Notifications on your phone, and stream highlights',
        desc: 'The website can be installed as an app and send mod alerts and go-live posts to your phone or computer. For streamers, the best moments of a stream are found and can be made into clips.',
    },
    518: {
        title: 'Case numbers in the moderation log',
        desc: 'Every warning, timeout, kick and ban has a number of its own in your server. The bot can also say in the channel what was done, if the server wants that.',
    },
    522: {
        title: 'New accounts that look like a banned one',
        desc: 'Alt detection compares people who join with the accounts your server banned. Off until a server switches it on.',
    },
    523: {
        title: "The bot's own look in your server",
        desc: 'On the Bot appearance page you can give the bot an avatar, a banner and a bio that only your server sees.',
    },
    525: {
        title: 'Translation',
        desc: 'The bot translates a message when you react with a flag, from the right-click menu, or for a whole channel, and it can show captions of a voice channel in other languages.',
    },
    533: {
        title: 'Applications on a web page',
        desc: 'A ticket panel can have a page of its own where people apply without opening Discord.',
    },
    537: {
        title: 'Counting with sums',
        desc: 'A counting channel can take sums such as 2*3 instead of plain numbers. Off until a server switches it on.',
    },
    542: {
        title: 'Polls in scheduled messages',
        desc: 'A scheduled message can post a Discord poll, the same one each time.',
    },
    546: {
        title: 'A role for everybody who is streaming',
        desc: 'The Streaming role goes to members while Discord shows them as streaming, whether the server follows them or not.',
    },
    547: {
        title: 'Knock to join',
        desc: 'Type "Knock knock" in the chat of a voice channel, and the bot asks the people in the call whether you may come in. Off until a server switches it on.',
    },
    549: {
        title: 'The welcome DM can wait for the rules',
        desc: 'A server can send it once a new member has accepted the rules, instead of when they join.',
    },
    551: {
        title: 'A reminder to pick roles',
        desc: 'New members who have not picked any roles can get one reminder some days after they joined. Off until a server switches it on.',
    },
    552: {
        title: 'Role panels in Discord Onboarding',
        desc: 'A role panel can also be a question that new members answer while they join.',
    },
    555: {
        title: 'Anti-nuke notices messages deleted in bulk',
        desc: "When one person or bot deletes a lot of other people's messages in a short time, anti-nuke acts as it does for deleted channels.",
    },
    560: {
        title: 'More ways to earn XP',
        desc: 'A server chooses how steep the levels are, a range of XP for each message, and whether reactions earn XP.',
    },
    561: {
        title: 'Stream XP',
        desc: "Members can earn XP for watching, chatting in and raiding each other's Twitch streams. They link their Twitch account once. Off until a server switches it on.",
    },
    563: {
        title: 'Board games',
        desc: 'Four in a Row, Tic-tac-toe and Memory, against another member or against the bot.',
    },
    564: {
        title: 'Proxy members',
        desc: 'People who share one account can post under the name and picture of each of them. Moderators can always see which account wrote it. Off until a server switches it on.',
    },
    565: {
        title: 'Server tune-up',
        desc: 'The dashboard looks at your channels, roles and safety settings and suggests what is worth changing. You choose, a backup is made first, and every run can be undone.',
    },
    566: {
        title: 'Who changed what on the dashboard',
        desc: 'The pages show the latest saves and who made them, and settings can be put back as they were.',
    },
    567: {
        title: 'A message when somebody signs in as you',
        desc: 'The bot tells you when a browser you have not used before signs in to the dashboard. Your settings list all your sign-ins.',
    },
    616: {
        title: 'Away in more than one server',
        desc: 'An away message (AFK) belongs to one server now, so you can be away in several at the same time.',
    },
    617: {
        title: 'Quiet tickets',
        desc: 'A ticket panel can remind staff when a member waits too long for an answer, and close tickets nobody writes in any more. Both are off until a server sets them.',
    },
    740: {
        title: 'Suggestion numbers per server',
        desc: "Each server's suggestions are numbered on their own, starting at 1, and a number is never used twice. Suggestions from before got a new number too, and the commands still find them by the old one.",
    },
    481: {
        title: 'YouTube: no points for YouTube viewers, and YouTube data kept 30 days',
        desc: 'YouTube viewers no longer earn or spend points: points, the loyalty store, raffles, points games and media share are for Twitch and Kick, because YouTube\'s API rules do not allow rewards for subscribing, joining or chatting. Data that came from YouTube is deleted after 30 days. Linking a YouTube channel is paused for most accounts while Google reviews CertiFried.',
    },
    626: {
        title: 'Cards Against Humanity: adult packs are marked as such',
        desc: 'Packs that came from other sites were nearly all listed as clean, although most hold adult cards. They are checked now: a pack with adult cards, in another language or too small to tell is marked NSFW, and only a game with "Allow NSFW packs" on can use it.',
    },
    450: {
        title: 'Sound drop volume is a percentage everywhere',
        desc: 'The VC sound drops page and /admin vcsounds volume both set the volume from 1 to 100%. Volumes saved the old way were converted, and the default is 50%.',
    },
});

/** Take out references only the team can follow. */
export function plainText(text) {
    return String(text ?? '')
        .replace(/\s*\((?=[^()]*(?:\bregister\b|\bH-\d+|\bowner (?:decision|request)\b|\bgap analysis\b|\baccuracy audit\b|[\w./-]+\.(?:js|mjs|cjs|md|sql)\b|\bdocs\/))[^()]*\)/gi, '')
        .replace(/\s+([.,;:])/g, '$1')
        .replace(/\s{2,}/g, ' ')
        .trim();
}

/** The first paragraph of a migration's leading comment, without its "Migration N —" / "Wave N —" prefix. */
export function headerParagraph(src) {
    const head = String(src).trimStart();
    const block = head.match(/^\/\*\*?([\s\S]*?)\*\//);
    let lines = null;
    if (block) lines = block[1].split('\n').map(l => l.replace(/^\s*\*\s?/, '').trim());
    else if (head.startsWith('//')) {
        lines = [];
        for (const l of head.split('\n')) { if (!/^\s*\/\//.test(l)) break; lines.push(l.replace(/^\s*\/\/\s?/, '').trim()); }
    }
    if (!lines) return '';
    const para = [];
    for (const l of lines) { if (!l) { if (para.length) break; continue; } para.push(l); }
    let text = para.join(' ').replace(/\s+/g, ' ').trim();
    const pre = text.match(/^(?:Migration|Wave)\s*#?\d+\s*(?:[—–:-])\s*/i);
    if (pre) text = text.slice(pre[0].length);
    return text;
}

function clip(text, max = 260) {
    return text.length > max ? text.slice(0, max).replace(/\s+\S*$/, '') + '…' : text;
}

/**
 * Entries for /changelog, newest first: { id, anchor, title, desc, date, written }. `anchor` is the number, with a letter where
 * two files share one.
 * @param {string} dir the migrations folder
 * @param {{recorded?: Map<string, Date>|Set<string>|null}} [opts] names in the migrations table, with the day each ran; null shows every file
 */
export async function buildChangelog(dir, { recorded = null } = {}) {
    const files = (await fs.readdir(dir))
        .filter(f => /^\d+_.*\.js$/.test(f))
        .sort((a, b) => Number(b.split('_')[0]) - Number(a.split('_')[0]));
    const entries = [], used = new Map();
    for (const name of files) {
        const match = name.match(/^(\d+)_(.+)\.js$/);
        if (!match || GONE.test(name)) continue;
        const id = Number(match[1]);
        if (recorded && id >= FIRST_RECORDED && !recorded.has(name)) continue;
        const note = USER_NOTES[name.slice(0, -3)] || USER_NOTES[id];
        let desc = '';
        let date = null;
        try {
            if (!note) desc = clip(plainText(headerParagraph(await fs.readFile(path.join(dir, name), 'utf8'))));
            const ran = recorded instanceof Map ? recorded.get(name) : null;
            date = (ran ? new Date(ran) : (await fs.stat(path.join(dir, name))).mtime).toISOString().slice(0, 10);
        } catch { /* non-fatal */ }
        const n = used.get(id) || 0;
        used.set(id, n + 1);
        entries.push({ id, anchor: n ? id + 'abcdefgh'[n] : String(id), title: note ? note.title : match[2].replace(/_/g, ' '), desc: note ? note.desc : desc, date, written: Boolean(note) });
    }
    return entries;
}
