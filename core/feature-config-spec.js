/*
 * Declarative configuration surface for features that had no dashboard page.
 *
 * The 2026-08-05 coverage audit found 27 command families with zero dashboard control. Building
 * 27 bespoke pages would mean 27 copies of the same fetch/render/save boilerplate, and the
 * free-games page is a standing demonstration of how that decays: its markup listed 11 of the
 * 25 toggles the schema had, so 14 settings were unreachable for as long as that drift went
 * unnoticed.
 *
 * Instead, every feature here declares WHAT it stores and WHERE, and one generic API router
 * (dashboard/routes/api/features/feature-config.js) plus one generic page partial
 * (partials/manage/feature-config.ejs) do the rest. Adding a control is a line in this file.
 *
 * ## Two storage shapes
 *
 *   table   — the feature already has a per-guild config table. Fields map to real columns and
 *             the manager already reads them, so a change here takes effect immediately.
 *   managed — the feature had no config table at all. Fields live as JSON in
 *             `guild_feature_config` (migration 197) and are read via core/feature-config.js.
 *
 * ## `wired` (per field) and `unwired` (per feature)
 *
 * `wired: false` on a field means it is stored and shown but the runtime does not read it yet.
 * `unwired: '<table>'` on a FEATURE means no runtime code reads that table at all — the page
 * renders a banner saying so instead of pretending the controls do something.
 *
 * Both exist because the alternative is worse than an empty page: a server changes a setting,
 * nothing happens, and there is no way to tell a broken feature from a misunderstood one.
 * Verify with `grep -rl '<table>' core/ commands/ events/ jobs/ utils/` before marking anything
 * wired — note that `utils/backup-utils.js` merely enumerates tables for backups and is NOT a
 * runtime reader.
 *
 * ## Before adding a feature, check it is not already covered
 *
 * Several tables in this schema are dead duplicates of a live one, and a page built on the dead
 * twin is a control that silently does nothing. Confirmed pairs, all of which already have a
 * hand-written page and must NOT be re-added here:
 *
 *   auto_voice_config       → dead; live join-to-create is `temp_channel_config`  (?page=utilities)
 *   statdocks_config        → dead; live stat channels are `stat_display_channels` (?page=stat-displays)
 *   statroles_config        → dead; live rules are `statrole_configs`              (?page=stat-roles)
 *   verification_config     → dead; live gating is `verify_config`                 (?page=verification)
 *   join_gate_config.is_enabled / verification_* → dead; folded into `verify_config` (migration 328)
 *   verify_config           → has its own page (?page=verification, core/verification.js); the
 *                             generic 'verify-gate' spec that edited it raw was removed with it
 *   scheduled_events_config → live mirror of Discord events for reminders (core/event-reminder-manager.js)
 *
 * Grep the WHOLE dashboard/ tree, not just partials — server.js does most config queries.
 */
import { LANGUAGES as EVIL_INSULT_LANGUAGES } from './evil-insults.js';
import { jellyfinLibraryOptions } from './activities/watch/library-options.js';
import { LANGS, LANGUAGE_META, voiceLangs } from './translate/langs.js';
import { maxMinutesForLimit } from './voice-recording-mixer.js';
import { uploadLimit, uploadSize } from './upload-limit.js';
import { HEAT_ITEMS, HEAT_ACTIONS, MAX_TIMEOUT_MINUTES } from './automod-heat.js';

/** The channel a button of a list posts in at once: one of this server where both the bot and the person asking may write. */
const POSTS_IN = Object.freeze({ type: 'channel', channelKind: 'text', required: true, posts: true });
const choices = (pairs) => pairs.map(([value, label]) => ({ value, label }));

/**
 * @typedef {Object} Field
 * @property {string} key      Column name (table specs) or JSON key (managed specs)
 * @property {string} label
 * @property {'toggle'|'text'|'number'|'select'|'channel'|'role'|'color'|'multiline'|'message'|'channels'|'roles'|'voice'|'numbers'|'steps'} type
 *           `voice`: a TTS voice id (Piper, or Kokoro as kokoro_<name>), picked from a grouped list with a
 *           preview button; blank = the fallback named in the hint. `place` says where it is heard
 *           (core/voice-clone/policy.js PLACES): a voice made from a real person is offered only where
 *           that person allowed it.
 *           `message`: text the bot posts. Drawn with a live Discord-style preview that fills {variables}
 *           with sample values; at most 2000 characters unless `maxLength` is lower.
 * @property {string} [group]  Section the field is drawn in (spec-level `groups: [{ title, desc }]` orders
 *           them). Without groups, a page of six or more fields is split by kind automatically.
 * @property {string} [unit]   Shown after a number box. A trailing "(minutes)" in the label works too.
 * @property {Object<string,string>|string[]} [vars]  `message`: variables it supports, as name: sample value.
 * @property {'message'|'embed'} [preview]  `message`: draw the preview as plain text or an embed description.
 * @property {string} [placeholder]  What the bot uses when the field is left empty (also the box's placeholder).
 * @property {number} [maxLength]  `text` / `multiline` / `message`: character limit (saved values are cut to it).
 * @property {Object} [showIf] @property {Object} [hideIf]  { otherKey: value }: show the field only while
 *           another field has (or lacks) that value. Hidden fields are still saved unchanged.
 * @property {string} [hint]
 * @property {*} [default]
 * @property {Array<{value:string,label:string}>} [options]  For `select`
 * @property {number} [min] @property {number} [max]         For `number`
 * @property {boolean} [wired]  Default true. False = stored but not yet enforced.
 * @property {Array<{key:string,label:string,names:string[]}>} [items]  For `numbers` (AutoMod heat): one number box each, stored
 *           together as a JSON object. `names`: every name the value may already be stored under.
 * @property {Array<{value:string,label:string,minutes?:boolean}>} [actions]  For `steps` (AutoMod heat): rows of "at this much heat, do
 *           this", stored as a JSON list. `minutes`: the action needs a length, `maxMinutes` at most.
 * @property {boolean} [list]  `text`: typed comma-separated, stored as a JSON array of strings (for JSON-array columns).
 *
 * A spec with `onPage: '<page>'` is drawn as a part of that page and gets no entry in the menu; its own name opens that
 * page (dashboard/middleware/page-parts.js; also core/manage-nav.js PAGE_ALIASES). Saving, the change history and the
 * catalog treat it like any other.
 *
 * In the form of a list's row only (see List):
 * @property {'add'|'edit'} [only]  Which form it is in; without it, both.
 * @property {boolean} [required]  Has to be filled in.
 * @property {string} [fill]   A new row starts with the value of this setting of the page.
 * @property {boolean} [posts]  `channel`: the bot posts there at once, so both it and the person asking have to be able to write there.
 * @property {boolean} [pings]  `roles`: the bot will ping them, so the person asking has to be able to do that by hand.
 *           The type `datetime` is a moment, typed in the viewer's own clock and handled in milliseconds.
 * `posts` also works for a setting of the page: a newly chosen channel has to be one the person can write in.
 */

/**
 * A feature's rows (`list`): a table that is only read, or with `editor` a list that is changed on the page (core/page-lists).
 * @typedef {Object} List
 * @property {string} [table] @property {string[]} [columns] @property {string[]} [labels]  What a read table shows.
 * @property {string} [editor]  The list in core/page-lists. Its rows are always open (`key` names their id column), or
 * @property {boolean} [folded]  each is a name, what to know about it, and buttons; a form opens for Edit and Add. The rows come from core/page-lists.
 * @property {Field[]} [edit]   The form of a row.
 * @property {string} [addLabel] @property {string} [addSave] @property {string} [saveLabel]  The button that opens the Add form, its own button, and Edit's.
 * @property {Array<{ key: string, label: string, tone?: 'danger'|'primary', ask?: Array, fields?: Field[] }>} [actions]  Further buttons; `ask`
 *           is the question before it happens, as CFDialog.ask takes it: [question, its button, the sentence under it] ({name} in the question is
 *           the row's), `fields` a small form of its own.
 * @property {{ label?: string, ask: Array }} [remove]
 * @property {boolean} [whenOn]  Nothing can be added while the feature is switched off.
 * @property {string[]} [noun]  One and several: ['goal', 'goals'].
 *
 * `board` is a second table, read only, under a list that is changed.
 */

/**
 * The manage-page sections a generated card can be filed under. These match the hand-written
 * section headings in manage-tailwind.ejs exactly — a card whose `category` does not appear here
 * falls through to the "More Features" catch-all at the bottom of the page, which is a signal
 * that the category was mistyped rather than a place things are meant to live.
 */
export const CATEGORIES = [
    'Core',
    'Streaming & Content',
    'Community',
    'Economy & Games',
    'Moderation & Security',
    'Analytics & Logging',
    'Automation & Scheduling',
    'Server Tools',
];

