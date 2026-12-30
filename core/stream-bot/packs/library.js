/*
 * Ready-made sets: packs of our own, offered on the empty Automations and Alerts pages and on the Packs page. Words only: no pictures, no
 * sounds. service.js readySets() shows what is inside and addReady() adds one like any pack, switched off; from then on it is the
 * streamer's own to change.
 *
 * One set works for Twitch, Kick and YouTube alike: an automation answers in the chat it came from, and one for something without a chat
 * (tips, members) in all of them. `note` is for the page; `example` { vars, stream } fills the texts there (names and numbers otherwise come
 * from the trigger's own example event). Tested in tests/stream-bot-ready-sets.test.js.
 */
const say = (text, platform = 'event') => ({ type: 'chat.send', platform, text });
const auto = (ref, name, trigger, actions, { config = {}, conditions = [], note = null, example = {} } = {}) => ({ ref, name, trigger_type: trigger, trigger_config: config, conditions, actions, note, example });
const command = (word) => ({ match: { mode: 'command', text: word } });
const TEAM = [{ type: 'role', roles: ['broadcaster', 'moderator'], mode: 'any' }];
/** The gift itself is thanked once; without this everybody who got one would be thanked for a sub too. */
const NOT_A_GIFT = [{ type: 'metadata', path: 'isGift', op: 'neq', value: 'true' }];
const FIVE_AT_MOST = [{ type: 'rate_limit', scope: 'global', count: 5, windowSeconds: 30 }];
const CALM = 'At most five in 30 seconds, so a wave of them does not fill your chat.';
/** An anonymous gift has no name to thank. */
const thank = (named, nameless) => [{ type: 'if', check: { type: 'metadata', path: 'anonymous', op: 'neq', value: 'true' }, then: [say(named)], else: [say(nameless)] }];

export const READY_SETS = Object.freeze([
    { key: 'thanks', name: 'Thank-yous', description: 'A line in chat for every new follower, sub, gifted sub, cheer, Kicks, tip and member, and an alert box that shows them on stream.', content: {
        automations: [
            auto('follow', 'Thank a new follower', 'follow', [say('Welcome, {user.name}. Thank you for the follow.')], { conditions: FIVE_AT_MOST, note: CALM }),
            auto('sub', 'Thank a new sub', 'sub', [say('Thank you for the sub, {user.name}.')], { conditions: NOT_A_GIFT }),
            auto('resub', 'Thank a returning sub', 'resub', [say('{user.name}, thank you for {months} {plural:{months}|month|months} of support.')]),
            auto('gift', 'Thank for gifted subs', 'gift_sub', thank('{user.name} gifted {amount} {plural:{amount}|sub|subs}. Thank you.', 'Somebody gifted {amount} {plural:{amount}|sub|subs}. Thank you.'), { note: 'The second line is for an anonymous gift.' }),
            auto('bits', 'Thank for Bits', 'cheer', thank('Thank you for {amount} {plural:{amount}|Bit|Bits}, {user.name}.', 'Thank you for {amount} {plural:{amount}|Bit|Bits}.'), { conditions: FIVE_AT_MOST, note: `The second line is for an anonymous cheer. ${CALM}` }),
            auto('kicks', 'Thank for Kicks', 'kicks.gifted', [say('Thank you for {amount} {plural:{amount}|Kick|Kicks}, {user.name}.')], { conditions: FIVE_AT_MOST, note: CALM }),
            auto('tip', 'Thank for a tip or Super Chat', 'tip', [say('Thank you for the tip, {user.name}.', 'all')]),
            auto('member', 'Thank a member', 'membership', [say('Thank you for being a member, {user.name}.', 'all')], { conditions: NOT_A_GIFT }),
        ],
        overlays: [{ ref: 'alerts', type: 'alerts', name: 'Alerts', config: {}, note: 'An alert box with every alert switched on, in plain text. Add it to OBS to show it.' }],
    } },
    { key: 'raid', name: 'Raid welcome', description: 'Greets the people a raid brings and shouts out the channel they come from.', content: {
        automations: [
            auto('raid', 'Welcome a raid', 'raid', [say('{user.name} brings {amount} {plural:{amount}|viewer|viewers}. Welcome, everyone.'), { type: 'stream.shoutout', platform: 'twitch', target: '{user.tag}' }],
                { note: 'By itself on Twitch. Kick and YouTube do not tell apps about raids; use the command below there.' }),
            auto('welcome', 'Welcome a raid by hand', 'chat', [say('Welcome to everyone who just came over. Good to have you here.')],
                { config: command('!welcome'), conditions: TEAM, note: 'For you and your moderators, in any of your chats.' }),
        ],
    } },
    { key: 'break', name: 'Be right back', description: 'Commands for you and your moderators that tell every chat you are away and back again, and a screen to show meanwhile.', content: {
        automations: [
            auto('brb', 'Be right back', 'chat', [say('Be right back. Grab a drink, we go on in a few minutes.', 'all')], { config: command('!brb'), conditions: TEAM, note: 'Only you and your moderators can use it.' }),
            auto('back', 'Back again', 'chat', [say('And we are back. Thank you for waiting.', 'all')], { config: command('!back'), conditions: TEAM, note: 'Only you and your moderators can use it.' }),
        ],
        overlays: [{ ref: 'screen', type: 'scene', name: 'Be right back', config: { title: 'Be right back', subtitle: 'Grab a drink, we go on in a few minutes', subtitleMode: 'still', titleY: 45, subtitleY: 55, dim: 80 },
            note: 'A dark full screen with the words Be right back, to put in a scene of its own in OBS. You can add your own picture to it.' }],
    } },
    { key: 'ending', name: 'End of stream post', description: 'When your stream is over, thanks your community in Discord with what happened in it.', content: {
        automations: [
            auto('ended', 'Thank everyone after the stream', 'stream.ended', [{ type: 'discord.post', text: 'That was the stream: {session.length} long, with {session.summary}. Thank you for watching.' }],
                { note: 'The wait is there so that a lost connection does not set it off. It pings nobody.', example: { vars: { 'session.length': '3h 20m', 'session.summary': '12 new followers, 3 subs and 2 raids' } } }),
        ],
    } },
    { key: 'bluesky', name: 'Live on Bluesky', description: 'When you go live, your Bluesky profile gets a live badge that leads to your stream, and a post with its title and picture goes out.', content: {
        automations: [
            auto('bluesky', 'Tell Bluesky that I am live', 'stream.online', [{ type: 'bluesky.badge', mode: 'on', platform: 'event' }, { type: 'bluesky.post', text: 'I am live: {stream.title}', platform: 'event', picture: 'stream', once: 'stream' }],
                { note: 'Connect your Bluesky account under Connections first. The badge goes by itself when the stream ends. Bluesky shows it for Twitch and YouTube, not for Kick; the post works for all three.', example: { stream: { title: 'Cozy farming with the chat' } } }),
        ],
    } },
]);

export default { READY_SETS };
