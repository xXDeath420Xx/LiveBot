/*
 * Stream bot import: what an import did not bring over, by source feature. The parsers tag every effect, sub-action, trigger,
 * variable and setting they leave out with one of these keys; the report counts them and the Import page lists them.
 *
 * Every entry says whether CertiFried has the thing:
 *   have(label, todo)   it does: `todo` says which step, condition or page, so the streamer can add it by hand.
 *   none(label, todo)   it does not: `todo` says what comes closest, when something does.
 * No dates and no plans here. When the importer learns to bring something over, its key goes away. Step, condition, trigger and
 * page names are written in "double quotes" exactly as the editor shows them: tests/stream-bot-import-catalog.test.js compares
 * them with the real catalogue, so a text cannot go stale unnoticed.
 */

const have = (label, todo) => Object.freeze({ label, have: true, todo });
const none = (label, todo = '') => Object.freeze({ label, have: false, todo });

export const GAPS = Object.freeze({
    // ── effects / sub-actions ──
    'overlay.image': have('A picture from a web address', 'Save the picture, upload it under Overlays, Images and videos, and add the step "Show an image or video on stream".'),
    'overlay.text': have('Text on stream', 'Add the step "Show text on stream" and write the text.'),
    'overlay.video': have('A video from a web address', 'Upload the file under Overlays, Images and videos and add the step "Show an image or video on stream". For a YouTube link use the step "Media share: run a command".'),
    'overlay.html': have('Your own HTML on stream', 'Make a Custom widget on the Overlays page with your HTML, CSS and JavaScript. The step "Run a function in a custom widget" starts it from an automation.'),
    'chat.slash': have('A chat command sent as a message (/timeout, /slow and so on)', 'Twitch no longer runs these from a message. Add the step that does it, such as "Time out a viewer", "Ban a viewer", "Change a chat mode", "Send a chat announcement", "Start a raid" or "Run an ad".'),
    'mod.timeout': have('Time out or ban a viewer', 'Add the step "Time out a viewer" or "Ban a viewer" and say who.'),
    'counter.effects': have('Steps at a counter\'s highest or lowest number', 'Make an automation on "Counter or variable changed" with the condition "Stored value".'),
    'flow.conditional': have('An if, a switch or a loop', 'Add "If ... then ... otherwise", "Pick steps by value (switch)" or "Repeat steps" and set the check by hand.'),
    'flow.list': have('A preset effect list', 'Make an automation with those steps and start it with the step "Run another automation".'),
    'flow.sequential': none('The next item each time, in order', 'The closest: count the runs with "Add to a counter" and choose with "Pick steps by value (switch)".'),
    'web.request': none('Web requests other than a secure POST', 'To show text from a web page, write {api:https://...} in a message.'),
    'discord.webhook': have('Post through a Discord webhook address', 'Use the step "Post in Discord" and pick the server and channel. Webhook addresses are never imported.'),
    'tts.speak': have('Text to speech', 'Add the step "Speak text on stream". Voices are set under Studio Web, Text to speech.'),
    'currency.change': have('A points change without an amount', 'Add the step "Give points to a viewer", "Take points from a viewer" or "Set a viewer\'s points".'),
    'currency.bulk': have('Points for everyone or for a whole role', 'Add the step "Give points to everyone chatting". It reaches everyone who chatted in the last minutes, not one role.'),
    'currency.cost': have('Commands that cost points', 'Add the condition "Has at least N points" and the step "Take points from a viewer".'),
    'variable.argument': have('A stored value or argument', 'Add "Set a variable", "Add to a counter" or "Set an argument for later steps".'),
    'obs.transform': have('Move, turn or resize an OBS source', 'Add the step "OBS: move, turn, resize or flip a source", or "OBS: move, scale, fade or animate a source" for a smooth move.'),
    'obs.media': have('Play or stop an OBS media source', 'Add the step "OBS: play, pause or restart a media source".'),
    'obs.browser_url': have('A browser source address that CertiFried does not open', 'Add the step "OBS: change a browser source URL" and write out the site; variables can follow it. Addresses on your own PC or network are not opened.'),
    'obs.raw': none('A raw OBS request that is not on the list', 'Automations can send raw requests for scenes, transitions, mute, volume, filters on or off, source visibility and position, media and status. Look for a step that does the rest.'),
    'program.run': have('Start a program on your PC', 'Add the program in CertiFried Studio (Settings, Programs it may run), then add the step "Run a program on your PC". A program is never taken from an import.'),
    code: none('Your own code (C#, JavaScript)', 'CertiFried never runs code from an import.'),
    'sound.folder': none('A random sound from a folder', 'The closest: upload the sounds and put one "Play a sound" for each in "Pick one at random".'),
    'light.effect': none('A colour loop on a light', 'If your light has an effect of its own, "Start a light scene or effect" can start it. "Flash a light, then put it back" flashes or pulses one.'),
    'light.hue_scene': have('A Philips Hue scene', 'Firebot keeps the scene\'s number and not its name. Add the step "Start a light scene or effect" and pick the bridge and the scene.'),
    'lumia.command': have('A Lumia Stream colour or command that could not be read', 'Add the step "Lumia Stream: run a command" or "Set a light".'),
    'unknown.effect': none('Steps CertiFried has no match for', 'The rest of the automation was brought over without them.'),
    // Mix It Up (mixitup.js): its other steps are named one by one; the import reads no more of them than their kind.
    'step.unread': have('Mix It Up steps the import does not read', 'Look in the automation editor for a step that does the same and add it by hand. When there is none, leave it out.'),
    'overlay.other': have('Something shown on a Mix It Up overlay', 'Add the step "Show text on stream" or "Show an image or video on stream", or make a Custom widget on the Overlays page.'),
    'discord.post': have('A Discord step', 'To post a message, use the step "Post in Discord" and pick the server and channel.'),
    'command.other': have('A step that runs or changes another command', 'To run other steps, make an automation with them and start it with the step "Run another automation".'),
    'currency.other': none('A points transfer or reset, an inventory or a stream pass', 'CertiFried has one points currency for each channel, and no inventories or stream passes.'),
    // ── triggers ──
    'trigger.hotkey': have('Hotkeys', 'Set them in CertiFried Studio under Hotkeys and pick the automation each one runs.'),
    'trigger.youtube_other': none('YouTube events CertiFried has no trigger for', 'Deleted messages, bans by others, members-only mode, statistics, broadcast changes, polls, and 7TV or BetterTTV emotes on YouTube.'),
    'trigger.other': none('Triggers CertiFried has no match for'),
    'trigger.test': have('The Test trigger', 'Every automation has its own Test button.'),
    // ── commands ──
    'command.use_count': have('How often a command was used', 'Write {sdb:incr:name} in the reply: it goes up by one each time and shows the number.'),
    'command.subcommands': have('Sub-commands (!cmd add and so on)', 'Add "Pick steps by value (switch)" on {arg1}, with one case for each word.'),
    'variable.stream_info': have('Stream title or category in a text', 'Use {stream.title}, {stream.category}, {stream.uptime} or {stream.viewers}.'),
    'variable.other': none('Variables CertiFried has no match for', 'They are in the text as they were written. Change or delete them; the automation editor lists every variable there is.'),
    // ── chat moderation ──
    'moderation.patterns': none('Banned patterns (regular expressions)', 'Banned words under Studio Web, Chat filters can use * for any letters.'),
    'moderation.urls': none('A list of websites that may be linked', 'The Links filter under Studio Web, Chat filters removes every link. A moderator can type !permit name to let one through.'),
    'moderation.emotes': have('Emote limit', 'Turn on Too many emotes under Studio Web, Chat filters, and set the number.'),
});