export const FEATURE_SPECS = {

    // ── Features with an existing per-guild config table ────────────────────────────────

    'vc-sounds': {
        label: 'VC sound drops',
        category: 'Community',
        icon: 'fa-volume-high',
        colour: 'purple',
        blurb: 'Plays a random clip in a busy voice channel now and then',
        commands: ['/admin vcsounds'],
        storage: { kind: 'table', table: 'vc_sound_config', key: 'guild_id' },
        fields: [
            { key: 'enabled', label: 'Sound drops', type: 'toggle', default: 0,
              hint: 'The bot joins a voice channel, plays one of the clips below and leaves.' },
            // The values are vc_sound_config.mode's (random, scheduled, both), as /admin vcsounds enable
            // and jobs/vc-sound-scheduler.js use them.
            { key: 'mode', label: 'When to play', type: 'select', default: 'random',
              options: [{ value: 'random', label: 'After a random wait' }, { value: 'scheduled', label: 'At fixed times' },
                  { value: 'both', label: 'Both' }] },
            { key: 'min_interval_minutes', label: 'Shortest wait (minutes)', type: 'number', min: 5, max: 1440, default: 30, hideIf: { mode: 'scheduled' } },
            { key: 'max_interval_minutes', label: 'Longest wait (minutes)', type: 'number', min: 10, max: 1440, default: 120, hideIf: { mode: 'scheduled' },
              hint: 'Never sooner than the shortest wait; on average about halfway between the two.' },
            { key: 'schedule_times', label: 'Times', type: 'text', list: true, each: 'time', required: true, maxLength: 200, placeholder: '14:00, 20:30', hideIf: { mode: 'random' },
              hint: '24-hour times in UTC, separated by commas.' },
            { key: 'min_users_in_vc', label: 'People needed in the channel', type: 'number', min: 1, max: 50, default: 1,
              hint: 'Members who are not bots. Nothing plays to a channel with fewer.' },
            { key: 'volume', label: 'Volume (%)', type: 'number', min: 1, max: 100, default: 50 },
            { key: 'leave_after_seconds', label: 'Leave after (seconds)', type: 'number', min: 1, max: 300, default: 5,
              hint: 'How long the bot stays once the clip ends.' },
            { key: 'blacklisted_channels', label: 'Never play in', type: 'channels', channelKind: 'voice', hint: 'Voice channels to skip.' },
            { key: 'whitelisted_channels', label: 'Only play in', type: 'channels', channelKind: 'voice', hint: 'Leave empty to allow every voice channel.' },
        ],
    },

    qotd: {
        label: 'Question of the Day',
        category: 'Automation & Scheduling',
        icon: 'fa-circle-question',
        colour: 'orange',
        blurb: 'A question in a channel every day, from our library or from your own decks',
        commands: ['/qotd'],
        storage: { kind: 'managed', feature: 'qotd' },
        // One row per channel (qotd_channels). What is checked and saved is in core/qotd-channels.js, shared with /qotd; the choices of
        // `active_deck_id` and `theme_blocklist` come from the database (core/page-lists/qotd.js).
        list: {
            title: 'Channels', editor: 'qotd', folded: true, first: true, preview: 'qotd', noun: ['channel', 'channels'],
            addLabel: 'Add a channel', addSave: 'Add the channel', saveLabel: 'Save channel', empty: 'No channel asks a question yet',
            actions: [{ key: 'post', label: 'Post one now', ask: ['Ask the next question in {name} now?', 'Ask it now', 'It counts as the question of today.'] }],
            remove: { ask: ['Take {name} off the list?', 'Take it off', { text: 'Nothing is deleted in Discord. Its settings and its queue here are gone.', keep: 'Keep it', danger: true }] },
            edit: [
                { key: 'channel_id', label: 'Channel', ...POSTS_IN, only: 'add' },
                { key: 'enabled', label: 'Asks on its schedule', type: 'toggle', only: 'edit', hint: 'Off: only when somebody presses Post one now.' },
                { key: 'source_mode', label: 'Questions from', type: 'select', default: 'library', options: choices([
                    ['library', 'Our library'], ['deck', 'A deck of your own'], ['mixed', 'Your deck first, then our library']]),
                  hint: 'The library has hundreds of questions we wrote. Your own decks are further down on this page.' },
                { key: 'active_deck_id', label: 'Deck', type: 'select', options: [], showIf: { source_mode: ['deck', 'mixed'] } },
                { key: 'mode', label: 'Order', type: 'select', only: 'edit', showIf: { source_mode: ['deck', 'mixed'] },
                  options: choices([['random', 'By chance'], ['sequential', 'As they are in the deck']]) },
                { key: 'theme_blocklist', label: 'Topics to leave out', type: 'checks', only: 'edit', options: [], hideIf: { source_mode: 'deck' } },
                { key: 'repeat_window_days', label: 'A question comes back after (days)', type: 'number', only: 'edit', min: 7, max: 730, required: true, hideIf: { source_mode: 'deck' }, hint: 'At the earliest, from 7 to 730 days. It counts for the whole server.' },
                { key: 'post_format', label: 'Ask as', type: 'select', only: 'edit', options: choices([['question', 'Questions'], ['poll', 'Polls'], ['mixed', 'Both']]),
                  hint: 'A poll has answers to vote on. A question of your own becomes one when you give it answers.' },
                { key: 'poll_duration_hours', label: 'A poll runs for (hours)', type: 'number', only: 'edit', min: 1, max: 768, required: true, showIf: { post_format: ['poll', 'mixed'] } },
                { key: 'poll_multiselect', label: 'More than one answer', type: 'toggle', only: 'edit', showIf: { post_format: ['poll', 'mixed'] } },
                { key: 'schedule_type', label: 'When', type: 'select', options: choices([['daily', 'Every day'], ['weekly', 'On chosen days'], ['custom', 'Every set number of minutes']]) },
                { key: 'schedule_days', label: 'Days', type: 'days', showIf: { schedule_type: 'weekly' } },
                { key: 'custom_interval_minutes', label: 'Every (minutes)', type: 'number', min: 15, max: 10080, required: true, showIf: { schedule_type: 'custom' }, hint: 'From 15 minutes to 7 days (10080).' },
                { key: 'schedule_time', label: 'Time', type: 'time', required: true, hideIf: { schedule_type: 'custom' } },
                { key: 'timezone', label: 'Timezone', type: 'timezone', hideIf: { schedule_type: 'custom' } },
                { key: 'embed_title', label: 'Title', type: 'text', only: 'edit', maxLength: 255, placeholder: 'Question of the Day' },
                { key: 'embed_description', label: 'Small line under the question', type: 'text', only: 'edit', maxLength: 2048 },
                { key: 'embed_color', label: 'Colour', type: 'color', only: 'edit' },
                { key: 'ping_role_ids', label: 'Ping', type: 'roles', only: 'edit', pings: true },
                { key: 'thread_enabled', label: 'Open a thread for each question', type: 'toggle', only: 'edit' },
                { key: 'thread_name', label: 'Name of the thread', type: 'text', only: 'edit', maxLength: 100, placeholder: 'Discussion: 29 December', showIf: { thread_enabled: [1, '1', true] } },
                { key: 'pin_message', label: 'Pin each question', type: 'toggle', only: 'edit', hint: 'In place of the one before.' },
            ],
        },
        idleWithout: 'qotd_channels',   // on by default, but nothing happens before a channel is added: no "On" in the menu until then
        groups: [{ title: 'General' }, { title: 'For new channels', folded: true, desc: 'What a channel starts with when you add it. Channels on the list keep their own settings.' }],
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: true,
              hint: 'Off: no channel posts on its schedule. "Post one now" and /qotd post still work.' },
            { key: 'default_schedule_type', group: 'For new channels', label: 'Default schedule', type: 'select', default: 'daily',
              options: [{ value: 'daily', label: 'Every day' }, { value: 'weekly', label: 'On chosen days' }] },
            { key: 'default_schedule_days', group: 'For new channels', label: 'Default days', type: 'days', hint: 'Used when the default schedule is on chosen days. With none picked, a new channel posts on Mondays.' },
            { key: 'default_schedule_time', group: 'For new channels', label: 'Default time of day', type: 'time', hint: 'Left empty, a new channel posts at 09:00. The timezone is the server\'s own (General settings).' },
            { key: 'default_mode', group: 'For new channels', label: 'Default order of a deck', type: 'select', default: 'random',
              options: [{ value: 'random', label: 'By chance' }, { value: 'sequential', label: 'As they are in the deck' }] },
            { key: 'default_ping_roles', group: 'For new channels', label: 'Default ping roles', type: 'roles' },
            { key: 'default_embed_color', group: 'For new channels', label: 'Default embed colour', type: 'color' },
            { key: 'default_thread_enabled', group: 'For new channels', label: 'Open a thread for each question', type: 'toggle', default: false },
            { key: 'default_pin_message', group: 'For new channels', label: 'Pin each question', type: 'toggle', default: false },
        ],
    },

    'weekly-recap': {
        label: 'Weekly recap',
        category: 'Analytics & Logging',
        icon: 'fa-calendar-week',
        colour: 'blue',
        blurb: 'A weekly post with messages, new members and who invited them, top channels, moderation and streams',
        posts: [{ feature: 'weekly-recap', label: 'The recap' }],
        commands: [],
        storage: { kind: 'table', table: 'weekly_recap_config', key: 'guild_id' },
        fields: [
            { key: 'enabled', label: 'Post a recap every week', type: 'toggle', default: 0,
              hint: 'A week with nothing to report is skipped.' },
            { key: 'channel_id', label: 'Channel', type: 'channel', channelKind: 'text', required: true,
              hint: 'Everyone who can see the channel sees the recap, including the top members and the number of moderation actions.' },
            { key: 'day_of_week', label: 'Day', type: 'select', default: 1,
              options: [{ value: '1', label: 'Monday' }, { value: '2', label: 'Tuesday' }, { value: '3', label: 'Wednesday' }, { value: '4', label: 'Thursday' },
                  { value: '5', label: 'Friday' }, { value: '6', label: 'Saturday' }, { value: '0', label: 'Sunday' }] },
            { key: 'hour', label: 'Hour', type: 'number', min: 0, max: 23, default: 9,
              hint: 'On the 24-hour clock, in the server\'s timezone (General settings).' },
        ],
    },

    pokemon: {
        label: 'Pokémon',
        category: 'Economy & Games',
        icon: 'fa-dragon',
        colour: 'yellow',
        blurb: 'Spawning, catching, battling and trading',
        commands: ['/pokemon'],
        storage: { kind: 'table', table: 'pokemon_settings', key: 'guild_id' },
        fields: [
            // min_spawn_rate / max_spawn_rate are the chance per message as a fraction (DECIMAL(4,3), 0.05 = 5%),
            // the unit commands/games/pokemon.js calculateSpawnRate and /pokemon spawnconfig use. The page shows
            // them as whole percent (`scale: 100`): defaults are in stored units, min/max in shown units.
            { key: 'spawn_enabled', label: 'Spawns enabled', type: 'toggle', default: 0,
              hint: 'Pokémon appear as people chat. The rest of /pokemon works either way.' },
            { key: 'pokemon_channel_id', label: 'Spawn channel', type: 'channel', channelKind: 'text',
              hint: 'Leave empty to spawn in whichever channel people are talking in.' },
            { key: 'min_spawn_rate', label: 'Chance per message when quiet (%)', type: 'number', min: 1, max: 50, scale: 100, default: 0.05,
              hint: 'At most one spawn per channel each minute.' },
            { key: 'max_spawn_rate', label: 'Chance per message when busy (%)', type: 'number', min: 1, max: 50, scale: 100, default: 0.25,
              hint: 'Reached once about 50 members have talked in the last 5 minutes. Keep it at or above the quiet chance.' },
            { key: 'activity_tracking_enabled', label: 'Raise the chance as more people chat', type: 'toggle', default: 1,
              hint: 'Off: every message uses the quiet chance.' },
        ],
    },

    digimon: {
        label: 'Digimon',
        category: 'Economy & Games',
        icon: 'fa-dragon',
        colour: 'blue',
        blurb: 'Raise a partner, tame wild Digimon, battle, and a daily "which Digimon are you" quiz',
        commands: ['/digimon'],
        storage: { kind: 'table', table: 'digimon_settings', key: 'guild_id' },
        fields: [
            // Off by default: the whole /digimon command answers "turned off" until a server opts in.
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: 0,
              hint: 'Turns on /digimon, including the daily quiz.' },
            { key: 'spawns_enabled', label: 'Wild Digimon appear in chat', type: 'toggle', default: 1 },
            { key: 'spawn_channel_id', label: 'Spawn channel', type: 'channel',
              hint: 'Leave empty to spawn in whichever channel people are talking in.' },
            { key: 'spawn_chance', label: 'Chance per message (%)', type: 'number', min: 1, max: 50, default: 4,
              hint: 'At most one spawn per channel every 2 minutes.' },
            { key: 'trades_enabled', label: 'Members can trade Digimon', type: 'toggle', default: 1 },
            { key: 'market_enabled', label: 'Market for buying and selling with bits', type: 'toggle', default: 1 },
            { key: 'market_fee_percent', label: 'Market fee (%)', type: 'number', min: 0, max: 50, default: 5,
              hint: 'Taken from the seller\'s bits on each sale, so bits leave the economy. 0 for no fee.' },
            { key: 'lifespan_days', label: 'Lifespan (days)', type: 'number', min: 0, max: 365, default: 30,
              hint: 'Days on the team before a partner is reborn as a Digi-Egg. 0 turns it off.' },
        ],
    },

    // Free for everybody, for good: Bungie's terms forbid selling anything made of its data (core/destiny/bungie.js).
    destiny: {
        label: 'Destiny 2',
        category: 'Economy & Games',
        icon: 'fa-shield-halved',
        colour: 'blue',
        blurb: 'Careers, raids, weapons, clans and leaderboards of Destiny 2, roles for clan members, and posts about the week and Xûr',
        commands: ['/destiny'],
        storage: { kind: 'table', table: 'destiny_settings', key: 'guild_id' },
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: 0, hint: 'Turns on /destiny.' },
            { key: 'leaderboards_enabled', label: 'Leaderboards', type: 'toggle', default: 1,
              hint: 'Members who linked a Bungie name here and have not opted out of leaderboards.' },
            { key: 'clan_posts', label: 'Post who joins and leaves the clans', type: 'toggle', default: 0 },
            { key: 'clan_channel_id', label: 'Channel for joins and leaves', type: 'channel', channelKind: 'text', posts: true },
            { key: 'weekly_enabled', label: 'Post after the weekly reset', type: 'toggle', default: 0 },
            { key: 'weekly_channel_id', label: 'Channel for the weekly post', type: 'channel', channelKind: 'text', posts: true },
            { key: 'xur_enabled', label: 'Post when Xûr arrives', type: 'toggle', default: 0 },
            { key: 'xur_channel_id', label: 'Channel for Xûr', type: 'channel', channelKind: 'text', posts: true },
            { key: 'clan_roles_enabled', label: 'Roles for clan members', type: 'toggle', default: 0,
              hint: 'The roles are chosen for each clan. Only for members who signed in with Bungie.' },
        ],
    },

    'steam-watch': {
        label: 'Steam Watch',
        category: 'Economy & Games',
        icon: 'fa-steam',
        iconPack: 'fab',
        colour: 'blue',
        blurb: 'Track Steam games for updates and news',
        posts: [{ feature: 'steam-watch', label: 'What a watch posts' }],
        commands: ['/media steam'],
        storage: { kind: 'table', table: 'steam_guild_settings', key: 'guild_id' },
        fields: [
            // The same choices as /media steam currency (commands/info/media.js); the value is Steam's store region.
            { key: 'currency', label: 'Price currency', type: 'select', default: 'us',
              options: [['us', 'USD (United States)'], ['eu', 'EUR (Europe)'], ['uk', 'GBP (United Kingdom)'], ['ca', 'CAD (Canada)'],
                  ['au', 'AUD (Australia)'], ['jp', 'JPY (Japan)'], ['ru', 'RUB (Russia)'], ['br', 'BRL (Brazil)']].map(([value, label]) => ({ value, label })) },
        ],
        list: {
            title: 'Watched games', editor: 'steam', folded: true, noun: ['game', 'games'],
            addLabel: 'Watch a game', addSave: 'Start watching', saveLabel: 'Save',
            desc: 'The bot looks every few minutes and posts what is new.',
            remove: { ask: ['Stop watching {name}?', 'Stop watching it'] },
            edit: [
                { key: 'watcher_type', label: 'What to post', type: 'select', only: 'add', default: 'app_news', options: choices([
                    ['app_news', 'News and updates of a game'], ['app_price', 'Price changes of a game'], ['app_workshop', 'New Workshop items of a game'],
                    ['free_promotions', 'Games that are free for a while'], ['valve_news', 'News from Valve']]) },
                { key: 'game', label: 'Game', type: 'text', maxLength: 90, only: 'add', required: true, placeholder: 'Counter-Strike 2',
                  showIf: { watcher_type: ['app_news', 'app_price', 'app_workshop'] }, hint: 'Its name, or the app ID from its store page.' },
                { key: 'discord_channel_id', label: 'Post in', ...POSTS_IN },
                { key: 'mention_role_ids', label: 'Ping', type: 'roles', pings: true },
                { key: 'is_enabled', label: 'Watching', type: 'toggle', only: 'edit', hint: 'Off: nothing is posted until you switch it on again.' },
            ],
        },
    },

    orientation: {
        label: 'Orientation',
        category: 'Server Tools',
        icon: 'fa-map-signs',
        colour: 'purple',
        blurb: 'A guide message listing what the bot does in this server',
        commands: ['/systems orientation post', '/systems orientation update', '/systems orientation remove'],
        note: 'The guide lists the bot features this server has set up and how to set up the rest. It is not refreshed on its own: after changing features, use /systems orientation update.',
        storage: { kind: 'table', table: 'orientation_config', key: 'guild_id' },
        fields: [
            { key: 'channel_id', label: 'Guide channel', type: 'channel', channelKind: 'text',
              hint: 'Saving a different channel posts the guide there and deletes it from the old one. Leave empty to remove the guide.' },
        ],
    },

    imagine: {
        label: 'AI image generation',
        category: 'Server Tools',
        icon: 'fa-wand-magic-sparkles',
        colour: 'purple',
        blurb: 'Generate images from a text prompt',
        commands: ['/imagine generate'],
        storage: { kind: 'table', table: 'imagine_config', key: 'guild_id' },
        // Defaults and range as commands/fun/imagine.js: no row = on, 15 s; /imagine config cooldown is 5-300.
        fields: [
            { key: 'enabled', label: 'Image generation', type: 'toggle', default: 1, hint: 'Members can use /imagine generate.' },
            { key: 'allowed_channel_id', label: 'Only in this channel', type: 'channel', hint: 'Leave empty to allow it anywhere.' },
            { key: 'cooldown_seconds', label: 'Wait between requests (seconds)', type: 'number', min: 5, max: 300, default: 15,
              hint: 'Per member, from 5 to 300 seconds.' },
        ],
    },

    'ai-assistant': {
        label: 'AI assistant',
        category: 'Core',
        icon: 'fa-robot',
        colour: 'purple',
        blurb: 'Answers when the bot is @mentioned',
        commands: ['/manage ai'],
        storage: { kind: 'table', table: 'ai_config', key: 'guild_id' },
        fields: [
            { key: 'enabled', label: 'AI assistant', type: 'toggle', default: 0, hint: 'Answers when someone mentions the bot.' },
            { key: 'allow_actions', label: 'Allow it to take actions', type: 'toggle', default: 1,
              hint: 'Such as playing music or clearing messages, only when the member asking could do it themselves. When off it can only answer, never change anything.' },
            { key: 'channel_ids', label: 'Only in these channels', type: 'channels', hint: 'Leave empty to answer anywhere.' },
            // As /manage ai limit (1-5000) and the ai_config default (500).
            { key: 'daily_cap', label: 'Replies per day', type: 'number', min: 1, max: 5000, default: 500,
              hint: 'For the whole server. It stops answering for the day once this is reached.' },
            { key: 'memory_mode', label: 'Conversation memory', type: 'select', default: 'user',
                options: [{ value: 'user', label: 'Per member (private)' }, { value: 'channel', label: 'Shared per channel' }, { value: 'off', label: 'Off' }],
                hint: 'Members can say "@bot forget" to wipe their own memory. Turning it off via /manage ai memory also deletes stored messages.' },
            { key: 'memory_turns', label: 'Exchanges remembered', type: 'number', min: 1, max: 20, default: 6 },
            { key: 'memory_ttl_minutes', label: 'Forget after (minutes)', type: 'number', min: 5, max: 1440, default: 60 },
        ],
    },

    modmail: {
        label: 'Modmail',
        category: 'Server Tools',
        icon: 'fa-envelope-open-text',
        colour: 'red',
        blurb: 'Members DM the bot to open a private staff thread',
        commands: [],
        storage: { kind: 'table', table: 'modmail_config', key: 'guild_id' },
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: 0 },
            { key: 'category_id', label: 'Thread category', type: 'channel', channelKind: 'category', hint: 'New modmail channels are created in this category.' },
            { key: 'log_channel_id', label: 'Log channel', type: 'channel', channelKind: 'text', hint: 'Opened and closed threads are logged here.' },
            { key: 'staff_role_id', label: 'Staff role', type: 'role', hint: 'Can see and answer modmail channels.' },
            { key: 'anonymous_replies', label: 'Anonymous staff replies', type: 'toggle', default: 0,
                hint: 'Members see "<server> Staff" instead of the name of whoever answered.' },
            // Both go into an embed description (core/modmail-manager.js); the placeholders are its defaults.
            { key: 'greeting_message', label: 'Greeting', type: 'message', preview: 'embed', maxLength: 2000,
              placeholder: 'Thank you for contacting the staff team. Please describe your issue.',
              hint: 'Sent to the member when they open a thread.' },
            { key: 'close_message', label: 'Closing message', type: 'message', preview: 'embed', maxLength: 2000,
              placeholder: 'This modmail thread has been closed. Thank you for contacting us.',
              hint: 'Sent to the member when staff close the thread.' },
        ],
    },

    'sticky-roles': {
        label: 'Sticky Roles',
        category: 'Moderation & Security',
        icon: 'fa-thumbtack',
        colour: 'blue',
        blurb: 'Members who leave and rejoin get their roles back',
        commands: [],
        // The switch already lived on `guilds`; migration 281 added the other two columns beside it.
        storage: { kind: 'table', table: 'guilds', key: 'guild_id' },
        note: 'Never given back: @everyone, roles managed by an integration (boosts, bots) and roles at or above the bot\'s highest role. Somebody who was kicked or banned does not get roles with staff permissions back either. Each restore is logged under "Sticky role updates" on the Logging page.',
        fields: [
            { key: 'sticky_roles_enabled', label: 'Give roles back on rejoin', type: 'toggle', default: 0 },
            { key: 'sticky_roles_retention_days', label: 'Remember roles for (days)', type: 'number', min: 1, max: 365, default: 30,
                hint: 'Someone who stays away longer than this rejoins with no saved roles.' },
            { key: 'sticky_roles_exclude', label: 'Never give back these roles', type: 'roles',
                hint: 'For example a "new member" role, or staff roles you would rather give back by hand.' },
        ],
    },

    cah: {
        label: 'Cards Against Humanity',
        category: 'Economy & Games',
        icon: 'fa-clone',
        colour: 'yellow',
        blurb: 'Game defaults and content rules',
        commands: ['/cah'],
        storage: { kind: 'table', table: 'cah_guild_config', key: 'guild_id' },
        fields: [
            // Defaults and ranges are core/cah-manager.js getGuildConfig/DEFAULT_SETTINGS and the /cah start
            // and /cah config set options (the same as the website's CAH settings page, dashboard/routes/cah.js).
            { key: 'nsfw_allowed', label: 'Allow NSFW cards', type: 'toggle', default: 0,
              hint: 'Lets a host include NSFW decks when they start a game. Off by default.' },
            { key: 'blank_cards_allowed', label: 'Allow blank cards', type: 'toggle', default: 1,
              hint: 'Write-your-own cards a host can mix into the deck.' },
            { key: 'max_blank_cards', label: 'Blank cards per game', type: 'number', min: 0, max: 50, default: 5,
              hint: 'The most blank cards a host may add to one game.' },
            { key: 'allow_public_imports', label: 'Members can import CrCast decks', type: 'toggle', default: 1,
              hint: 'With /cah decks add. Members with Manage Server can always import.' },
            { key: 'default_points', label: 'Points to win', type: 'number', min: 3, max: 30, default: 7,
              hint: 'Used by /cah start when the host does not set it.' },
            { key: 'default_max_rounds', label: 'Maximum rounds', type: 'number', min: 3, max: 50, default: 20,
              hint: 'After this many rounds the highest score wins. Used by /cah start when the host does not set it.' },
            { key: 'default_timeout_secs', label: 'Turn timer (seconds)', type: 'number', min: 30, max: 600, default: 90,
              hint: 'How long players have each round while the turn timer is on. Used by /cah start when the host does not set it.' },
        ],
    },

    fourthwall: {
        label: 'Fourthwall Shop',
        category: 'Streaming & Content',
        icon: 'fa-store',
        colour: 'green',
        blurb: 'Order and shop notifications',
        commands: ['/fourthwall'],
        // Has its own page (partials/manage/fourthwall.ejs), which saves what all of a server's own shops share here.
        storage: { kind: 'table', table: 'fourthwall_guild_config', key: 'guild_id' },
        fields: [
            { key: 'default_channel_id', label: 'Default channel', type: 'channel', channelKind: 'text' },
            { key: 'show_customer_names', label: 'Show customer names', type: 'toggle', default: 0 },
            { key: 'show_amounts', label: 'Show amounts', type: 'toggle', default: 1 },
            { key: 'embed_color', label: 'Colour', type: 'color' },
        ],
    },

    'ai-dj': {
        label: 'AI DJ',
        category: 'Community',
        icon: 'fa-headphones',
        colour: 'purple',
        blurb: 'AI-curated music with a voice DJ between tracks',
        // Presets, what it never plays and favourites: partials/manage/_dj-library.ejs, included on this page.
        commands: ['/music dj'],
        storage: { kind: 'table', table: 'ai_dj_config', key: 'guild_id' },
        fields: [
            { key: 'enabled', label: 'AI DJ', type: 'toggle', default: 0,
              hint: 'The same switch as the AI DJ switch on the Music page. Music must be on too, and the DJ role and music channels set there apply to /music dj.' },
            { key: 'voice_channel_id', label: 'Voice channel', type: 'channel', channelKind: 'voice', hint: 'Used when the person starting the DJ is not in a voice channel.' },
            { key: 'mood', label: 'Mood', type: 'text', maxLength: 50, placeholder: 'chill', hint: 'Such as chill, hype or focus.' },
            { key: 'activity_type', label: 'Activity', type: 'text', maxLength: 50, placeholder: 'gaming', hint: 'Such as gaming, studying or a party.' },
            { key: 'genres', list: true, label: 'Genres', type: 'text', hint: 'Comma-separated.' },
            { key: 'artists', list: true, label: 'Seed artists', type: 'text', hint: 'Comma-separated.' },
            { key: 'songs', list: true, label: 'Seed songs', type: 'text', hint: 'Comma-separated.' },
            { key: 'year_range_start', label: 'Earliest year', type: 'number', min: 1900, max: 2100 },
            { key: 'year_range_end', label: 'Latest year', type: 'number', min: 1900, max: 2100 },
            { key: 'ai_prompt', label: 'Extra instructions for the DJ', type: 'multiline' },
            { key: 'randomness_level', label: 'Randomness', type: 'number', min: 0, max: 10, default: 5,
              hint: '0 sticks closely to the seeds above; 10 strays furthest from them.' },
            { key: 'volume', label: 'Volume (%)', type: 'number', min: 1, max: 100, default: 50 },
            { key: 'filter_explicit', label: 'Skip explicit tracks', type: 'toggle', default: 0, hint: 'The DJ is asked for clean songs only; tracks are not checked one by one.' },
            { key: 'announce_songs', label: 'Announce each track', type: 'toggle', default: 1, hint: 'Posts one line for each song the AI DJ plays.' },
            { key: 'announcement_channel_id', label: 'Announcement channel', type: 'channel', channelKind: 'text',
              showIf: { announce_songs: true }, hint: 'Where each track is announced. Leave empty to post in the channel /music dj was used in.' },
        ],
    },

    'voice-recording': {
        label: 'Voice recording', category: 'Community', icon: 'fa-microphone', colour: 'red',
        blurb: 'Staff record their voice channel with /music record; everyone in it is told',
        commands: ['/music record', '/music settings recording'],
        storage: { kind: 'table', table: 'record_config', key: 'guild_id' },
        fields: [
            { key: 'is_enabled', label: 'Allow voice recording', type: 'toggle', default: 0 },
            { key: 'allowed_role_ids', label: 'Roles that may record', type: 'roles', hint: 'Members with Manage Server can always record.' },
            { key: 'output_channel_id', label: 'Post recordings to', type: 'channel', channelKind: 'text', hint: 'Leave empty to post in the channel the recording was started from.' },
            { key: 'max_minutes', label: 'Longest recording (minutes)', type: 'number', min: 1, max: 120, default: 30, hint: `Also cut to fit Discord's upload limit, about ${maxMinutesForLimit(uploadLimit())} minutes without server boosts.` },
        ],
    },

    'automod-spam': {
        label: 'Spam limits',
        category: 'Moderation & Security',
        icon: 'fa-gauge-high',
        colour: 'red',
        blurb: 'Message rate, mention, emoji and repeat-character limits',
        // No command: /protection spam sets up the adaptive spam check on the Raid lockdown page, not these limits.
        commands: [],
        note: 'Administrators, the server owner, and the roles and channels any AutoMod rule ignores are never checked. Sending the same message more than 3 times within the time window also counts as spam.',
        storage: { kind: 'table', table: 'automod_spam_config', key: 'guild_id' },
        fields: [
            { key: 'enabled', label: 'Spam limits', type: 'toggle', default: 0,
              hint: 'Check every message against the limits below.' },
            { key: 'max_messages', label: 'Most messages in the time window', type: 'number', min: 1, max: 100, default: 5,
              hint: 'Sending more than this within the window below counts as spam.' },
            { key: 'time_window', label: 'Time window (seconds)', type: 'number', min: 1, max: 600, default: 10 },
            { key: 'max_mentions', label: 'Most mentions in one message', type: 'number', min: 1, max: 100, default: 5,
              hint: 'Mentions of members. Role, @everyone and @here mentions are not counted.' },
            { key: 'max_emojis', label: 'Most emoji in a row', type: 'number', min: 1, max: 200, default: 15,
              hint: 'A longer run of emoji, or a message that is mostly emoji, counts as spam. Emoji spread through a message do not.' },
            { key: 'max_repeated_chars', label: 'Most repeats of one character', type: 'number', min: 2, max: 200, default: 10,
              hint: 'For example "aaaaaaaaaaaa" or "!!!!!!!!!!!!".' },
            { key: 'action', label: 'What happens', type: 'select', default: 'warn',
              hint: 'The message is always deleted. Warn posts a short notice in the channel for 5 seconds and is not recorded as a warning. A timeout lasts 10 minutes.',
              options: [{ value: 'warn', label: 'Delete and warn' }, { value: 'mute', label: 'Delete and time out' }, { value: 'kick', label: 'Delete and kick' }] },
        ],
    },

    // Invite creation rules. Read on every new invite by events/inviteCreate.js; no command.
    // staff_only is not read by anything and verified_role_id is only a fallback for rows whose
    // allowed_roles is NULL (saving here always writes allowed_roles), so neither is shown.
    'invite-policy': {
        label: 'Invite link rules',
        category: 'Moderation & Security',
        icon: 'fa-envelope-open-text',
        colour: 'red',
        blurb: 'Only allow single-use invite links that expire',
        commands: [],
        note: 'Checked each time someone creates an invite. Single-use invites that expire within the limit are kept. Any other invite is deleted: staff (Manage Server, Manage Messages or Administrator) and the roles below get a single-use replacement by DM, and everyone else gets a DM saying why. Invites made by bots are deleted with no DM. Invites made before this was switched on are not checked.',
        storage: { kind: 'table', table: 'invite_policy', key: 'guild_id' },
        fields: [
            { key: 'single_use_only', label: 'Enforce single-use invites', type: 'toggle', default: 0,
              hint: 'Off: invites are only logged.' },
            { key: 'max_age_seconds', label: 'Longest an invite may last', type: 'select', default: '604800',
              hint: 'Invites set to last longer, or to never expire, count as breaking the rule. Also the expiry given to replacement invites.',
              options: [
                  { value: '1800', label: '30 minutes' },
                  { value: '3600', label: '1 hour' },
                  { value: '21600', label: '6 hours' },
                  { value: '43200', label: '12 hours' },
                  { value: '86400', label: '1 day' },
                  { value: '604800', label: '7 days' },
              ] },
            { key: 'allowed_roles', label: 'Roles that get a replacement', type: 'roles',
              hint: 'Members with any of these roles get a replacement link by DM when their invite breaks the rule. Staff always do. Leave empty for staff only.' },
        ],
    },

    // Deleted-image evidence (migration 285). Read directly by core/evidence-capture.js.
    'message-evidence': {
        label: 'Deleted-image evidence',
        category: 'Analytics & Logging',
        icon: 'fa-images',
        colour: 'red',
        blurb: 'Images from deleted messages, re-posted where staff can see them',
        commands: [],
        note: 'When a message with images is deleted, the images are re-uploaded to the evidence channel and linked from the message-delete log, so the evidence survives Discord removing the originals. To make that possible, images are copied privately when posted and kept for up to 72 hours unless the message is deleted. Members who used /privacy opt-out are never captured. Needs either an evidence channel below or message-delete logging set up on the Logging page.',
        storage: { kind: 'table', table: 'logging_config', key: 'guild_id' },
        fields: [
            { key: 'evidence_capture_enabled', label: 'Keep images from deleted messages', type: 'toggle', default: 0,
              hint: 'Members who used /privacy opt-out are never copied.' },
            { key: 'evidence_channel_id', label: 'Evidence channel', type: 'channel', channelKind: 'text',
              hint: 'A staff-only channel. Leave empty to post evidence in the message-delete log channel.' },
            { key: 'evidence_max_mb', label: 'Largest image to keep (MB)', type: 'number', min: 1, max: 25, default: 8,
              hint: `Larger images are listed in the log but not copied. Discord takes files up to ${uploadSize()}, more in a server with boost level 2 or 3.` },
        ],
    },

    // Per-server log retention (migration 288). Enforced nightly by jobs/retention-sweeper.js.
    'log-retention': {
        label: 'Log retention',
        category: 'Analytics & Logging',
        icon: 'fa-clock-rotate-left',
        colour: 'teal',
        blurb: 'Bot-wide: cached messages have no time limit, moderation logs 365 days',
        commands: [],
        note: 'Cached message copies have no bot-wide time limit (a copy and its earlier edit versions stay while the message exists, and a deleted message keeps its copy as the record of the deletion; everything is removed 7 days after CertiFried leaves the server); moderation/audit logs are deleted after 365 days. Set a shorter window here and the nightly clean-up removes this server\'s older rows. A value at or above a bot-wide limit changes nothing; leave a field empty to use the bot-wide rule. Deleted rows cannot be recovered.',
        storage: { kind: 'table', table: 'log_retention_policy', key: 'guild_id' },
        fields: [
            { key: 'message_logs_days', label: 'Keep cached messages for (days)', type: 'number', min: 1, max: 365,
              hint: 'The copies used to show deleted and edited message content and images in your logs. Leave empty to keep them with no time limit.' },
            { key: 'audit_logs_days', label: 'Keep moderation and audit logs for (days)', type: 'number', min: 1, max: 365,
              hint: 'Moderation actions and server audit entries the bot recorded. Leave empty for 365 days.' },
        ],
    },

    'automod-heat': {
        label: 'AutoMod heat',
        category: 'Moderation & Security',
        icon: 'fa-temperature-arrow-up',
        colour: 'red',
        blurb: 'Accumulating infraction score that decays over time',
        commands: [],
        note: 'AutoMod rules set to Delete, Warn or Mute add heat instead of acting straight away: the message stays up until a step below is reached. When a member\'s heat reaches a step, that action is taken. For members who keep getting warned, there are also the escalation rules on the Moderation page. Kick and Ban rules always act at once, and Message spam rules are not affected. With no steps, heat builds up but nothing happens.',
        storage: { kind: 'table', table: 'automod_heat_config', key: 'guild_id' },
        fields: [
            { key: 'is_enabled', label: 'Heat scoring', type: 'toggle', default: 0 },
            { key: 'decay_minutes', label: 'A violation counts for (minutes)', type: 'number', min: 1, max: 10080, default: 60,
              hint: 'After this long a violation no longer adds to the member\'s heat.' },
            { key: 'heat_values', label: 'Heat per violation', type: 'numbers', items: HEAT_ITEMS, default: '{"banned_word":20,"invite":25,"mention":15,"caps":5}',
              hint: 'How much heat one violation adds. A box left empty adds 1.' },
            { key: 'action_thresholds', label: 'What happens at how much heat', type: 'steps', actions: HEAT_ACTIONS, maxMinutes: MAX_TIMEOUT_MINUTES,
              default: '[{"type":"warn","threshold":25}]',
              hint: 'When a member has reached more than one step, the highest one is taken. A timeout is 28 days at most.' },
            { key: 'carry_on', label: 'Heat carries on after a step', type: 'toggle', default: 0,
              hint: 'Off: after a step the heat starts again at zero. Somebody who goes on gets the lowest step again, and a step far above it is never reached. On: the heat stays until the violations have run out. Somebody who goes on gets the next step, up to a kick or a ban; between two steps only their message is deleted.' },
        ],
    },

    cinema: {
        label: 'Cinema',
        category: 'Community',
        icon: 'fa-clapperboard',
        colour: 'blue',
        blurb: 'Shared movie playback in a voice channel',
        commands: ['/watch'],
        note: 'What a server plays is that server\'s responsibility: show only films and shows you have the right to show to the people in your server. Watch Together streams from the CertiFried film library through certifriedmultitool.com, a few films at a time across all servers. See the Watch Together guide in the docs.',
        // The one page for /movie and /watch since 2026-12-29: the Watch party page (its host role, a second switch and a second
        // default channel) was folded into it (migration 585, which moved what servers had saved there).
        storage: { kind: 'table', table: 'cinema_config', key: 'guild_id' },
        fields: [
            { key: 'enabled', label: 'Cinema', type: 'toggle', default: 0, hint: 'Members can use /watch (also typed as /movie). While it is off nothing can be played.' },
            { key: 'host_role_id', label: 'Only this role can start a film', type: 'role', hint: 'Leave empty for everyone. Members with Manage Server can always start one.' },
            { key: 'control_role_id', label: 'Playback control role', type: 'role', hint: 'Can control any film playing, not only one they started.' },
            { key: 'default_vc_id', label: 'Default voice channel', type: 'channel', channelKind: 'voice', hint: 'Watch Together opens in the voice channel a member is in. Someone who starts a film without being in one is told to join this channel.' },
            // Discord Activities (docs/activities.md, migration 467). The 'How films play' choice (watch_mode) is gone: the
            // Go Live player was retired on 2026-11-20 and every server uses Watch Together.
            { key: 'jellyfin_library_id', label: 'Library', type: 'select', get options() { return jellyfinLibraryOptions(); },
              hint: 'Which library this server watches from. Every video library is the whole collection.' },
        ],
    },

    marketplace: {
        label: 'Marketplace Guards',
        category: 'Economy & Games',
        icon: 'fa-shop',
        colour: 'green',
        blurb: 'Removes posts from new accounts in marketplace channels',
        commands: [],
        note: 'Read by events/marketplaceFilter.js. It checks messages in channels whose name has the word marketplace, market, trading, buy-sell, for-sale, wtb, wts or seed-exchange (a channel called marketing is not one): a post from an account younger than the minimum is deleted and its author is told by DM when they can post. Your mod log or server log gets a note. On until you turn it off.',
        storage: { kind: 'table', table: 'marketplace_settings', key: 'guild_id' },
        fields: [
            { key: 'account_age_filter', label: 'Require a minimum account age', type: 'toggle', default: 1 },
            { key: 'min_account_age_days', label: 'Minimum account age (days)', type: 'number', min: 0, max: 3650, default: 7,
              hint: '0 lets any account post.' },
            { key: 'trader_role_bypass', label: 'Trusted roles skip the check', type: 'toggle', default: 1,
              hint: 'Members with a role whose name contains trader, trusted, veteran or elite.' },
        ],
    },

    'staff-contact': {
        label: 'Staff contact',
        category: 'Server Tools',
        icon: 'fa-headset',
        colour: 'blue',
        blurb: 'A pinned panel for contacting staff and filing reports',
        commands: [],
        storage: { kind: 'table', table: 'staff_contact_config', key: 'guild_id' },
        fields: [
            { key: 'contact_channel_id', label: 'Contact panel channel', type: 'channel', channelKind: 'text', hint: 'The bot posts and pins the contact panel here when you save.' },
            { key: 'reports_channel_id', label: 'Reports go to', type: 'channel', channelKind: 'text', hint: 'A staff-only channel; each report is posted here.' },
        ],
    },

    'stream-signup': {
        label: 'Streamer sign-up',
        category: 'Streaming & Content',
        icon: 'fa-tower-broadcast',
        colour: 'purple',
        blurb: 'How members get their stream announced: a sign-up channel, or requests that staff answer',
        commands: ['/admin setup-requests'],
        // Read by events/streamSignupTracker.js; the reset pause is jobs/leveling-monthly-reset.js.
        note: 'A member posts a Twitch, Kick, YouTube or TikTok link in the sign-up channel; the bot checks their level, and whose channel it is when that is switched on, and adds them as a streamer announced in the channel below. Other messages in the sign-up channel are deleted. If leveling resets are on, each reset also pauses the signed-up streamers below the level until they reach it again.',
        storage: { kind: 'table', table: 'stream_signup_config', key: 'guild_id' },
        groups: [{ title: 'Sign-up channel' }],
        fields: [
            { key: 'stream_signup_channel_id', group: 'Sign-up channel', label: 'Sign-up channel', type: 'channel',
              hint: 'Members post their stream link here to sign up.' },
            { key: 'stream_announcement_channel_id', group: 'Sign-up channel', label: 'Announce their streams in', type: 'channel', required: true,
              hint: 'Where signed-up streamers are announced when they go live.' },
            { key: 'level_gate', group: 'Sign-up channel', label: 'Minimum level to sign up', type: 'number', min: 0, max: 200, default: 0,
              hint: 'Members below this level are told to keep chatting first. 0 lets anyone sign up.' },
            { key: 'check_owner', group: 'Sign-up channel', label: 'Check whose channel it is', type: 'toggle', default: 1, before: 0,
              hint: 'A channel that is not linked to the member waits until staff approve it, under Waiting for an answer below. Off: every link is taken at once, also one of somebody else.' },
        ],
    },

    // Part of the Streamers page (partials/manage/_stream-roundup.ejs), so no page of its own.
    'stream-roundup': {
        label: 'Monthly round-up',
        onPage: 'streamers',
        category: 'Streaming & Content',
        icon: 'fa-calendar-days',
        colour: 'purple',
        blurb: 'A post on the 1st: who was live for how long, the favourite games and the longest stream',
        commands: ['/socials streamer roundup'],
        storage: { kind: 'managed', feature: 'stream-roundup' },
        fields: [
            { key: 'enabled', label: 'Post it every month', type: 'toggle', default: false },
            { key: 'channel_id', label: 'Post in', type: 'channel', channelKind: 'text' },
            { key: 'hour', label: 'Hour', type: 'number', min: 0, max: 23, default: 12 },
            { key: 'show_viewers', label: 'Viewer numbers', type: 'toggle', default: false },
        ],
    },

    // Part of the Streamer sign-up page (partials/manage/_stream-requests.ejs), so no page of its own.
    'stream-requests': {
        label: 'Stream requests',
        onPage: 'stream-signup',
        category: 'Streaming & Content',
        icon: 'fa-hand',
        colour: 'purple',
        blurb: 'Members ask with a button, staff say yes or no',
        commands: ['/admin setup-requests'],
        storage: { kind: 'managed', feature: 'stream-requests' },
        fields: [
            { key: 'enabled', label: 'Requests', type: 'toggle', default: false },
            { key: 'panel_channel_id', label: 'Button in', type: 'channel', channelKind: 'text' },
            { key: 'requests_channel_id', label: 'Requests go to', type: 'channel', channelKind: 'text' },
            { key: 'announce_channel_id', label: 'Announce them in', type: 'channel', channelKind: 'text' },
            { key: 'approver_roles', label: 'Who else can answer', type: 'roles' },
            { key: 'ping_role_id', label: 'Ping for a new request', type: 'role' },
        ],
    },

    tts: {
        label: 'Text to speech',
        category: 'Community',
        icon: 'fa-comment-dots',
        colour: 'blue',
        blurb: 'Read messages aloud in voice',
        commands: ['/tools tts speak'],
        note: 'Changes apply to /tools tts speak within a minute of saving. A server that never saved this page has text to speech on, with no length limit and no wait.',
        storage: { kind: 'table', table: 'tts_config', key: 'guild_id' },
        fields: [
            // Defaults are what core/tts-config.js uses for a server with no tts_config row.
            { key: 'enabled', label: 'Text to speech', type: 'toggle', default: 1, hint: 'Members can use /tools tts speak.' },
            { key: 'default_voice', label: 'Default voice', type: 'voice', place: 'tts_command',
              hint: 'Used when a member has not picked a voice. Blank uses Ryan (Piper). Kokoro voices sound more natural and take a moment longer to start.' },
            { key: 'max_length', label: 'Maximum characters', type: 'number', min: 0, max: 2000, default: 0, hint: '0 for no limit.' },
            { key: 'cooldown_seconds', label: 'Wait between messages (seconds)', type: 'number', min: 0, max: 600, default: 0, hint: 'Per member. 0 for none.' },
            { key: 'allowed_channels', label: 'Only in these channels', type: 'channels', hint: 'Where the command can be used. Leave empty for anywhere.' },
            { key: 'blocked_channels', label: 'Never in these channels', type: 'channels' },
            { key: 'allowed_roles', label: 'Only for these roles', type: 'roles', hint: 'Leave empty for everyone.' },
            { key: 'blocked_roles', label: 'Never for these roles', type: 'roles' },
        ],
    },

    'voice-reader': {
        label: 'Voice chat reader',
        category: 'Community',
        icon: 'fa-volume-high',
        colour: 'blue',
        blurb: 'Read a text channel aloud in voice',
        commands: ['/setnick', '/voice reader enable', '/voice reader disable', '/voice reader skip', '/voice reader my-voice', '/voice disconnect'],
        note: 'Changes apply within a minute. With no channels listed, each voice channel\'s built-in chat is read into that voice channel. The reader stays quiet while music is playing, and never reads members who used /voice privacy opt-out.',
        storage: { kind: 'table', table: 'voice_reader_config', key: 'guild_id' },
        fields: [
            { key: 'enabled', label: 'Voice chat reader', type: 'toggle', default: 0 },
            { key: 'text_channels', label: 'Channels to read', type: 'channels',
              hint: 'Leave empty to read each voice channel\'s own chat into that voice channel.' },
            { key: 'voice_channel_id', label: 'Voice channel to speak in', type: 'channel', channelKind: 'voice',
              hint: 'Used when "Follow the author" is off, or the author is not in voice.' },
            { key: 'follow_author', label: 'Follow the author', type: 'toggle', default: 1,
              hint: 'Speak in whichever voice channel the author is sitting in.' },
            { key: 'require_in_voice', label: 'Author must be in that voice channel', type: 'toggle', default: 1,
              hint: 'Stops people outside a room from talking into it.' },
            { key: 'voice', label: 'Voice', type: 'voice', place: 'chat_reader', hint: 'Blank uses the Text to speech default. Members can still pick their own with /voice reader my-voice.' },
            { key: 'read_names', label: 'Say who wrote it', type: 'toggle', default: 1 },
            { key: 'chosen_names', label: 'Use the names members choose', type: 'toggle', default: 1,
              hint: 'Members pick how the bot says their name with /setnick. Off: it says the name they have in this server. A name with a filtered word is never said.' },
            { key: 'skip_links', label: 'Say "a link" instead of reading URLs', type: 'toggle', default: 1 },
            { key: 'reactions', label: 'Show what is being read', type: 'toggle', default: 1,
              hint: 'Reacts with 🗣️ while a message is read and 🙊 when it is done. Needs Add Reactions in the channels being read.' },
            { key: 'max_length', label: 'Maximum characters read', type: 'number', min: 40, max: 1000, default: 600,
              hint: 'Longer messages stop at the end of a sentence, never mid-word.' },
            { key: 'allowed_roles', label: 'Only read these roles', type: 'roles', hint: 'Leave empty to read everyone.' },
        ],
    },

    'translation': {
        label: 'Translation',
        category: 'Community',
        icon: 'fa-language',
        colour: 'blue',
        blurb: 'Translate messages and voice captions between your members\' languages',
        commands: ['Right-click a message → Apps → Translate', '/tools translate my-language', '/tools translate opt-out'],
        // Google first, our own translator as the fallback: core/translate/translator.js (prefer: 'google').
        note: 'Text is sent to Google Translate: the words only, not who wrote them, with links, mentions, code and spoilers taken out first. When Google does not answer, CertiFried\'s own translator takes over. Voice audio is never sent, only the text of a translated caption. Members can opt out with /tools translate opt-out.',
        storage: { kind: 'table', table: 'translation_config', key: 'guild_id' },
        fields: [
            { key: 'enabled', label: 'Turn on translation features', type: 'toggle', default: 0,
              hint: 'Right-click Translate works without this.' },
            { key: 'languages', label: 'Languages your members use', type: 'checks',
              options: LANGS.map((code) => ({ value: code, label: LANGUAGE_META[code].label })),
              hint: 'Pick at least two; with fewer, English, German and Spanish are used. Auto-translate replies into at most 5 of these (in the order of this list), and a flag reaction needs a language that has a flag.' },
            { key: 'reactions', label: 'Translate when someone reacts with a flag', type: 'toggle', default: 1 },
            { key: 'reaction_delete_after_min', label: 'Remove flag translations after (minutes)', type: 'number', min: 0, max: 1440, default: 10,
              hint: '0 keeps them.' },
            { key: 'auto_channels', label: 'Translate every message in these channels', type: 'channels' },
            { key: 'voice_captions', label: 'Translate voice captions', type: 'toggle', default: 0,
              hint: 'Needs /voice transcribe. Each caption is translated into at most 5 of the server languages (the first 5 in the list above, the read-aloud language always included). The notice in the voice channel says that the text of the captions goes to Google Translate.' },
            { key: 'voice_speak', label: 'Read translated captions aloud', type: 'toggle', default: 0 },
            { key: 'voice_speak_language', label: 'Language to read aloud in', type: 'select', default: 'en',
              options: voiceLangs().map((code) => ({ value: code, label: LANGUAGE_META[code].label })),
              hint: 'Only languages that have a voice are listed.',
              showIf: { voice_speak: true } },
        ],
    },

    'voice-transcription': {
        label: 'Voice transcription',
        category: 'Community',
        icon: 'fa-closed-captioning',
        colour: 'blue',
        blurb: 'Live captions and transcripts of voice channels',
        commands: ['/voice transcribe start', '/voice transcribe stop', '/voice privacy opt-out'],
        note: 'Speech-to-text runs on this server (Whisper) — audio is never recorded or stored, only the text. Staff start each session by hand; everyone in the channel is notified, and members can opt out with /voice privacy opt-out. When the bot restarts, it posts the transcript so far and starts captions again if they were running and people are still in the channel. When captions are translated too (Translation page), their text goes to Google Translate.',
        storage: { kind: 'table', table: 'voice_transcription_config', key: 'guild_id' },
        fields: [
            { key: 'enabled', label: 'Allow transcription in this server', type: 'toggle', default: 1 },
            { key: 'caption_channel_id', label: 'Live caption channel', type: 'channel', channelKind: 'text',
              hint: 'Leave empty to post captions where the start command was used.' },
            { key: 'live_captions', label: 'Post live captions', type: 'toggle', default: 1 },
            { key: 'caption_style', label: 'Caption style', type: 'select', default: 'webhook',
              options: [
                  { value: 'webhook', label: 'As the speaker — their name and avatar, one message per phrase' },
                  { value: 'compact', label: 'Compact — the bot posts "Name: text" lines in batches' },
              ],
              hint: 'Speaker style needs Manage Webhooks in the caption channel; without it captions fall back to compact.' },
            { key: 'skip_filler', label: 'Leave "mm-hmm", "yeah", "okay" out of live captions', type: 'toggle', default: 1,
              hint: 'They are still kept in the full transcript.' },
            { key: 'post_transcript', label: 'Post the transcript when a session ends', type: 'toggle', default: 1 },
            { key: 'transcript_channel_id', label: 'Transcript channel', type: 'channel', channelKind: 'text',
              showIf: { post_transcript: true }, hint: 'Leave empty to use the caption channel. Once chosen, transcripts go here and nowhere else: if the bot cannot use it, they are kept and you can download or post them on this page.' },
            { key: 'summary', label: 'Write a short summary', type: 'toggle', default: 0,
              hint: 'At most five lines and what was agreed, from the next session on. Only our own language model writes it, no outside service. It follows under the transcript, sometimes hours later, or not at all when the computer with the model is busy. When transcripts are not posted, it is on this page only. People in the channel are told when captions start.' },
            { key: 'model', label: 'Speech model', type: 'select', default: 'fast',
              options: [
                  { value: 'fast', label: 'Fast — captions in about a second' },
                  { value: 'accurate', label: 'Accurate — better with names, a few seconds behind' },
              ] },
            { key: 'starter_role_id', label: 'Role that may start sessions', type: 'role',
              hint: 'Members with Manage Server can always start one.' },
            { key: 'retention_days', label: 'Keep transcripts for (days)', type: 'number', min: 1, max: 365, default: 30 },
        ],
        // The sessions and their transcripts: partials/manage/_voice-transcripts.ejs, included on this page.
    },

    // ── Features that had no config table at all (stored in guild_feature_config) ───────

    // A setting of the Utilities page, which is a page of its own (partials/manage/utilities.ejs).
    utilities: {
        label: 'Utilities',
        category: 'Community',
        icon: 'fa-toolbox',
        colour: 'blue',
        blurb: 'Auto-roles, temporary and locked voice channels, and auto-publish',
        commands: ['/voice'],
        storage: { kind: 'managed', feature: 'utilities' },
        fields: [
            { key: 'room_buttons', label: 'Buttons in the chat of a new voice room', type: 'toggle', default: 1,
              hint: 'One message in every room a member makes, so its owner can rename, limit or lock it.' },
        ],
    },

    // The settings of the Soundboard page, which is a page of its own (partials/manage/soundboard.ejs).
    soundboard: {
        label: 'Soundboard',
        category: 'Community',
        icon: 'fa-volume-high',
        colour: 'cyan',
        blurb: 'Upload clips and play them in voice',
        commands: ['/soundboard'],
        storage: { kind: 'managed', feature: 'soundboard' },
        fields: [
            { key: 'play_role_ids', label: 'Who may play clips', type: 'roles', hint: 'With /soundboard play, /soundboard-play and the panel. Leave empty for everybody.' },
            { key: 'upload_role_ids', label: 'Who may upload clips', type: 'roles', hint: 'With /soundboard upload. Leave empty for everybody.' },
        ],
    },

    grow: {
        label: 'Grow Toolkit',
        category: 'Community',
        icon: 'fa-seedling',
        colour: 'green',
        blurb: 'Calculators, strain database, journals, timers and competitions',
        commands: ['/grow'],
        // guildScoped: the main bot registers /grow only in servers that switch it on (core/guild-scoped-deploy.js).
        optIn: true,
        adultOnly: true,
        note: 'Off until you switch it on. On the main bot, switching it on adds /grow to this server (it is kept out of the App Directory). Custom bots have no /grow slash command: members type it as a message, for example !startgrow.',
        storage: { kind: 'managed', feature: 'grow' },
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: false,
              hint: 'Off by default. Nothing here works in this server until you switch it on.' },
            { key: 'require_age_gate', label: 'Require an 18+ role', type: 'toggle', default: false },
            { key: 'age_role_id', label: '18+ role', type: 'role' },
            { key: 'allowed_channels', label: 'Restrict to channels', type: 'channels', hint: 'Leave empty to allow anywhere.' },
            { key: 'journal_channel_id', label: 'Journal posts channel', type: 'channel', channelKind: 'text',
              hint: 'Updates from public journals (a new journal, daily logs, milestones, the harvest) are copied here. Private journals are never posted.' },
            { key: 'tips_channel_id', label: 'Daily grow tips channel', type: 'channel', channelKind: 'text',
              hint: 'One grow tip is posted here every day at 14:00 UTC. Leave empty for no tips.' },
            { key: 'competition_channel_id', label: 'Competition announcements', type: 'channel', channelKind: 'text',
              hint: 'New competitions and their results are posted here. Leave empty to post where the command is used.' },
            { key: 'reminder_dm', label: 'Send reminders by DM', type: 'toggle', default: true,
              hint: 'On: /grow reminder sends by DM unless the member picks the channel. Off: reminders are posted in the channel they were set in.' },
            { key: 'public_journals_default', label: 'New journals are public by default', type: 'toggle', default: false,
              hint: 'Members can still change each journal with /grow journal privacy.' },
        ],
    },

    windrose: {
        label: 'Windrose Server',
        category: 'Community',
        icon: 'fa-compass',
        colour: 'orange',
        blurb: 'Status, join info and admin controls for the CertiFried Windrose game server',
        commands: ['/windrose'],
        storage: { kind: 'managed', feature: 'windrose' },
        fields: [
            // Default OFF, unlike most features here. /windrose talks to one
            // specific game server; in every other guild the bot is in, the
            // command is noise at best. A server owner opts in from their
            // feature page rather than discovering it already live.
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: false,
              hint: 'Off by default — this command controls one specific game server.' },
            { key: 'allowed_channels', label: 'Restrict to channels', type: 'channels',
              hint: 'Leave empty to allow anywhere.' },
            { key: 'announce_channel_id', label: 'Announcements channel', type: 'channel',
              hint: 'Where restart warnings and status changes are posted.' },
        ],
    },

    cannabis: {
        label: 'Cannabis Community',
        category: 'Community',
        icon: 'fa-cannabis',
        colour: 'green',
        blurb: 'Smoke circles, tokes, strains, trivia and stats',
        commands: ['/cannabis', '/smokecircle', '/join', '/puff', '/pass', '/cheers', '/endcircle', '/dailyjoint'],
        // guildScoped commands: the main bot registers them only where the switch is on (core/guild-scoped-deploy.js);
        // typed as messages they follow the same rule (H-711).
        optIn: true,
        adultOnly: true,
        note: 'Off until you switch it on. On the main bot, switching it on adds the slash commands /smokecircle, /join, /puff, /pass, /cheers, /endcircle and /dailyjoint to this server (they are kept out of the App Directory). /cannabis is typed as a message, never a slash command. Custom bots have no cannabis slash commands: members type them as messages, for example !puff.',
        storage: { kind: 'managed', feature: 'cannabis' },
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: false,
              hint: 'Off by default. Nothing here works in this server until you switch it on.' },
            { key: 'require_age_gate', label: 'Require an 18+/21+ role', type: 'toggle', default: false },
            { key: 'age_role_id', label: 'Age-verified role', type: 'role' },
            { key: 'allowed_channels', label: 'Restrict to channels', type: 'channels' },
            { key: 'circle_channel_id', label: 'Smoke circle channel', type: 'channel', channelKind: 'text',
              hint: 'Smoke circles can only be started here. Leave empty to allow any channel.' },
            { key: 'circle_max_players', label: 'Maximum people per circle', type: 'number', min: 2, max: 50, default: 20,
              hint: 'Nobody else can join once a circle has this many people.' },
            { key: 'circle_turn_seconds', label: 'Seconds per turn', type: 'number', min: 10, max: 600, default: 120,
              hint: 'If the person holding it does not /puff or /pass in time, it moves to the next person. A whole round with nobody puffing ends the circle.' },
            { key: 'daily_reset_hour', label: 'Daily reset hour (0-23)', type: 'number', min: 0, max: 23, default: 0,
              hint: "When /dailyjoint can be claimed again and toke streak days roll over, in the server's timezone (UTC if none is set)." },
            { key: 'leaderboard_channel_id', label: 'Leaderboard channel', type: 'channel', channelKind: 'text',
              hint: 'One toke leaderboard is kept here and updated every 10 minutes when the standings change.' },
        ],
    },

    fun: {
        label: 'Fun & Party Games',
        category: 'Economy & Games',
        icon: 'fa-face-laugh',
        colour: 'yellow',
        blurb: 'Jokes, memes, insults, facts, tarot, icebreakers and random generators',
        // Only /fun confess is a slash command; the rest are typed as text under their own names
        // (/joke, /meme, /insult, /owoify, /luck: core/command-registration.js TEXT_ALIASES).
        commands: ['/fun', '/owoify', '/luck'],
        storage: { kind: 'managed', feature: 'fun' },
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: true },
            { key: 'allowed_channels', label: 'Restrict to channels', type: 'channels' },
            { key: 'nsfw_allowed', label: 'Allow adult content', type: 'toggle', default: false,
              hint: 'Lets /meme show posts Reddit marks as NSFW, and only in age-restricted channels. Truth or dare and never have I ever have no adult prompts either way.' },
            { key: 'cooldown_seconds', label: 'Cooldown per user (seconds)', type: 'number', min: 0, max: 600, default: 3,
              hint: 'How long a member waits between fun commands (/joke, /meme and the rest). 0 turns it off.' },
            { key: 'disabled_groups', label: 'Disabled sections', type: 'text', maxLength: 200, placeholder: 'astrology, quotes',
              hint: 'Separated by commas. Any of: games, animals, astrology, creative, partygames, quotes, random, icebreakers, jokes. /meme and /creatememe go with creative, /fact and /8ball with random, /wouldyourather with partygames.' },
            // /fun insult (commands/fun/fun-insult-handler.js). Off until a server opts in: a roast
            // command is not something to switch on for a community without asking.
            { key: 'insults_enabled', label: 'Allow /insult', type: 'toggle', default: false,
              hint: "Off by default. Members can roast each other with playful insults; every line is checked against a built-in slur list and this server's automod banned words, and re-rolled if it hits." },
            // Where /fun insult lines come from (core/evil-insults.js for 'evilinsult'). Built-in stays the default.
            { key: 'insult_source', label: 'Insult source', type: 'select', default: 'builtin',
              options: [
                  { value: 'builtin', label: 'Built-in (playful)' },
                  { value: 'evilinsult', label: "Evil Insult (crude, from evilinsult.com's open database)" },
              ],
              hint: "Heads up: the Evil Insult set is crude and includes sexual jokes and swearing. Lines come from our own copy of evilinsult.com's public-domain database (their site is never contacted), do not repeat within this server's last 50, and pass the same slur list and banned-word filter; if several lines in a row are filtered, a built-in line is used instead." },
            { key: 'insult_language', label: 'Evil Insult language', type: 'select', default: 'en',
              options: EVIL_INSULT_LANGUAGES.map(l => ({ value: l.code, label: l.name })),
              hint: 'Default language for Evil Insult lines. Members can pick another with the language option on /insult. The built-in insults are English only.' },
        ],
    },

    wordgames: {
        label: 'Word Games',
        category: 'Economy & Games',
        icon: 'fa-spell-check',
        colour: 'yellow',
        blurb: 'Last Letter, Story Chain, Coordle and Word Seek',
        commands: ['/wordgame'],
        storage: { kind: 'managed', feature: 'wordgames' },
        list: {
            title: 'Channels with a game', editor: 'word-games', folded: true, whenOn: true, noun: ['channel', 'channels'],
            addLabel: 'Add a channel', addSave: 'Start the game', saveLabel: 'Change the game',
            desc: 'A game that has a channel of its own never stops: when one round ends, the next begins.',
            actions: [{ key: 'finish', label: 'Finish the story', ask: ['Finish the story of {name}?', 'Finish it', 'The whole story is posted there, and a new one begins.'] }],
            remove: { ask: ['Switch the game off in {name}?', 'Switch it off', { text: 'A story is posted there in full before it goes.', keep: 'Leave it on', danger: true }] },
            edit: [
                { key: 'channel_id', label: 'Channel', ...POSTS_IN, only: 'add', hint: 'Best an empty one: the bot reads every message there as a move.' },
                { key: 'game_type', label: 'Game', type: 'select', default: 'last_letter', options: choices([
                    ['last_letter', 'Last Letter'], ['one_word_story', 'One Word Story'], ['coordle', 'Coordle'], ['wordseek', 'WordSeek']]),
                  hint: 'Last Letter: each word begins with the last letter of the one before. One Word Story: a story, one word per person. Coordle: guess the five-letter word together. WordSeek: find the words in a grid of letters.' },
            ],
        },
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: true },
            { key: 'announce_channel_id', label: 'Announce results in', type: 'channel', channelKind: 'text',
              hint: 'Each finished game is posted here: a solved or failed Coordle, a completed WordSeek grid, and any game ended with /wordgame ... end or disable.' },
            { key: 'leaderboard_role_id', label: 'Award role to the leader', type: 'role', gives: true,
              hint: "Given to whoever is first on the leaderboard of each word game (one person per game) and moved when first place changes. The role must be below the bot's highest role." },
            { key: 'wordseek_hint_after', label: 'WordSeek: hint after this many wrong guesses', type: 'number', min: 0, max: 100, default: 8,
              hint: 'Counts real words that aren\'t in the grid; resets when a hidden word is found. Hints get stronger each time — first letter, then two letters, then where the word starts. 0 turns hints off.' },
        ],
    },

    fishing: {
        label: 'Fishing',
        category: 'Economy & Games',
        icon: 'fa-fish',
        colour: 'blue',
        blurb: 'Catching, gear, aquarium and tournaments',
        commands: ['/fish'],
        storage: { kind: 'managed', feature: 'fishing' },
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: true },
            { key: 'allowed_channels', label: 'Restrict to channels', type: 'channels' },
            { key: 'tournament_channel_id', label: 'Tournament announcements', type: 'channel', channelKind: 'text', hint: 'Where tournament starts and results are posted. Empty = the channel the tournament is started in.' },
            { key: 'tournament_role_id', label: 'Ping role for tournaments', type: 'role', hint: 'Pinged when a tournament starts.' },
            { key: 'cooldown_seconds', label: 'Seconds between casts', type: 'number', min: 0, max: 600, default: 3,
              hint: 'Per member. A pet that shortens the wait takes its cut off this; never under 0.8 seconds.' },
        ],
        list: {
            title: 'Contests', editor: 'contests', folded: true, whenOn: true, noun: ['contest', 'contests'],
            addLabel: 'Start a contest', addSave: 'Start the contest', saveLabel: 'Save contest',
            desc: 'A race against the clock for everybody who fishes in this server. The best three are paid when it ends.',
            actions: [{ key: 'stop', label: 'Stop', tone: 'danger', ask: ['End the contest now?', 'End the contest', { text: 'The best three so far are paid, and the results are posted.', keep: 'Let it run' }] }],
            remove: { ask: ['Take this contest off the list?', 'Take it off', { text: 'Its scores go with it.', keep: 'Keep it', danger: true }] },
            edit: [
                { key: 'type', label: 'Who wins', type: 'select', only: 'add', default: 'biggest', options: choices([['biggest', 'Whoever lands the biggest fish'], ['most', 'Whoever catches the most fish']]) },
                { key: 'minutes', label: 'How long (minutes)', type: 'number', min: 5, max: 1440, only: 'add', default: 60, required: true },
                { key: 'ends_at', label: 'Ends', type: 'datetime', only: 'edit', required: true, hint: 'Any time in the next 24 hours.' },
                { key: 'prize', label: 'Prize (fishcoins)', type: 'number', min: 0, max: 5000000, default: 10000, hint: 'Shared by the best three: 60, 25 and 15 percent.' },
                { key: 'entry_fee', label: 'Entry fee (fishcoins)', type: 'number', min: 0, max: 100000000, only: 'add', default: 0,
                  hint: '0: free, and every catch in the server counts. With a fee only members who joined count, and the fees go into the prize.' },
                { key: 'channel_id', label: 'Announce it in', ...POSTS_IN, only: 'add', fill: 'tournament_channel_id', hint: 'The results are posted there too.' },
            ],
        },
        note: 'Balances, gear and the bestiary are global per user by design — a catch follows the player across every server. Only the per-server settings above are configurable here.',
    },

    selfcare: {
        label: 'Self-Care',
        category: 'Community',
        icon: 'fa-heart-pulse',
        colour: 'green',
        blurb: 'Habits, challenges, mood tracking, breathing and tasks',
        // Only the mood tracker (/selfcare wellness mood, moodstats) is a slash command; the rest are
        // typed as text: /habit, /challenges, /wellness, /tasks (core/command-registration.js).
        commands: ['/selfcare', '/habit', '/challenges', '/wellness', '/tasks'],
        storage: { kind: 'managed', feature: 'selfcare' },
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: true },
            { key: 'allowed_channels', label: 'Restrict to channels', type: 'channels' },
            { key: 'private_by_default', label: 'Replies are private by default', type: 'toggle', default: true,
              hint: 'On: replies are shown only to the member who used the command. The slash commands (/selfcare wellness mood and moodstats) reply privately; typed commands such as /habit and /tasks send the reply by DM and say so in the channel. Off: progress and streaks are posted in the channel, settings changes stay private.' },
            { key: 'daily_challenge_channel_id', label: 'Daily challenge channel', type: 'channel', channelKind: 'text',
              hint: "Each day at midnight UTC, when new challenges are handed out, a notice with the previous day's top finishers is posted here." },
            { key: 'reminder_dm', label: 'Send habit reminders by DM', type: 'toggle', default: true,
              hint: 'At 20:00 UTC, four hours before the day ends, members get one DM listing habits they kept up this week but have not done today.' },
        ],
    },

    knowledge: {
        label: 'Knowledge and lookups',
        category: 'Server Tools',
        icon: 'fa-book-open',
        colour: 'blue',
        blurb: 'Facts, NASA, dictionary, crypto, GitHub, recipes and jokes',
        // Only /knowledge is gated by this page (COMMAND_FEATURE_MAP). /lookup is /user profile info; /media is not covered.
        commands: ['/knowledge'],
        storage: { kind: 'managed', feature: 'knowledge' },
        fields: [
            { key: 'enabled', label: 'Knowledge and lookups', type: 'toggle', default: true },
            { key: 'allowed_channels', label: 'Only in these channels', type: 'channels', hint: 'Leave empty to allow them anywhere.' },
            { key: 'disabled_groups', label: 'Turned-off sections', type: 'text', maxLength: 200, placeholder: 'urban, crypto',
              hint: 'Separated by commas. Any of: facts, knowledge, nasa, fortune, urban, inspire, jokes, crypto, github, recipe.' },
            { key: 'urban_nsfw', label: 'Allow Urban Dictionary', type: 'toggle', default: false,
              hint: 'Its definitions are often explicit. While off, /knowledge urban is refused.' },
        ],
    },

    deals: {
        label: 'Game Deals',
        category: 'Economy & Games',
        icon: 'fa-tags',
        colour: 'yellow',
        blurb: 'Price lookups, historical lows and giveaway search',
        commands: ['/deals'],
        storage: { kind: 'managed', feature: 'deals' },
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: true },
            { key: 'allowed_channels', label: 'Restrict to channels', type: 'channels' },
            { key: 'region', label: 'Price region', type: 'select', default: 'US',
              options: ['US', 'GB', 'DE', 'CA', 'AU', 'BR', 'JP'].map(v => ({ value: v, label: v })) },
        ],
    },

    arcade: {
        label: 'LFG & Music Quiz',
        category: 'Economy & Games',
        icon: 'fa-users-rectangle',
        colour: 'yellow',
        blurb: 'Looking-for-group posts, the music quiz and trivia hints',
        commands: ['/arcade lfg', '/arcade musicquiz', '/arcade trivia start'],
        storage: { kind: 'managed', feature: 'arcade' },
        fields: [
            { key: 'lfg_enabled', label: 'LFG enabled', type: 'toggle', default: true },
            { key: 'lfg_channel_id', label: 'LFG channel', type: 'channel', channelKind: 'text', hint: 'New LFG posts go here. Empty = the channel the command is used in.' },
            { key: 'lfg_ping_role_id', label: 'Ping role for new LFG posts', type: 'role', hint: 'Pinged once when a post goes up.' },
            { key: 'lfg_expire_hours', label: 'Auto-close LFG posts after (hours)', type: 'number', min: 1, max: 168, default: 12, hint: 'Closed posts stop taking joins and their buttons are switched off.' },
            { key: 'musicquiz_enabled', label: 'Music quiz enabled', type: 'toggle', default: true },
            { key: 'musicquiz_voice', label: 'Music quiz: play the songs in voice', type: 'toggle', default: true,
              hint: 'Plays the first 15 seconds of each song in the voice channel of whoever starts the quiz. That takes music switched on in this server and nothing else playing. Otherwise it is a song title quiz: written hints, no music.' },
            { key: 'musicquiz_channel_id', label: 'Music quiz channel', type: 'channel', channelKind: 'text', hint: 'Quizzes run here wherever they are started. Empty = the channel the command is used in.' },
            { key: 'musicquiz_rounds', label: 'Default rounds', type: 'number', min: 1, max: 10, default: 5, hint: 'Used when /arcade musicquiz start is given no number. Up to 10, one song each.' },
            { key: 'trivia_show_blanks', label: 'Trivia: show the answer as blanks', type: 'toggle', default: false,
              hint: 'Adds a hint under each /arcade trivia question: the right answer as underscores, one per letter, with spaces and punctuation left visible (for example _ _ _ _ _   _ _ _). Off by default.' },
        ],
    },

    emojihunt: {
        label: 'Emoji Hunts', category: 'Economy & Games', icon: 'fa-magnifying-glass', colour: 'yellow',
        blurb: 'The bot hides an emoji on recent messages; first to react finds it',
        commands: ['/arcade emojihunt'],
        storage: { kind: 'managed', feature: 'emojihunt' },
        list: {
            title: 'Hunt', editor: 'hunts', folded: true, whenOn: true, noun: ['hunt', 'hunts'],
            addLabel: 'Start a hunt', addSave: 'Start the hunt', empty: 'No hunt has run here yet',
            actions: [
                { key: 'stop', label: 'Stop', tone: 'danger', ask: ['End the hunt now?', 'End the hunt', { text: 'The results are posted.', keep: 'Let it run' }] },
                { key: 'clear', label: 'Clear the emoji', ask: ['Clear the hunt emoji?', 'Clear the emoji', 'It is taken off the messages it was hidden on, and the guesses of members too. Reactions from before the hunt stay.'] },
            ],
            edit: [
                { key: 'channels', label: 'Hide emoji in', type: 'channels', channelKind: 'text', only: 'add', required: true, fill: 'hunt_channels', hint: 'On messages of members there that are recent enough.' },
                { key: 'announce_channel_id', label: 'Announce it in', ...POSTS_IN, only: 'add', fill: 'announce_channel_id' },
                { key: 'emoji', label: 'Emoji', type: 'text', maxLength: 60, only: 'add', fill: 'default_emoji', hint: 'A normal emoji, or one of a server the bot is in.' },
                { key: 'count', label: 'How many', type: 'number', min: 1, max: 25, only: 'add', fill: 'default_count', required: true },
                { key: 'minutes', label: 'How long (minutes)', type: 'number', min: 5, max: 1440, only: 'add', fill: 'default_duration_minutes', required: true },
            ],
        },
        board: { table: 'emoji_hunt_leaderboard', title: 'All-time hunters',
            columns: ['total_points', 'user_id', 'total_finds', 'hunts_completed', 'last_find_at'],
            labels: ['Points', 'Member', 'Finds', 'Hunts', 'Last find'] },
        note: 'Start a hunt below, or let the bot start them. Automatic hunts need a hunt channel or an announcement channel. The bot needs View Channel, Read Message History and Add Reactions there.',
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: true },
            { key: 'hunt_channels', label: 'Hide emoji in', type: 'channels', hint: 'Empty = the channel /arcade emojihunt start is run in.' },
            { key: 'announce_channel_id', label: 'Announce hunts in', type: 'channel' },
            { key: 'found_channel_id', label: 'Post finds in', type: 'channel', channelKind: 'text',
                hint: 'Empty = the channel the hunt was announced in. Finds are never posted where the emoji was hidden.' },
            { key: 'ping_role_id', label: 'Ping role when a hunt starts', type: 'role' },
            { key: 'default_emoji', label: 'Default emoji', type: 'text', default: '🥚' },
            { key: 'default_count', label: 'Emoji per hunt', type: 'number', min: 1, max: 25, default: 5 },
            { key: 'default_duration_minutes', label: 'Hunt length (minutes)', type: 'number', min: 5, max: 1440, default: 30 },
            { key: 'finders_per_emoji', label: 'Finders per emoji', type: 'number', min: 1, max: 10, default: 1 },
            { key: 'points_per_find', label: 'Hunt points per find', type: 'number', min: 0, max: 10000, default: 10 },
            { key: 'coins_per_find', label: 'Coins per find', type: 'number', min: 0, max: 100000, default: 0 },
            { key: 'xp_per_find', label: 'XP per find', type: 'number', min: 0, max: 10000, default: 0 },
            { key: 'max_message_age_minutes', label: 'Only use messages newer than (minutes)', type: 'number', min: 10, max: 10080, default: 1440 },
            { key: 'remove_unfound', label: 'Remove unfound emoji when a hunt ends', type: 'toggle', default: true },
            { key: 'clear_reactions', label: 'Clear all hunt reactions when a hunt ends', type: 'toggle', default: true,
                hint: 'Removes the emoji from every hiding spot and the guesses members added during the hunt. Reactions that were there before the hunt stay. Needs Manage Messages.' },
            { key: 'auto_enabled', label: 'Run hunts automatically', type: 'toggle', default: false },
            { key: 'auto_interval_hours', label: 'Hours between automatic hunts', type: 'number', min: 1, max: 168, default: 24 },
        ],
    },

    communitygoals: {
        label: 'Community Goals', category: 'Community', icon: 'fa-bullseye', colour: 'green',
        blurb: 'Server-wide targets with deadlines, live progress and rewards',
        commands: ['/arcade goals'],
        storage: { kind: 'managed', feature: 'communitygoals' },
        list: {
            title: 'Goals', editor: 'goals', folded: true, whenOn: true, noun: ['goal', 'goals'],
            addLabel: 'Add a goal', addSave: 'Start the goal', saveLabel: 'Save goal',
            actions: [{ key: 'stop', label: 'Stop', tone: 'danger', ask: ['Stop "{name}"?', 'Stop the goal', { text: 'It counts no further, its post says it was cancelled, and nobody is paid.', keep: 'Let it run', danger: true }] }],
            remove: { ask: ['Take "{name}" off the list?', 'Take it off', { keep: 'Keep it', danger: true }] },
            edit: [
                { key: 'title', label: 'Name', type: 'text', maxLength: 100, required: true },
                { key: 'goal_type', label: 'What counts', type: 'select', only: 'add', default: 'messages', options: choices([
                    ['messages', 'Messages sent'], ['voice_minutes', 'Minutes in voice'], ['members', 'Members'], ['boosts', 'Server boosts'], ['custom', 'Something of our own']]),
                  hint: 'Messages and voice count from now on. Members and boosts are the number the server has. Something of your own is moved by hand, here or with /arcade goals add.' },
                { key: 'target_value', label: 'Target', type: 'number', min: 1, max: 2000000000, required: true },
                { key: 'current_value', label: 'Where it stands', type: 'number', min: 0, max: 2000000000, only: 'edit', showIf: { goal_type: 'custom' } },
                { key: 'ends_at', label: 'Deadline', type: 'datetime', hint: 'Empty: it runs until the target is reached.' },
                { key: 'channel_id', label: 'Post it in', ...POSTS_IN, only: 'add', fill: 'announce_channel_id', hint: 'The post shows the progress and is kept up to date.' },
                { key: 'coins', label: 'Coins for everybody who helps', type: 'number', min: 0, max: 1000000 },
                { key: 'xp', label: 'XP for everybody who helps', type: 'number', min: 0, max: 100000 },
                { key: 'role_id', label: 'Role for everybody who helps', type: 'role' },
                { key: 'description', label: 'Details', type: 'multiline', maxLength: 500 },
            ],
        },
        note: 'Progress comes from message and voice activity the bot already records, or from the number of members or boosts. Staff can also type /arcade goals create, list, add and cancel as a message in Discord.',
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: true },
            { key: 'announce_channel_id', label: 'Default progress channel', type: 'channel', channelKind: 'text',
                hint: 'For goals set by typing /arcade goals create without a channel.' },
            { key: 'ping_role_id', label: 'Ping role for new goals', type: 'role', hint: 'Also pinged when a goal reaches a quarter, half or three quarters, and when it is reached.' },
            { key: 'milestone_announcements', label: 'Announce 25/50/75%', type: 'toggle', default: true },
        ],
    },

    loyalty: {
        label: 'Loyalty Points', category: 'Economy & Games', icon: 'fa-gem', colour: 'purple',
        blurb: 'Points for being active every day, spent on roles and rewards',
        commands: ['/level loyalty'],
        storage: { kind: 'managed', feature: 'loyalty' },
        list: {
            title: 'Rewards on offer', editor: 'loyalty', folded: true, noun: ['reward', 'rewards'],
            addLabel: 'Add a reward', addSave: 'Add reward', saveLabel: 'Save reward',
            desc: 'What members can spend their points on, with /level loyalty redeem.',
            remove: { ask: ['Stop offering "{name}"?', 'Stop offering it', 'What members redeemed stays theirs.'] },
            edit: [
                { key: 'name', label: 'Name', type: 'text', maxLength: 100, required: true },
                { key: 'cost', label: 'Cost (points)', type: 'number', min: 1, max: 1000000, required: true },
                { key: 'reward_type', label: 'What it gives', type: 'select', default: 'role', options: choices([
                    ['role', 'A role'], ['coins', 'Coins'], ['xp', 'XP'], ['custom', 'Something staff hand out']]) },
                { key: 'role_id', label: 'Role', type: 'role', required: true, showIf: { reward_type: 'role' } },
                { key: 'amount', label: 'How much', type: 'number', min: 1, max: 1000000, required: true, showIf: { reward_type: ['coins', 'xp'] } },
                { key: 'stock', label: 'How many can be had', type: 'number', min: 0, max: 100000, hint: 'Counts down with every one redeemed. Empty: no limit.' },
                { key: 'description', label: 'Details', type: 'multiline', maxLength: 300, hint: 'Shown in the list of rewards.' },
            ],
        },
        note: 'Points are settled once a day from message and voice activity the bot already tracks (nothing new is recorded).',
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: false },
            { key: 'points_name', label: 'What points are called', type: 'text', default: 'loyalty points', maxLength: 40 },
            { key: 'daily_active_points', label: 'Points for an active day', type: 'number', min: 0, max: 10000, default: 10 },
            { key: 'min_daily_messages', label: 'Messages that make a day active', type: 'number', min: 1, max: 1000, default: 3 },
            { key: 'min_voice_minutes', label: '…or voice minutes', type: 'number', min: 1, max: 1440, default: 15 },
            { key: 'voice_minutes_per_point', label: 'Voice minutes per point (0 = none)', type: 'number', min: 0, max: 1440, default: 10 },
            { key: 'max_voice_points_per_day', label: 'Daily cap on voice points', type: 'number', min: 0, max: 10000, default: 30 },
            { key: 'streak_bonus_per_day', label: 'Streak bonus per day in a row', type: 'number', min: 0, max: 1000, default: 2 },
            { key: 'max_streak_bonus', label: 'Streak bonus cap', type: 'number', min: 0, max: 10000, default: 20 },
            { key: 'redemption_log_channel_id', label: 'Log redemptions in', type: 'channel', hint: 'Needed for custom rewards so staff see them.' },
        ],
    },

    proxy: {
        label: 'Proxy members', category: 'Community', icon: 'fa-people-group', colour: 'purple',
        blurb: 'For plural systems: members post as each person who shares their account, and can show who is fronting',
        commands: ['/proxy member add', '/proxy front switch', '/proxy front show', '/proxy autoproxy', '/proxy whois'],
        storage: { kind: 'managed', feature: 'proxy' },
        list: { table: 'proxy_messages', title: 'Recent proxied messages (kept 90 days)', empty: 'Messages show here once somebody has posted as one of their proxy members.',
            columns: ['created_at', 'member_name', 'user_id', 'channel_id', 'message_id'],
            labels: ['When', 'Posted as', 'Sent by', 'Channel', 'Message'],
            format: { created_at: 'date' } },
        note: 'A member who is a plural system (DID, OSDD and others) adds the people who share their account with /proxy member add, or on certifriedmultitool.com/proxy. A message in a member\'s brackets, such as [hello], is posted again under that member\'s name and picture through a webhook, and the original removed. Members can say who is fronting with /proxy front switch, and anyone can ask with /proxy front show. Moderators can always see the real account: the list below, /proxy whois, or a ❓ reaction. Proxied messages never ping anyone (the original already did). CertiFried needs Manage Webhooks and Manage Messages in a channel to proxy there.',
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: false,
              hint: 'Off by default. Members can set up their system anywhere, but messages are only proxied in this server once this is on.' },
            { key: 'ignored_channels', label: 'Never proxy in these channels', type: 'channels', hint: 'Threads follow their channel. Empty = proxy everywhere.' },
            { key: 'allow_autoproxy', label: 'Allow autoproxy', type: 'toggle', default: true,
              hint: 'Off: only messages typed in a member\'s brackets are proxied here, even for members who set autoproxy.' },
        ],
    },
    'word-alerts': {
        label: 'Word alerts', category: 'Community', icon: 'fa-bell', colour: 'purple',
        blurb: 'Members get a private message when somebody writes a word they follow',
        commands: ['/words add', '/words list', '/words remove'],
        storage: { kind: 'managed', feature: 'word-alerts' },
        note: 'Each member keeps their own list, with /words or on certifriedmultitool.com/settings/tools. Nobody else sees it, staff included. A member only hears about channels they can read at that moment, never about their own messages, and at most once in five minutes for a word in a channel, with one private message a minute at most. It says who wrote the word and where, and links to the message; its text is not copied or stored. Messages of members who opted out of message logging are left out.',
        fields: [
            { key: 'enabled', label: 'Members can follow words', type: 'toggle', default: false,
              hint: 'Off by default. While it is on, this server has the command /words.' },
            { key: 'ignored_channels', label: 'Leave out these channels', type: 'channels',
              hint: 'For channels where people should not expect it, such as support or venting. Threads follow their channel.' },
        ],
    },
    boardgames: {
        label: 'Board Games', category: 'Economy & Games', icon: 'fa-chess-board', colour: 'red',
        blurb: 'Four in a Row, Tic-tac-toe, Memory and Go Fish: members challenge each other or the bot',
        commands: ['/arcade fourinarow', '/arcade tictactoe', '/arcade memory', '/arcade gofish'],
        storage: { kind: 'managed', feature: 'boardgames' },
        list: { table: 'board_game_stats', title: 'Records',
            columns: ['wins', 'user_id', 'game', 'losses', 'draws', 'bot_wins', 'bot_losses', 'solo_games', 'last_played_at'],
            labels: ['Wins', 'Member', 'Game', 'Losses', 'Draws', 'Beat the bot', 'Lost to the bot', 'Solo boards cleared', 'Last played'],
            // Counts are numbers, not Yes/No (the table shows a bare 1/0 as Yes/No).
            format: {
                wins: 'number', losses: 'number', draws: 'number', bot_wins: 'number', bot_losses: 'number', solo_games: 'number',
                last_played_at: 'date', game: { fourinarow: 'Four in a Row', tictactoe: 'Tic-tac-toe', memory: 'Memory', gofish: 'Go Fish' },
            } },
        note: 'Members start a game with /arcade fourinarow play, /arcade tictactoe play, /arcade memory play or /arcade gofish play. Naming an opponent sends them a challenge to accept; leaving it out plays the bot (Easy, Normal or Hard). Memory can also be played solo for the fewest turns. One game at a time per member; games end if the bot restarts.',
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: true },
            { key: 'allowed_channels', label: 'Only in these channels', type: 'channels', hint: 'Empty = any channel.' },
            { key: 'allow_bot_games', label: 'Members can play against the bot', type: 'toggle', default: true },
            { key: 'challenge_timeout_seconds', label: 'Seconds to accept a challenge', type: 'number', min: 15, max: 600, default: 60 },
            { key: 'turn_timeout_seconds', label: 'Seconds per move', type: 'number', min: 30, max: 900, default: 120,
                hint: 'A member who runs out of time loses the game.' },
            { key: 'coins_per_win', label: 'Coins for beating a member', type: 'number', min: 0, max: 100000, default: 0,
                hint: 'Only for a real win: a line, or more Memory pairs or Go Fish books. Games against the bot, give-ups and timeouts pay nothing.' },
            { key: 'xp_per_win', label: 'XP for beating a member', type: 'number', min: 0, max: 10000, default: 0 },
        ],
    },
    tournaments: {
        label: 'Tournaments', category: 'Economy & Games', icon: 'fa-trophy', colour: 'orange',
        blurb: 'Single/double elimination and round-robin brackets with sign-ups',
        commands: ['/tournament'],
        storage: { kind: 'managed', feature: 'tournaments' },
        list: {
            title: 'Tournaments', editor: 'tournaments', folded: true, whenOn: true, noun: ['tournament', 'tournaments'],
            addLabel: 'Add a tournament', addSave: 'Open sign-ups', saveLabel: 'Save tournament',
            actions: [
                { key: 'start', label: 'Start', tone: 'primary', ask: ['Start "{name}"?', 'Start it', 'Sign-ups close and the bracket is posted.'] },
                { key: 'stop', label: 'Stop', tone: 'danger', ask: ['Cancel "{name}"?', 'Cancel it', { text: 'Its channel is told, and it cannot be started again.', keep: 'Let it go on', danger: true }] },
            ],
            remove: { ask: ['Take "{name}" off the list?', 'Take it off', { text: 'Its players and results go with it.', keep: 'Keep it', danger: true }] },
            edit: [
                { key: 'name', label: 'Name', type: 'text', maxLength: 100, required: true },
                { key: 'game', label: 'Game', type: 'text', maxLength: 100 },
                { key: 'format', label: 'Format', type: 'select', only: 'add', default: 'single', options: choices([['single', 'Single elimination'], ['double', 'Double elimination'], ['round_robin', 'Round robin']]) },
                { key: 'max_participants', label: 'Players at most', type: 'number', min: 2, max: 64, default: 16, required: true, hideIf: { status: 'active' }, hint: 'Single elimination takes 64, double 32, round robin 16.' },
                { key: 'start_at', label: 'Starts', type: 'datetime', hideIf: { status: 'active' }, hint: 'Sign-ups close then. With fewer than two players it is cancelled. Empty: it waits until you press Start.' },
                { key: 'seeding', label: 'Who meets whom first', type: 'select', default: 'random', hideIf: { status: 'active' }, options: choices([['random', 'By chance'], ['signup', 'In the order they signed up'], ['manual', 'As staff set it with /tournament seed']]) },
                { key: 'channel_id', label: 'Post it in', ...POSTS_IN, only: 'add', fill: 'default_channel_id', hint: 'Sign-ups, the bracket and the results.' },
                { key: 'prize_coins', label: 'Coins for the winner', type: 'number', min: 0, max: 10000000 },
                { key: 'prize_pool', label: 'Another prize', type: 'text', maxLength: 200, hint: 'Shown on the post. You hand it out yourself.' },
                { key: 'rules', label: 'Rules', type: 'multiline', maxLength: 1000, hint: 'Shown on the post.' },
            ],
        },
        note: 'Players report results and their opponent confirms; a report nobody answers counts by itself. In Discord, staff (Manage Server, Manage Events, the organiser role, or whoever opened it) can type /tournament as a message: setwinner decides a match, disqualify takes a player out, seed sets the order.',
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: true },
            { key: 'default_channel_id', label: 'Default bracket channel', type: 'channel', channelKind: 'text',
                hint: 'For tournaments opened by typing /tournament create without a channel. Empty: the channel it is typed in.' },
            { key: 'organizer_role_id', label: 'Organiser role', type: 'role', hint: 'Can create and run tournaments without Manage Server or Manage Events.' },
            { key: 'ping_role_id', label: 'Ping role when sign-ups open', type: 'role' },
            { key: 'auto_confirm_hours', label: 'Accept unanswered reports after (hours)', type: 'number', min: 1, max: 168, default: 12 },
        ],
    },

    showcase: {
        label: 'Creator Showcase',
        category: 'Streaming & Content',
        icon: 'fa-photo-film',
        colour: 'purple',
        blurb: 'Share music and video as protected, no-download streams',
        commands: ['/creator showcase'],
        storage: { kind: 'managed', feature: 'showcase' },
        list: {
            table: 'showcase_channels',
            title: 'Showcase channels',
            columns: ['channel_id', 'enabled', 'created_at'],
            labels: ['Channel', 'Enabled', 'Added'],
            // Added and switched here as with /creator showcase add and remove (core/showcase-manager.js).
            key: 'channel_id',
            editor: 'showcase',
            addLabel: 'Add a channel',
            edit: [
                { key: 'enabled', label: 'Convert files posted here', type: 'toggle', hint: 'Off: files stay in the channel as they were posted.' },
            ],
        },
        // submitter_role_id and max_upload_mb were listed here but nothing reads them (uploads are
        // capped at 250 MB in core/showcase-manager.js); removed so the page only shows what works.
        note: 'Music and video posted in a channel below is taken down there and comes back as a stream that plays on the site and cannot be downloaded. /creator showcase panel posts an Upload button, so a file is never in Discord at all.',
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: true,
              hint: 'Off stops the /creator showcase commands in this server. Files posted in a channel below are still converted; switch the channel off to stop that.' },
        ],
    },

    colorroles: {
        label: 'Colour Roles & AFK',
        category: 'Community',
        icon: 'fa-palette',
        colour: 'purple',
        blurb: 'Self-service colour roles and AFK status',
        commands: ['/tools colorrole', '/tools afk'],
        storage: { kind: 'managed', feature: 'colorroles' },
        list: {
            table: 'color_roles',
            title: 'Colour roles created',
            columns: ['role_id', 'color_hex', 'created_at'],
            labels: ['Role', 'Colour', 'Created'],
        },
        fields: [
            { key: 'colorrole_enabled', label: 'Let members pick a name colour', type: 'toggle', default: true,
                hint: 'With /tools colorrole set and a hex code. The bot makes or reuses a "Color: #HEX" role.' },
            { key: 'colorrole_min_level', label: 'Level needed to pick a colour', type: 'number', min: 0, max: 200, default: 0,
                hint: '0 lets everyone. Uses levels from the leveling system.' },
            { key: 'colorrole_max_per_guild', label: 'Most colour roles in the server', type: 'number', min: 1, max: 250, default: 50,
                hint: 'Once reached, members can only pick colours that already have a role.' },
            { key: 'afk_enabled', label: 'Let members set an AFK status', type: 'toggle', default: true,
                hint: 'With /tools afk. Anyone who mentions them sees their AFK message.' },
            { key: 'afk_rename', label: 'Add [AFK] to their nickname', type: 'toggle', default: true,
                hint: 'Needs Manage Nicknames. The bot cannot rename the server owner or anyone above its own role.' },
        ],
    },

    bugs: {
        label: 'Bug Reports',
        category: 'Server Tools',
        icon: 'fa-bug',
        colour: 'red',
        blurb: 'Member-submitted bug reports and their triage state',
        commands: ['/utilities bugs', '/engage report bug'],
        storage: { kind: 'managed', feature: 'bugs' },
        list: {
            table: 'bug_reports',
            title: 'Reports',
            columns: ['title', 'username', 'status', 'priority', 'created_at'],
            labels: ['Title', 'Reporter', 'Status', 'Priority', 'Submitted'],
        },
        fields: [
            { key: 'enabled', label: 'Accept bug reports', type: 'toggle', default: true },
            { key: 'report_channel_id', label: 'Post new reports to', type: 'channel', channelKind: 'text', hint: 'Leave empty to keep reports on this page only.' },
            { key: 'triage_role_id', label: 'Role to ping for a new report', type: 'role', hint: 'Leave empty to post without a ping.' },
        ],
    },

    shoutout: {
        label: 'Auto Shoutouts',
        category: 'Streaming & Content',
        icon: 'fa-bullhorn',
        colour: 'blue',
        blurb: 'Automatic shoutouts for streamers and supporters',
        posts: [{ feature: 'shoutout', label: 'When somebody on the list goes live', fields: { message: 'cfk-so-message' } }],
        commands: ['/alerts shoutout'],
        storage: { kind: 'managed', feature: 'shoutout' },
        // channel_id, template and cooldown_hours were listed here but nothing reads them. Shoutouts
        // post in the Community support page's shoutout channel (commands/admin/shoutout.js, monthly
        // rotation in core/community-support-manager.js); the message is set per batch (partials/manage/_shoutouts.ejs).
        note: 'Shoutouts are posted in the shoutout channel set on the Community support page: the top 10 supporters each month, and the streamers you add below for 30 days.',
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: true,
              hint: 'Off stops the /alerts shoutout command in this server.' },
        ],
    },

    rankcard: {
        label: 'Rank Cards',
        category: 'Community',
        icon: 'fa-id-card',
        colour: 'purple',
        blurb: 'Defaults and limits for member rank card customisation',
        commands: ['/rankcard'],
        storage: { kind: 'managed', feature: 'rankcard' },
        fields: [
            { key: 'allow_custom', label: 'Members may customise their card', type: 'toggle', default: true,
              hint: "Off: every card uses the server style. Members' own styles are kept for when you turn it back on." },
            { key: 'allow_uploads', label: 'Allow custom background uploads', type: 'toggle', default: true,
              hint: 'Off: members choose from presets and colours only, and uploaded backgrounds show as the default background.' },
            { key: 'min_level_to_customise', label: 'Minimum level to customise', type: 'number', min: 0, max: 200, default: 0,
              hint: 'Members below this level cannot change their card. 0 lets everyone.' },
            { key: 'default_accent', label: 'Default accent colour', type: 'color',
              hint: 'Progress bar and avatar ring colour on cards that members have not recoloured themselves.' },
        ],
    },

    buymeacoffee: {
        label: 'Buy Me a Coffee',
        category: 'Streaming & Content',
        icon: 'fa-mug-hot',
        colour: 'yellow',
        blurb: 'Supporter announcements for linked creators',
        posts: [{ feature: 'buymeacoffee', label: 'When somebody supports a creator' }],
        commands: ['/creator buymeacoffee'],
        storage: { kind: 'managed', feature: 'buymeacoffee' },
        // One row per creator who announces here. They link their account and choose the channel; whoever manages the
        // server can move the posts, change how they look and switch them off (core/buymeacoffee-manager.js
        // changeAnnounceAsAdmin). No supporter role is given.
        note: 'Each creator links their own Buy Me a Coffee account and chooses a channel in this server. Their new supporters, memberships and extras are posted there.',
        noteLink: { href: '/buymeacoffee', text: 'Your own Buy Me a Coffee page' },
        list: {
            table: 'bmc_announce',
            title: 'Creators who announce here',
            columns: ['user_id', 'channel_id', 'enabled'],
            labels: ['Creator', 'Channel', 'On'],
            key: 'user_id',
            editor: 'buymeacoffee',
            addLabel: 'Announce my supporters',
            noun: ['creator', 'creators'],
            saveLabel: 'Save creator',
            edit: [
                { key: 'enabled', label: 'Post new supporters', type: 'toggle', hint: 'Once off, only the creator can switch it on again.' },
                { key: 'channel_id', label: 'Channel', type: 'channel', channelKind: 'text' },
                { key: 'show_names', label: 'Show supporter names', type: 'toggle', hint: 'Off: every supporter is shown as Anonymous.' },
                { key: 'show_amounts', label: 'Show amounts', type: 'toggle' },
                { key: 'embed_color', label: 'Colour', type: 'color' },
            ],
        },
        fields: [
            { key: 'enabled', label: 'Enabled', type: 'toggle', default: true,
              hint: 'Off: nobody can set up new posts here. Posts that are already set up go on; switch those off in the list below.' },
        ],
    },

    // ── Per-row tables (guild_id is not unique) ─────────────────────────────────────────
    // These cannot use `table` storage: an upsert keyed on guild_id would collapse or
    // duplicate rows. Settings live in guild_feature_config; the rows themselves are shown
    // read-only, since they are created by the commands that own them.

    forums: {
        label: 'Forum channels',
        category: 'Server Tools',
        icon: 'fa-comments',
        colour: 'blue',
        blurb: 'Rules for new posts, for each forum of the server',
        tags: 'forum rules tag required slowmode archive lock reaction posts',
        commands: ['/utilities forum'],
        note: 'The switch below turns every rule off without deleting them.',
        storage: { kind: 'managed', feature: 'forums' },
        list: {
            title: 'Forums with rules', editor: 'forums', folded: true, noun: ['forum', 'forums'], addLabel: 'Add a forum', addSave: 'Add these rules',
            desc: 'Each forum has its own rules. They count for new posts; posts that are there already stay as they are.', empty: 'No forum has rules yet',
            edit: [
                { key: 'forum_channel_id', label: 'Forum', type: 'select', only: 'add', required: true, options: [] },
                { key: 'require_tag', label: 'A post needs a tag', type: 'toggle', default: false, hint: 'On: a post without a tag is deleted, and its author reads why in a private message.' },
                { key: 'default_slowmode', label: 'Slowmode in new posts (seconds)', type: 'number', min: 0, max: 21600, default: 0, hint: '0: none.' },
                { key: 'default_auto_archive', label: 'Archive a quiet post after', type: 'select', default: '0', options: choices([['0', 'As set above for all forums'], ['60', '1 hour'], ['1440', '1 day'], ['4320', '3 days'], ['10080', '1 week']]) },
                { key: 'auto_lock_on_archive', label: 'Lock a post when it is archived', type: 'toggle', fill: 'auto_lock_on_archive' },
                { key: 'default_reaction_emoji', label: 'Reaction the bot adds to every new post', type: 'text', maxLength: 64, hint: 'One emoji, or one of this server as :name:. Empty: none.' },
            ],
            remove: { ask: ['Take away the rules of {name}?', 'Take them away', { text: 'New posts there are left alone from then on.', danger: true }] },
        },
        fields: [
            { key: 'enabled', label: 'Forum rules on', type: 'toggle', default: true,
              hint: 'Off stops every forum rule in this server without deleting them.' },
            { key: 'default_auto_archive_hours', label: 'Archive inactive posts after (hours)', type: 'number', min: 1, max: 168, default: 24,
              hint: 'For the forums on the list that have no archive time of their own. Discord allows 1, 24, 72 or 168 hours; other values are rounded to the nearest.' },
            { key: 'auto_lock_on_archive', label: 'Lock posts when they archive', type: 'toggle', default: false,
              hint: 'What a forum starts with when you add it. After that each forum keeps its own setting.' },
        ],
    },

    webhooks: {
        label: 'Webhooks',
        category: 'Server Tools',
        icon: 'fa-plug',
        colour: 'teal',
        blurb: 'Lets stream alerts post with the streamer\'s name and avatar',
        commands: [],
        note: 'Stream announcements post through a webhook so they carry the streamer’s name and avatar. Turning creation off makes them post as the bot instead — useful if a channel is at Discord’s 15-webhook-per-channel limit.',
        storage: { kind: 'managed', feature: 'webhooks' },
        list: {
            table: 'webhook_config',
            title: 'Registered webhooks',
            columns: ['webhook_name', 'channel_id', 'webhook_type', 'active', 'last_used'],
            labels: ['Name', 'Channel', 'Type', 'Active', 'Last used'],
        },
        fields: [
            { key: 'allow_creation', label: 'Allow the bot to create webhooks', type: 'toggle', default: true,
              hint: 'Off: posts that would use a new webhook go out as the bot instead. Webhooks already made keep working.' },
        ],
    },

    'context-menus': {
        label: 'Context Menus',
        category: 'Core',
        icon: 'fa-square-caret-down',
        colour: 'purple',
        blurb: 'Right-click actions on users and messages',
        tags: 'right click apps highlight message highlights channel report',
        commands: [],
        note: 'These appear under Apps when you right-click a member or a message: User Info, Report Message, Report DM spam, Forward Message, Highlight Message and Reroll Giveaway. The switch below turns all of them on or off in this server. Each menu below can also be turned off on its own, or limited to some roles.',
        storage: { kind: 'managed', feature: 'context-menus' },
        list: {
            table: 'context_menu_config',
            title: 'Menus',
            columns: ['menu_name', 'menu_type', 'enabled'],
            labels: ['Name', 'Target', 'Enabled'],
            // H-703: each menu is edited in place. core/context-menu-config.js updateMenu() writes the row
            // checkAccess reads and clears its cache. Rows are keyed by menu name and created when the page
            // opens, so there is nothing to add.
            key: 'menu_name',
            editor: 'context-menus',
            canAdd: false,
            noun: ['menu', 'menus'],
            saveLabel: 'Save menu',
            meta: { key: 'menu_type', labels: { user: 'On a member', message: 'On a message' } },
            edit: [
                { key: 'enabled', label: 'On', type: 'toggle', hint: 'Off: this menu answers "turned off in this server".' },
                { key: 'permission_roles', label: 'Only these roles', type: 'roles', hint: 'Leave empty for anyone who can use the menu.' },
            ],
        },
        fields: [
            { key: 'enabled', label: 'Right-click actions', type: 'toggle', default: true,
              hint: 'Off: every menu answers "turned off in this server".' },
        ],
    },

    // Part of the Context Menus page (partials/manage/_highlights.ejs), so no page of its own.
    highlights: {
        label: 'Highlighted messages',
        onPage: 'context-menus',
        category: 'Core',
        icon: 'fa-highlighter',
        colour: 'purple',
        blurb: 'The channel that gets a copy of the messages staff pick',
        commands: ['/moderation highlight'],
        storage: { kind: 'table', table: 'guild_settings', key: 'guild_id', only: ['highlight_channel_id'] },
        fields: [{ key: 'highlight_channel_id', label: 'Highlights go to', type: 'channel', channelKind: 'text', posts: true }],
    },

    'event-reminders': {
        label: 'Event sign-ups and reminders',
        category: 'Automation & Scheduling',
        icon: 'fa-calendar-check',
        colour: 'purple',
        blurb: 'Cards people sign up on, with seats and a waiting list, polls that find a date, a calendar link, and reminders for Discord\'s own server events',
        posts: [{ feature: 'event-start', label: 'The post when an event starts' }, { feature: 'event-reminder', label: 'The reminder members get', dm: true }],
        tags: 'rsvp attend attendance party raid game night movie night meetup find a date poll availability calendar ics google outlook',
        commands: ['/schedule signup', '/schedule discord'],
        storage: { kind: 'managed', feature: 'event-reminders' },
        groups: [{ title: 'Discord server events', desc: 'For events made in Discord itself, which members follow with its Interested button.' }],
        list: {
            title: 'Repeating Discord server events', editor: 'repeating-events', folded: true, noun: ['event', 'events'],
            desc: 'The bot makes the next event in Discord when one is over.', empty: 'No event repeats yet',
            addLabel: 'Add a repeating event', addSave: 'Make the first one',
            actions: [
                { key: 'pause', label: 'Pause', ask: ['Pause {name}?', 'Pause it', 'No new event is made until you press Resume.'] },
                { key: 'resume', label: 'Resume' },
            ],
            remove: { ask: ['Take {name} off the list?', 'Take it off', { text: 'The event that is planned in Discord already stays. Delete it there if it should not take place.', keep: 'Keep it', danger: true }] },
            edit: [
                { key: 'name', label: 'Name', type: 'text', only: 'add', maxLength: 100, required: true },
                { key: 'description', label: 'Description', type: 'multiline', only: 'add', maxLength: 1000 },
                { key: 'start_at', label: 'First start', type: 'datetime', only: 'add', required: true },
                { key: 'repeat', label: 'Repeats', type: 'select', only: 'add', default: 'weekly:1', options: choices([['daily:1', 'Every day'], ['weekly:1', 'Every week'], ['weekly:2', 'Every 2 weeks'], ['monthly:1', 'Every month']]) },
                { key: 'timezone', label: 'Timezone', type: 'timezone', only: 'add', required: true, hint: 'It starts at the same time of day there, all year.' },
                { key: 'duration_minutes', label: 'Length (minutes)', type: 'number', only: 'add', min: 15, max: 1440, default: 60, required: true },
                { key: 'place', label: 'Where', type: 'select', only: 'add', default: 'channel', options: choices([['channel', 'In a voice or stage channel'], ['elsewhere', 'Somewhere else']]) },
                { key: 'channel_id', label: 'Channel', type: 'channel', channelKind: 'voice', only: 'add', required: true, showIf: { place: 'channel' } },
                { key: 'location', label: 'Place', type: 'text', only: 'add', maxLength: 100, required: true, showIf: { place: 'elsewhere' }, hint: 'A link or an address.' },
            ],
        },
        fields: [
            { key: 'dm_reminders_enabled', group: 'Discord server events', label: 'DM reminders to members who clicked Interested', type: 'toggle', default: false,
                hint: 'Off by default. Members can opt out with the button on the DM or /schedule discord reminders.' },
            { key: 'reminder_minutes', group: 'Discord server events', label: 'Remind this many minutes before the start', type: 'number', min: 5, max: 1440, default: 30 },
            { key: 'announce_enabled', group: 'Discord server events', label: 'Post in a channel when an event starts', type: 'toggle', default: false },
            { key: 'announce_channel_id', group: 'Discord server events', label: 'Start announcement channel', type: 'channel', channelKind: 'text' },
            { key: 'announce_role_id', group: 'Discord server events', label: 'Role to ping in start announcements', type: 'role', hint: 'Optional.' },
        ],
    },
};

