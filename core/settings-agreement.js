/**
 * Settings that only work together: a feature switched on with nowhere to post, or a part saved while the
 * switch it depends on is off. Each finding is a perm-drift "setup" need (core/perm-drift.js collectNeeds), so it
 * shows in the overview's "Features toggled on that currently do not work as intended" banner with a link to the page that
 * fixes it. Never announced in the server.
 *
 * A switch that is on while nothing is chosen for it is a row of NOTHING_CHOSEN in core/page-needs.js, which its page shows too.
 *
 * agreementNeeds(state) is pure (tests/settings-agreement.test.js); loadAgreementState(guildId, rows) reads it.
 * Where a save or command could be told at the time, it is (the source fix); these catch rows saved before that.
 */
import { standInChannelIds } from './protection-alert.js';
import { waitingGuesses } from './twitch-role-sync.js';
import { adultChannelNeed, adultChannelState } from './adult-channel-notice.js';
import { ADULT_FEATURES } from './feature-config-spec.js';

const on = (v) => v === 1 || v === true || v === '1';
const num = (v) => Number(v) || 0;

/**
 * @param {object} s  loadAgreementState() output
 * @returns {{ kind: 'setup', key: string, feature: string, text: string, fix: string, page: string }[]}
 */
export function agreementNeeds(s) {
    const out = [];
    const add = (key, feature, page, text, fix) => out.push({ kind: 'setup', key: `setup:${key}`, feature, page, text, fix });
    const levelingOn = !!s.levelingOn;

    // Level gates nobody can pass: with leveling off no one earns XP, so a new member never reaches the level.
    if (!levelingOn) {
        const gates = [];
        if (num(s.signupLevelGate) > 0) gates.push({ what: `stream sign-ups need level ${num(s.signupLevelGate)}`, page: 'stream-signup' });
        if (s.selfPromo && on(s.selfPromo.enabled) && on(s.selfPromo.announce_gate_enabled) && num(s.selfPromo.announce_min_level) > 0) {
            gates.push({ what: `posting in the self-promo announcement channel needs level ${num(s.selfPromo.announce_min_level)}`, page: 'self-promo' });
        }
        if (num(s.postRuleLevelChannels) > 0) gates.push({ what: `${num(s.postRuleLevelChannels)} channel post rule${num(s.postRuleLevelChannels) === 1 ? '' : 's'} need a level`, page: 'channel-post-rules' });
        if (num(s.reactionRoleLevelRoles) > 0) gates.push({ what: `${num(s.reactionRoleLevelRoles)} reaction role${num(s.reactionRoleLevelRoles) === 1 ? '' : 's'} need a level`, page: 'reaction-roles' });
        for (const g of gates) {
            add(`level-gate:${g.page}`, 'Leveling', g.page,
                `Leveling is off, but ${g.what}. Nobody earns XP while leveling is off, so new members can never reach it.`,
                'Turn leveling on, or set the level to 0 on that page.');
        }
    }

    if (s.welcome) {
        const w = s.welcome;
        if (w.auto_role_id && s.autorolesOn) {
            add('welcome:legacy-autorole', 'Auto roles', 'utilities',
                'An old welcome auto role is saved, but Auto roles are on, so only the Auto roles list is given to new members.',
                'Add that role to Auto roles on the Utilities page; the old one is not used.');
        }
    }

    if (s.verify && on(s.verify.enabled) && !s.verify.gate_message_id) {
        add('verification:not-posted', 'Verification', 'verification',
            'Verification is switched on, but the message members verify with was never posted, so nothing happens when somebody joins.',
            'Post it on the Verification page, or switch verification off.');
    }

    if (s.kofi && on(s.kofi.enabled) && !on(s.kofi.has_token)) {
        add('kofi:no-token', 'Ko-fi', 'kofi',
            'Ko-fi is switched on, but its verification token is missing, so every payment is refused and nobody gets a role or a thank-you.',
            'Paste the verification token from Ko-fi on the Ko-fi page, or switch Ko-fi off.');
    }

    if (num(s.qotdChannels) > 0 && s.qotdOn === false) {
        add('qotd:switch-off', 'Question of the Day', 'qotd',
            `${num(s.qotdChannels)} Question of the Day channel${num(s.qotdChannels) === 1 ? ' is' : 's are'} set up, but Question of the Day is switched off for the server, so nothing is posted.`,
            'Switch Question of the Day on in its settings, or remove the channels.');
    }

    if (s.pokemon && s.pokemon.pokemon_channel_id && !on(s.pokemon.spawn_enabled)) {
        add('pokemon:spawns-off', 'Pokemon', 'pokemon',
            'A Pokemon spawn channel is set, but spawns are switched off, so no Pokemon appear.',
            'Switch spawns on on the Pokemon page.');
    }

    // Protections that act without telling anyone: no alert channel, and no mod log or server log to stand in for it.
    const silent = s.silentProtections || [];
    if (silent.length && !s.alertStandIn) {
        const names = silent.length === 1 ? silent[0] : `${silent.slice(0, -1).join(', ')} and ${silent.at(-1)}`;
        add('alerts:nowhere', 'Protection alerts', 'moderation',
            `${names[0].toUpperCase()}${names.slice(1)} ${silent.length === 1 ? 'is' : 'are'} on, but nobody is told when ${silent.length === 1 ? 'it acts' : 'they act'}: no alert channel is chosen, and there is no mod log or server log to use instead.`,
            'Pick a mod log channel on the Moderation page, which is used for all of them, or an alert channel on the page of each.');
    }
    if (s.escalationWithoutRule) {
        add('automod-escalation:no-rule', 'AutoMod escalation', 'message-threats',
            'AutoMod escalation is on, but no AutoMod rule is chosen for it, so it never acts on a hit.',
            'Choose the rules to act on under AutoMod escalation on the Message threats page, or switch it off.');
    }

    if (s.emojiHunt && on(s.emojiHunt.enabled) && on(s.emojiHunt.auto_enabled) && !num(s.emojiHuntChannels)) {
        add('emojihunt:no-channel', 'Emoji hunts', 'emojihunt',
            'Automatic emoji hunts are on, but no hunt or announcement channel is set, so none run.',
            'Pick a hunt channel on the Emoji hunts page.');
    }

    if (s.staffContact?.contact_channel_id && !s.staffContact.contact_message_id) {
        add('staff-contact:not-posted', 'Staff contact', 'staff-contact',
            'A channel is chosen for the contact panel, but the panel was never posted there, so members cannot see it.',
            'Open the Staff contact page and press Save to post it.');
    }

    if (num(s.roleGuesses) > 0) {
        const n = num(s.roleGuesses);
        add('role-sync:guesses', 'Twitch role sync', 'role-sync',
            `The bot thinks that ${n} member${n === 1 ? ' is' : 's are'} a moderator or VIP on Twitch, but nobody has confirmed who they are there.`,
            'Press Confirm or Not the same for each of them on the Role sync page.');
    }

    if (num(s.signUpsWaiting) > 0) {
        const n = num(s.signUpsWaiting);
        add('stream-signup:waiting', 'Streamer sign-up', 'stream-signup', `${n} sign-up${n === 1 ? ' waits' : 's wait'} for staff to say that the channel is the member's own.`,
            'Approve or refuse under Waiting for an answer on the Streamer sign-up page. With a channel under Requests go to, they are posted there too.');
    }
    if (num(s.throneWaiting) > 0) {
        const n = num(s.throneWaiting);
        add('throne:waiting', 'Throne', 'throne', `${n === 1 ? 'A Throne gift is' : `${n} Throne gifts are`} not posted: ${n === 1 ? 'it' : 'they'} arrived for another name than the one the address is for.`,
            'Accept the name or leave it out on the Throne page, under Instant gift alerts.');
    }
    // Cannabis and grow commands answer only in channels marked 18+ (core/adult-channels.js).
    for (const n of (s.adultChannels || []).map(adultChannelNeed)) if (n) add(n.key, n.feature, n.page, n.text, n.fix);
    if (s.requestApproversUnseen) {
        add('stream-requests:approvers', 'Stream requests', 'stream-signup',
            'Only people who manage the server can approve stream requests now. Until now everybody who could see a request could.',
            'Moderators can approve again once you add their role under "Who else can answer" on the Streamer sign-up page. Saving it without a role is fine too.');
    }

    return out;
}