export const gapInfo = (key) => GAPS[key] || GAPS['unknown.effect'];

/** Integrations named in Firebot/Streamer.bot settings → what to do in CertiFried (by service name only). have: true, false, or 'instead' (done another way). */
export const INTEGRATIONS = Object.freeze({
    twitch: { label: 'Twitch', todo: 'Connect Twitch on Stream bot → Connections (Stream bot grant).', have: true },
    kick: { label: 'Kick', todo: 'Link your Kick channel on Stream bot → Connections.', have: true },
    youtube: { label: 'YouTube', todo: 'Link YouTube on Stream bot → Connections: chat, Super Chats and memberships then reach your automations.', have: true },
    obs: { label: 'OBS', todo: 'Install CertiFried Studio and enter the OBS websocket host and port below; type the password into Studio yourself.', have: true },
    streamelements: { label: 'StreamElements', todo: 'Add StreamElements as a tip source on Stream bot → Connections.', have: true },
    streamlabs: { label: 'Streamlabs', todo: 'Add Streamlabs as a tip source on Stream bot → Connections.', have: true },
    kofi: { label: 'Ko-fi', todo: 'Set up Ko-fi in your server dashboard, then add it as a tip source.', have: true },
    fourthwall: { label: 'Fourthwall', todo: 'Set up Fourthwall in your server dashboard, then add it as a tip source.', have: true },
    throne: { label: 'Throne', todo: 'Add Throne under Tip services on Connections, and give Throne the address you get there.', have: true },
    spotify: { label: 'Spotify', todo: 'Song requests on the Music page (Stream bot → Music): imported Spotify commands become its song request commands. You can connect your own Spotify there too.', have: true },
    discord: { label: 'Discord', todo: 'Use the Post in Discord action with a server where CertiFried is.', have: true },
    pulsoid: { label: 'Pulsoid', todo: 'Paste your Pulsoid token on Stream bot → Connections, Heart rate. The Heart rate overlay shows it on stream.', have: true },
    hyperate: { label: 'HypeRate', todo: 'Not available. CertiFried Studio reads a chest strap or a watch over Bluetooth (Heart rate), and Pulsoid works too.', have: 'instead' },
    voicemod: { label: 'Voicemod', todo: 'Connect Voicemod in CertiFried Studio under Apps, with your own Voicemod API key.', have: true },
    vtubestudio: { label: 'VTube Studio', todo: 'Connect VTube Studio in CertiFried Studio under Apps.', have: true },
    streamdeck: { label: 'Stream Deck', todo: 'Install the CertiFried Stream Deck plugin from CertiFried Studio (Settings, Stream Deck).', have: true },
    websocket: { label: 'Local websocket / HTTP server', todo: 'Not needed: CertiFried Studio connects to CertiFried.', have: true },
    lumia: { label: 'Lumia Stream', todo: 'Connect Lumia Stream in CertiFried Studio under Apps to run its commands. CertiFried also controls Govee, Hue, LIFX, Nanoleaf, Elgato and Litra lights itself (Devices, Lights); Lumia colour and brightness steps were imported as light steps.', have: true },
    crowdcontrol: { label: 'Crowd Control', todo: 'Not available. The Effect board (Studio Web) does the same job: viewers use points or channel points to start an effect.', have: 'instead' },
    tts: { label: 'Text to speech', todo: 'Use the Speak text on stream step; set the voices under Studio Web, Text to speech.', have: true },
});

/** Import categories, in the order the page shows them. */
export const CATEGORIES = Object.freeze([
    { key: 'commands', label: 'Chat commands' },
    { key: 'automations', label: 'Events and actions' },
    { key: 'timers', label: 'Timed messages' },
    { key: 'counters', label: 'Counters' },
    { key: 'rewards', label: 'Channel point rewards and power-ups' },
    { key: 'quotes', label: 'Quotes' },
    { key: 'moderation', label: 'Chat moderation' },
    { key: 'regulars', label: 'Regulars (a viewer group)' },
    { key: 'hotkeys', label: 'Hotkeys' },
    { key: 'integrations', label: 'Connected services' },
    { key: 'viewers', label: 'Viewer stats', optIn: true },
]);

export default { GAPS, gapInfo, INTEGRATIONS, CATEGORIES };