/** Every feature key, for route validation. */
export const FEATURE_KEYS = Object.keys(FEATURE_SPECS);

/**
 * Which feature gates which command, so `events/interactionCreate.js` can enforce the
 * enable/channel/age-gate settings in one place rather than each command remembering to.
 *
 * Keys are either a bare command name (`grow`) or `command:subgroup` (`arcade:lfg`), matching
 * the same key shape the per-guild command-restriction gate already builds a few lines above
 * the check. A command absent from this map is ungated, which is the correct default: only
 * features that actually declare an enable/channel/age setting appear here.
 *
 * Table-backed features are deliberately NOT listed. Their managers already read their own
 * config tables, and adding a second gate here would double-enforce — /imagine, for one,
 * already refuses when `imagine_config.enabled` is 0.
 */
export const COMMAND_FEATURE_MAP = {
    grow: 'grow',
    cannabis: 'cannabis',
    smokecircle: 'cannabis',
    join: 'cannabis',
    puff: 'cannabis',
    pass: 'cannabis',
    endcircle: 'cannabis',
    cheers: 'cannabis',
    dailyjoint: 'cannabis',
    fun: 'fun',
    owoify: 'fun',
    luck: 'fun',
    wordgame: 'wordgames',
    fish: 'fishing',
    selfcare: 'selfcare',
    knowledge: 'knowledge',
    deals: 'deals',
    showcase: 'showcase',
    shoutout: 'shoutout',
    buymeacoffee: 'buymeacoffee',
    // Gated so the command is registered globally but inert until a guild
    // enables it. Without this line the toggle would save and be ignored.
    windrose: 'windrose',
    digimon: 'digimon',
    // null exempts a subcommand from its command's gate: /digimon setup is how an admin turns Digimon on.
    'digimon:setup': null,
    destiny: 'destiny',
    'destiny:unlink': null,   // what somebody said about themselves can be taken back while it is off, too
    // Seeing and removing the words one follows works with the switch off too.
    'words:add': 'word-alerts',
    // Where one feature covers several commands with their own switches, name the switch —
    // `arcade` has no single `enabled` field, so without this the LFG and music-quiz toggles
    // would save but never be enforced.
    'arcade:lfg': { feature: 'arcade', enabledKey: 'lfg_enabled' },
    'arcade:musicquiz': { feature: 'arcade', enabledKey: 'musicquiz_enabled' },
    'arcade:fourinarow': 'boardgames',
    'arcade:tictactoe': 'boardgames',
    'arcade:memory': 'boardgames',
    'arcade:gofish': 'boardgames',
    'tools:colorrole': { feature: 'colorroles', enabledKey: 'colorrole_enabled' },
    'tools:afk': { feature: 'colorroles', enabledKey: 'afk_enabled' },
    'tools:afk-list': { feature: 'colorroles', enabledKey: 'afk_enabled' },
};