/**
 * Everything agreementNeeds() reads, for one server. `rows(sql, params)` returns [] on a missing table; `guild` is the server as
 * its bot sees it, for what only Discord knows (which channels are marked 18+).
 */
export async function loadAgreementState(guildId, rows, guild = null) {
    const g = [guildId];
    const s = {};
    const [lv] = await rows('SELECT enabled FROM level_config WHERE guild_id = ?', g);
    s.levelingOn = !!lv && on(lv.enabled);
    const [su] = await rows('SELECT level_gate FROM stream_signup_config WHERE guild_id = ?', g);
    s.signupLevelGate = su?.level_gate;
    [s.selfPromo] = await rows('SELECT enabled, announce_gate_enabled, announce_min_level FROM self_promo_config WHERE guild_id = ?', g);
    const [pr] = await rows('SELECT COUNT(*) AS n FROM channel_post_rules WHERE guild_id = ? AND enabled = 1 AND min_level > 0', g);
    s.postRuleLevelChannels = pr?.n;
    const [rr] = await rows(`SELECT COUNT(*) AS n FROM reaction_role_mappings m JOIN reaction_role_panels p ON p.id = m.panel_id
        WHERE p.guild_id = ? AND m.min_level > 0`, g);
    s.reactionRoleLevelRoles = rr?.n;
    [s.welcome] = await rows('SELECT * FROM welcome_settings WHERE guild_id = ?', g);
    const [ar] = await rows('SELECT is_enabled, roles_to_assign FROM autoroles_config WHERE guild_id = ?', g);
    s.autorolesOn = !!ar && on(ar.is_enabled) && /\d{17,20}/.test(String(ar.roles_to_assign || ''));
    [s.verify] = await rows('SELECT enabled, gate_message_id FROM verify_config WHERE guild_id = ?', g);
    [s.kofi] = await rows("SELECT enabled, COALESCE(verification_token, '') <> '' AS has_token FROM kofi_config WHERE guild_id = ?", g);
    const [qc] = await rows('SELECT COUNT(*) AS n FROM qotd_channels WHERE guild_id = ? AND enabled = 1', g);
    s.qotdChannels = qc?.n;
    if (num(s.qotdChannels) > 0) {
        try { s.qotdOn = await (await import('./qotd-channels.js')).qotdEnabledFor(guildId); } catch { s.qotdOn = true; }
    }
    [s.pokemon] = await rows('SELECT pokemon_channel_id, spawn_enabled FROM pokemon_settings WHERE guild_id = ?', g);
    s.silentProtections = [];
    for (const [table, name] of [['raid_detection_config', 'raid detection'], ['phishing_config', 'phishing detection'], ['global_ban_config', 'the shared ban list'],
        ['adaptive_spam_config', 'adaptive spam'], ['selfbot_detection_config', 'self-bot detection']]) {
        const [r] = await rows(`SELECT * FROM ${table} WHERE guild_id = ?`, g);
        if (r && on(r.enabled) && !r.alert_channel_id && !r.threat_channel_id) s.silentProtections.push(name);
        if (table === 'phishing_config') s.escalationWithoutRule = !!r && on(r.esc_enabled) && !/\d{15,}/.test(String(r.esc_rule_ids || ''));
    }
    if (s.silentProtections.length) s.alertStandIn = (await standInChannelIds(guildId)).length > 0;
    try {
        const settings = await (await import('./bgames-settings.js')).getSettings('emojihunt', guildId);
        if (settings && on(settings.enabled) && on(settings.auto_enabled)) {
            s.emojiHunt = settings;
            s.emojiHuntChannels = (await import('./emoji-hunt-logic.js')).autoHuntChannels(settings).length;
        }
    } catch { /* not set up */ }
    [s.staffContact] = await rows('SELECT contact_channel_id, contact_message_id FROM staff_contact_config WHERE guild_id = ?', g);
    const read = async (...q) => [await rows(...q)];
    s.roleGuesses = (await waitingGuesses(guildId, { execute: read, query: read })).length;
    if (guild) s.adultChannels = await Promise.all([...ADULT_FEATURES].map((f) => adultChannelState(guild, f)));
    const [tw] = await rows(`SELECT COUNT(*) AS n FROM throne_webhook_events e JOIN throne_webhook_subscriptions w ON w.id = e.subscription_id
        WHERE w.guild_id = ? AND e.posted_discord = 0 AND e.error = 'other_creator'`, g);
    s.throneWaiting = tw?.n;
    // Only what is waiting on the page alone: the others have a message in the channel for requests.
    const [sw] = await rows("SELECT COUNT(*) AS n FROM stream_requests WHERE guild_id = ? AND status = 'open' AND announce_channel_id IS NOT NULL AND card_message_id IS NULL", g);
    s.signUpsWaiting = sw?.n;
    s.requestApproversUnseen = (await rows('SELECT guild_id FROM stream_request_panels WHERE guild_id = ? AND from_before = 1', g)).length > 0;
    return s;
}

export default { agreementNeeds, loadAgreementState };