/**
 * The feature gating a command path, as `{ feature, enabledKey }`, or null if it is ungated.
 * `enabledKey` defaults to 'enabled'.
 */
export function featureForCommand(commandName, subKey) {
    if (subKey && Object.hasOwn(COMMAND_FEATURE_MAP, subKey) && COMMAND_FEATURE_MAP[subKey] === null) return null;
    const entry = COMMAND_FEATURE_MAP[subKey] ?? COMMAND_FEATURE_MAP[commandName] ?? null;
    if (!entry) return null;
    return typeof entry === 'string'
        ? { feature: entry, enabledKey: 'enabled' }
        : { enabledKey: 'enabled', ...entry };
}

/** Features that are off until the dashboard switch is turned on; a failed read counts as off. */
export const OPT_IN_FEATURES = new Set(
    Object.entries(FEATURE_SPECS).filter(([, s]) => s.optIn === true).map(([k]) => k)
);

/** The opt-in feature ('cannabis' | 'grow') a command name belongs to, or null. */
export function optInFeatureOf(commandName) {
    const gate = featureForCommand(commandName);
    return gate && OPT_IN_FEATURES.has(gate.feature) ? gate.feature : null;
}

/** Features whose commands answer only in channels marked 18+ (`adultOnly`, core/adult-channels.js). */
export const ADULT_FEATURES = new Set(
    Object.entries(FEATURE_SPECS).filter(([, s]) => s.adultOnly === true).map(([k]) => k)
);

/** The 18+ feature ('cannabis' | 'grow') a command name belongs to, or null. */
export function adultFeatureOf(commandName) {
    const gate = featureForCommand(commandName);
    return gate && ADULT_FEATURES.has(gate.feature) ? gate.feature : null;
}

/** Refusal for when the feature gate itself threw: opt-in features fail closed, the rest stay open. */
export function featureGateFailure(gate) {
    return gate?.feature && OPT_IN_FEATURES.has(gate.feature)
        ? 'That command is unavailable right now. Try again in a minute.'
        : null;
}

/**
 * Lists that are a part of a page made by hand (`page`), drawn by the same partial and served by the same API as the generated pages. They are
 * no pages of their own, so they are not among FEATURE_SPECS.
 */
export const PART_SPECS = {
    growtree: {
        label: 'Grow a Tree', page: 'minigames', fields: [],
        list: {
            title: 'Grow a Tree', editor: 'tree', folded: true, noun: ['tree', 'trees'],
            addLabel: 'Plant a tree', addSave: 'Plant the tree', saveLabel: 'Rename', empty: 'No tree yet',
            desc: 'One shared tree per server. Members water it with the button under its message; nobody may water twice in a row.',
            actions: [{ key: 'post', label: 'Post it', fields: [{ key: 'channel_id', label: 'Channel', ...POSTS_IN, hint: 'The tree with its water button. Older posts of it go on working.' }] }],
            remove: { label: 'Chop it down', ask: ['Chop down {name}?', 'Chop it down', { text: 'Everybody\'s waterings go with it, and it cannot be brought back.', keep: 'Let it grow', danger: true }] },
            edit: [
                { key: 'name', label: 'Name', type: 'text', maxLength: 36, required: true, hint: 'Letters, numbers, spaces, - and \'.' },
                { key: 'height', label: 'Height (ft)', type: 'number', min: 3, max: 10000, only: 'add', hint: 'To carry over a tree from another bot. Empty: a sapling of 3 ft.' },
                { key: 'channel_id', label: 'Post it in', ...POSTS_IN, only: 'add' },
            ],
        },
    },
    'rpg-campaigns': {
        label: 'RPG campaigns', page: 'rpg', fields: [],
        list: {
            title: 'Campaigns', editor: 'campaigns', folded: true, noun: ['campaign', 'campaigns'],
            addLabel: 'Add a campaign', addSave: 'Add campaign', saveLabel: 'Save campaign', empty: 'No open campaigns',
            desc: 'Stories of this server, made here or by members with /rpg campaign create. A campaign ends by itself when its last player leaves.',
            actions: [{ key: 'stop', label: 'End', tone: 'danger', ask: ['End "{name}" for everybody in it?', 'End it', { text: 'The story cannot be reopened. Characters keep their level, items and gold.', keep: 'Let it go on' }] }],
            edit: [
                { key: 'name', label: 'Name', type: 'text', maxLength: 100, required: true },
                { key: 'adventure', label: 'Adventure', type: 'select', only: 'add', options: [] },   // from the database (core/page-lists/campaigns.js)
                { key: 'setting', label: 'World', type: 'select', only: 'add', default: 'Forgotten Realms', showIf: { adventure: '' }, options: choices(['Forgotten Realms', 'Eberron', 'Ravenloft', 'Custom'].map((w) => [w, w === 'Custom' ? 'A world of its own' : w])) },
                { key: 'theme', label: 'Theme', type: 'select', default: 'classic fantasy', options: choices([['classic fantasy', 'Classic fantasy'], ['dark fantasy', 'Dark fantasy'], ['heroic epic', 'Heroic epic'], ['mystery', 'Mystery'], ['horror', 'Horror'], ['comedic', 'Comedy']]) },
                { key: 'difficulty', label: 'Difficulty', type: 'select', default: 'normal', options: choices([['easy', 'Easy'], ['normal', 'Normal'], ['hard', 'Hard'], ['deadly', 'Deadly']]) },
                { key: 'ai_personality', label: 'How the story is told', type: 'select', default: 'classic', options: choices([['classic', 'Classic: vivid and fair'], ['gritty', 'Gritty: dark, with consequences'], ['comedic', 'Funny: light and silly'], ['horror', 'Scary: slow dread'], ['heroic', 'Heroic: legends and great deeds']]) },
                { key: 'max_players', label: 'Players at most', type: 'number', min: 1, max: 100, default: 4, required: true },
            ],
        },
    },
};

export function getSpec(key) {
    return FEATURE_SPECS[key] ?? PART_SPECS[key] ?? null;
}

/** Field defaults as a plain object, used when a guild has no row yet. */
export function defaultsFor(key) {
    const spec = getSpec(key);
    if (!spec) return {};
    const out = {};
    for (const f of spec.fields) {
        if (f.default !== undefined) out[f.key] = f.default;
    }
    return out;
}

export default FEATURE_SPECS;
