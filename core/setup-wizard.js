/**
 * Guided /setup — registry-driven, non-linear, guild-adaptive.
 *
 * ## What was wrong with the previous version
 *
 * It worked, but had three structural problems:
 *
 *   1. TWO FEATURE LISTS. The wizard carried its own hardcoded array of 11
 *      features while core/feature-flags.js carried a registry of 42. They
 *      agreed on 7. A server owner running /setup saw a quarter of what the bot
 *      does, with no way to know that. Two lists also drift — four wizard keys
 *      (`antinuke`, `greeting`, `raid`, `selfpromo`) matched nothing in the
 *      registry, because one side had been renamed and the other hadn't.
 *
 *   2. A FORCED LINEAR MARCH. Step 0 → 1 → … → 10, no jumping. Someone who came
 *      to switch on stream alerts clicked past leveling, logging, automod and
 *      six others to reach it.
 *
 *   3. NO SENSE OF THE GUILD. A twelve-person friend group and a 2,000-member
 *      streaming community got the same eleven questions in the same order.
 *
 * ## The shape now
 *
 *   - The registry is the single source of truth. A feature becomes setup-able
 *     by adding an ACTIONS entry against its registry key — there is no second
 *     list of names, descriptions or categories to keep in sync.
 *   - PRESETS make it guild-shaped: say what kind of server this is, get a
 *     recommended set, adjust from there.
 *   - Navigation is a menu, not a queue. Jump to any category, configure one
 *     thing, leave.
 *   - Already-configured features are detected through the registry's `detect`
 *     table and shown as done rather than asked about again.
 *
 * ## State
 *
 * Still stateless, deliberately — that was the best part of the old design.
 * Everything needed to re-render lives in the component customId, and every
 * enable is an idempotent upsert. A restart mid-wizard loses nothing, and there
 * is no session table to expire or leak.
 *
 *   customId grammar:  setup_<action>_<arg>
 *     setup_preset_menu       preset chosen (value carries the key)
 *     setup_cat_menu          category chosen (value carries the name)
 *     setup_cat_<Category>    back-button into a category
 *     setup_feat_<Category>   feature chosen within a category
 *     setup_on_<featureKey>   enable, no input needed
 *     setup_chan_<featureKey> enable with the chosen channel
 *     setup_role_<featureKey> enable with the chosen role
 *     setup_apply_<presetKey> bulk-enable a preset's no-input recommendations
 *     setup_apply_basics      the basics (core/basics.js), a choice in the preset menu that is no preset; with
 *     setup_apply_basics_new  a new private #mod-log for the alerts, or in the chosen channel: setup_chan_basics
 *     setup_home_x            back to the overview
 */
import {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    ChannelSelectMenuBuilder,
    RoleSelectMenuBuilder,
    ChannelType,
} from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { REGISTRY, catalogFor } from './feature-flags.js';
import { themeColor } from './guild-theme.js';
import { basicsPlan, needsText, missingForBasic } from './basics.js';
import { refuseSwitchOn } from './given-roles.js';
import { isSetUp, readSetUp } from './feature-setup.js';
import { permissionName } from './bot-permissions.js';
import configCache from '../utils/configCache.js';
import { setUpWhere } from './takeover-manager.js';
import { PermissionFlagsBits as P } from 'discord.js';

// ---------------------------------------------------------------------------
// Enable actions, keyed by REGISTRY key.
//
// A registry feature without an entry here is still browsable — it just points
// at its dashboard page instead of offering one-click enable. That is the
// honest treatment for anything needing more than a channel to be useful, and
// it means the wizard never promises something it cannot deliver.
//
// SQL is written against the VERIFIED live schema, including the quirks:
// logging logs ALL events when enabled_events is empty; welcome has no explicit
// enabled column (a row IS the enable); starboard's `enabled` defaults to 1;
// suggestion_config's `enabled` defaults to 0, so it is set explicitly; anti-raid is the
// raid system's own switch (raid_detection_config.enabled through core/raid-lockdown.js, which
// also clears the config cache the raid manager reads) — the old anti_raid_config table it used
// to write was never enforced.
// ---------------------------------------------------------------------------
const ACTIONS = {
    welcome: {
        input: 'channel',
        run: (g, { channelId }) => pool.execute(
            `INSERT INTO welcome_settings (guild_id, channel_id, message) VALUES (?,?,?)
             ON DUPLICATE KEY UPDATE channel_id=VALUES(channel_id)`,
            [g, channelId, 'Welcome {user.mention}! 🎉 Glad to have you.']),
    },
    leveling: {
        input: 'channel_optional',
        run: (g, { channelId }) => pool.execute(
            `INSERT INTO level_config (guild_id, enabled, level_up_channel_id) VALUES (?,1,?)
             ON DUPLICATE KEY UPDATE enabled=1, level_up_channel_id=COALESCE(VALUES(level_up_channel_id), level_up_channel_id)`,
            [g, channelId || null]),
    },
    logging: {
        input: 'channel',
        run: (g, { channelId }) => pool.execute(
            `INSERT INTO logging_config (guild_id, enabled, log_channel_id) VALUES (?,1,?)
             ON DUPLICATE KEY UPDATE enabled=1, log_channel_id=VALUES(log_channel_id)`,
            [g, channelId]),
    },
    automod: {
        input: 'none',
        // A new row gets the Spam limits page's defaults, not the table's column defaults (core/automod-spam-config.js).
        run: async (g) => (await import('./automod-spam-config.js')).enableAutomodSpam(g),
    },
    anti_nuke: {
        input: 'none',
        run: async (g) => (await import('./anti-nuke-settings.js')).enableAntiNuke(g, { where: 'Setup' }),
    },
    anti_raid: {
        input: 'none',
        run: async (g) => (await import('./raid-lockdown.js')).enableRaidDetection(g),
    },
    phishing: {
        input: 'none',
        run: (g) => pool.execute(
            `INSERT INTO phishing_config (guild_id, enabled) VALUES (?,1)
             ON DUPLICATE KEY UPDATE enabled=1`, [g]),
    },
    starboard: {
        input: 'channel',
        // starboard_config is one row per board (migration 423): point the board already in that
        // channel, or the first board, at the channel; add a board only when there is none.
        run: async (g, { channelId }) => {
            const { listBoards, saveBoard } = await import('./starboard-manager.js');
            const boards = await listBoards(g);
            const target = boards.find((b) => b.channel_id === channelId) || boards[0];
            const saved = await saveBoard(g, target ? target.id : null, { channel_id: channelId, enabled: 1 });
            if (!saved.ok) throw new Error(saved.error);
        },
    },
    suggestions: {
        input: 'channel',
        run: (g, { channelId }) => pool.execute(
            // /engage suggest refuses unless enabled=1 (the column defaults to 0), so set it here
            // the same way `/engage suggest setup` and the takeover flow do.
            `INSERT INTO suggestion_config (guild_id, suggestions_channel_id, enabled) VALUES (?,?,1)
             ON DUPLICATE KEY UPDATE suggestions_channel_id=VALUES(suggestions_channel_id), enabled=1`, [g, channelId]),
    },
    birthdays: {
        input: 'channel',
        run: (g, { channelId }) => pool.execute(
            `INSERT INTO birthday_config (guild_id, announcement_channel_id, enabled) VALUES (?,?,1)
             ON DUPLICATE KEY UPDATE announcement_channel_id=VALUES(announcement_channel_id), enabled=1`,
            [g, channelId]),
    },
    economy: {
        input: 'none',
        run: (g) => pool.execute(
            `INSERT INTO economy_config (guild_id, enabled) VALUES (?,1)
             ON DUPLICATE KEY UPDATE enabled=1`, [g]),
    },
    self_promo: {
        input: 'channel',
        run: (g, { channelId }) => pool.execute(
            `INSERT INTO self_promo_config (guild_id, enabled, channel_id, allowed_platforms) VALUES (?,1,?,?)
             ON DUPLICATE KEY UPDATE enabled=1, channel_id=VALUES(channel_id)`,
            [g, channelId, JSON.stringify(['twitch', 'kick', 'youtube'])]),
    },
    counting: {
        input: 'channel',
        run: (g, { channelId }) => pool.execute(
            `INSERT INTO counting_channels (guild_id, channel_id, current_count) VALUES (?,?,0)
             ON DUPLICATE KEY UPDATE channel_id=VALUES(channel_id)`, [g, channelId]),
    },
    qotd: {
        input: 'channel',
        run: async (g, { channelId }) => {
            const r = await (await import('./qotd-channels.js')).createChannel(g, channelId);
            if (!r.ok) throw new Error(r.error);
        },
    },
    confessions: {
        input: 'channel',
        run: (g, { channelId }) => pool.execute(
            `INSERT INTO confession_config (guild_id, channel_id, enabled) VALUES (?,?,1)
             ON DUPLICATE KEY UPDATE channel_id=VALUES(channel_id), enabled=1`, [g, channelId]),
    },
    verification: {
        input: 'role',
        run: (g, { roleId }) => pool.execute(
            `INSERT INTO verify_config (guild_id, verified_role_id, enabled) VALUES (?,?,1)
             ON DUPLICATE KEY UPDATE verified_role_id=VALUES(verified_role_id), enabled=1`,
            [g, roleId]),
    },
};

// ---------------------------------------------------------------------------
// Presets — what makes this per-guild rather than one list for everyone.
//
// Each names what a server of that shape almost always wants. A recommendation,
// never a lock: every preset lands back on the overview where anything can
// still be toggled individually.
// ---------------------------------------------------------------------------
export const PRESETS = {
    streaming: {
        emoji: '📡', label: 'Streaming community',
        blurb: 'Go-live alerts, self-promo signup, and the social glue around them.',
        features: ['stream_alerts', 'self_promo', 'welcome', 'leveling', 'logging', 'automod', 'phishing'],
    },
    gaming: {
        emoji: '🎮', label: 'Gaming server',
        blurb: 'Games, economy and levelling, with moderation underneath.',
        features: ['leveling', 'economy', 'counting', 'word_games', 'welcome', 'automod', 'anti_raid'],
    },
    community: {
        emoji: '💬', label: 'General community',
        blurb: 'Engagement and safety — what most servers want first.',
        features: ['welcome', 'leveling', 'starboard', 'suggestions', 'birthdays', 'qotd', 'logging', 'automod', 'phishing'],
    },
    support: {
        emoji: '🛟', label: 'Support / business',
        blurb: 'Tickets, verification and a full audit trail.',
        features: ['tickets', 'verification', 'logging', 'automod', 'anti_nuke', 'phishing'],
    },
    safety: {
        emoji: '🛡️', label: 'Just the safety net',
        blurb: 'Moderation and anti-abuse only. Nothing social, nothing noisy.',
        features: ['automod', 'phishing', 'anti_raid', 'anti_nuke', 'logging', 'verification'],
    },
};

/**
 * The three protections a preset switches on without asking, by their names in the one table of what is set
 * up (core/feature-setup.js) and in the basics (core/basics.js).
 *
 * The wizard read "is it on" from the feature registry, and the basics from the switch the security grid
 * reads. They disagreed for raid detection (the registry also counted the automatic lockdown), so one screen
 * of /setup said "already on" where the next offered to switch it on. And a preset switched all three on
 * whether or not the bot could carry them out; the basics leave one off and name the permission.
 */
export const PROTECTIONS = Object.freeze({
    anti_nuke: { setup: 'anti_nuke', basic: 'antiNuke' },
    anti_raid: { setup: 'raid', basic: 'raid' },
    phishing: { setup: 'phishing', basic: 'phishing' },
});

/** What is on in this server: the registry's reading, and for the three protections the basics' own. */
export async function whatIsOn(guildId) {
    const catalog = await catalogFor(guildId);
    const own = new Map(await Promise.all(Object.entries(PROTECTIONS).map(async ([key, p]) => [key, await isSetUp(p.setup, guildId)])));
    const isOn = (key) => (typeof own.get(key) === 'boolean' ? own.get(key) : !!catalog.find((c) => c.key === key)?.active);
    return { catalog, isOn };
}

/**
 * Why one of the three protections cannot be switched on here, as a sentence, or null. The same permissions
 * and the same words as the basics. Without the server object the permissions cannot be read: that is a
 * refusal too, never a yes.
 */
export async function refuseProtection(guild, featureKey) {
    const p = PROTECTIONS[featureKey];
    if (!p) return null;
    if (!guild?.members) return 'The bot\'s permissions in this server could not be read. Try again in a moment.';
    const missing = await missingForBasic(guild, p.basic);
    return missing.length ? `It stays off. ${needsText(missing)}` : null;
}

/** What the bot needs in a channel before a feature is pointed at it. */
const WRITE_PERMS = ['ViewChannel', 'SendMessages'];

/**
 * Why a feature cannot be pointed at this channel, or null. /setup took any channel, and the feature then
 * posted nothing there without a word.
 */
export function refuseChannel(guild, channelId) {
    const channel = guild?.channels?.cache?.get(String(channelId ?? ''));
    if (!channel) return 'That channel could not be found. Pick another one.';
    const me = guild.members?.me;
    const can = me ? channel.permissionsFor(me) : null;
    if (!can) return null;   // not readable from here: the choice is taken, as before
    const missing = WRITE_PERMS.filter((name) => !can.has(P[name])).map((name) => permissionName(name));
    if (!missing.length) return null;
    return `The bot cannot write in #${channel.name}: it is missing ${missing.join(' and ')} there. Allow it that in the channel's permissions, or pick another channel. Nothing was changed.`;
}

/**
 * Where a feature that /setup cannot switch on itself is set up: its page by the name the menu shows, and its
 * command. The same words as the plan of "Replace other bots" uses (setUpWhere, core/takeover-manager.js).
 */
export function dashboardPlace(featureKey) {
    const f = featureByKey(featureKey);
    const name = f?.name || featureKey;
    if (!f?.page && !f?.command) return `${name}: set it up on its page of the dashboard`;
    return `${name}: ${setUpWhere({ page: f.page, replacement: f.command ?? '', label: name })}`;
}

/** Registry features this wizard can enable in one click. */
export function setupableFeatures() {
    return REGISTRY.filter((f) => ACTIONS[f.key]);
}

const featureByKey = (key) => REGISTRY.find((f) => f.key === key) || null;

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Landing view.
 *
 * Leads with the guild's ACTUAL state rather than a generic welcome, because an
 * admin re-running /setup wants to see where they got to, not be greeted.
 */
export async function renderHome(guildId, guildName = 'this server') {
    const { catalog, isOn } = await whatIsOn(guildId);

    const active = catalog.filter((f) => isOn(f.key));
    const setupable = setupableFeatures();
    const oneClickAway = setupable.filter((f) => !isOn(f.key));

    const embed = new EmbedBuilder()
        .setColor(themeColor(guildId, 'primary'))
        .setTitle('⚙️ Setup')
        .setDescription(
            active.length
                ? `**${guildName}** has **${active.length} of ${catalog.length}** features running.\n\nJump to a category to fine-tune, or start from a preset if you'd rather not decide one at a time.`
                : `Nothing is set up in **${guildName}** yet.\n\nThe quickest start is a preset — pick the closest match and adjust after. Or browse by category and choose everything yourself.`
        );

    if (active.length) {
        embed.addFields({ name: `✅ Already running (${active.length})`, value: clip(active.map((f) => f.name)) });
    }
    if (oneClickAway.length) {
        embed.addFields({ name: `⬜ One click away (${oneClickAway.length})`, value: clip(oneClickAway.map((f) => f.name)) });
    }

    embed.setFooter({ text: 'Nothing here is permanent — anything can be changed later.' });

    const presetMenu = new StringSelectMenuBuilder()
        .setCustomId('setup_preset_menu')
        .setPlaceholder('Start from a preset…')
        .addOptions([
            { label: 'The basics', value: 'basics', description: 'Raid detection, anti-nuke, phishing links and self-bot detection, with mild settings.' },
            ...Object.entries(PRESETS).map(([key, p]) => ({
                label: p.label, value: key, emoji: p.emoji, description: p.blurb.slice(0, 100),
            })),
        ]);

    const categories = [...new Set(setupable.map((f) => f.category))];
    const catMenu = new StringSelectMenuBuilder()
        .setCustomId('setup_cat_menu')
        .setPlaceholder('Or jump to a category…')
        .addOptions(categories.slice(0, 25).map((c) => {
            const inCat = setupable.filter((f) => f.category === c);
            const on = inCat.filter((f) => isOn(f.key)).length;
            return { label: c, value: c, description: `${on} of ${inCat.length} on` };
        }));

    return {
        embeds: [embed],
        components: [
            new ActionRowBuilder().addComponents(presetMenu),
            new ActionRowBuilder().addComponents(catMenu),
        ],
    };
}

/**
 * A preset, with what Apply would actually change spelled out.
 *
 * Split by whether the wizard can enable it unattended, so the preview never
 * promises something the button won't deliver.
 */
export async function renderPreset(guildId, presetKey, guild = null) {
    const preset = PRESETS[presetKey];
    if (!preset) return renderHome(guildId);

    const { isOn } = await whatIsOn(guildId);

    // What the bot could not carry out stays off, and is said here, before the button is pressed.
    const blocked = new Map();
    for (const k of preset.features) {
        if (ACTIONS[k]?.input !== 'none' || isOn(k)) continue;
        const no = await refuseProtection(guild, k);
        if (no) blocked.set(k, no);
    }
    const wouldEnable = preset.features.filter((k) => ACTIONS[k]?.input === 'none' && !isOn(k) && !blocked.has(k));
    const needsInput = preset.features.filter((k) => ACTIONS[k] && ACTIONS[k].input !== 'none' && !isOn(k));
    const already = preset.features.filter((k) => isOn(k));
    const manual = preset.features.filter((k) => !ACTIONS[k] && !isOn(k));

    const names = (keys) => clip(keys.map((k) => featureByKey(k)?.name || k));

    const embed = new EmbedBuilder()
        .setColor(themeColor(guildId, 'primary'))
        .setTitle(`${preset.emoji} ${preset.label}`)
        .setDescription(preset.blurb);

    if (wouldEnable.length) embed.addFields({ name: `✅ Apply turns these on now (${wouldEnable.length})`, value: names(wouldEnable) });
    if (needsInput.length) embed.addFields({ name: `📝 Need a channel or role from you (${needsInput.length})`, value: names(needsInput) });
    if (already.length) embed.addFields({ name: `✔️ Already on (${already.length})`, value: names(already) });
    if (blocked.size) embed.addFields({ name: `Stays off for now (${blocked.size})`, value: clip([...blocked].map(([k, why]) => `${featureByKey(k)?.name || k}: ${why}`)) });
    // Named with the place: a list of names alone left the reader to find each page.
    if (manual.length) embed.addFields({ name: `🔧 Set up on the dashboard (${manual.length})`, value: clip(manual.map(dashboardPlace)) });

    embed.setFooter({ text: 'Apply only switches on what needs no input. The rest stay for you.' });

    return {
        embeds: [embed],
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`setup_apply_${presetKey}`)
                .setLabel(wouldEnable.length ? `Apply (${wouldEnable.length})` : 'Nothing to apply')
                .setStyle(ButtonStyle.Success).setEmoji('✅')
                .setDisabled(wouldEnable.length === 0),
            new ButtonBuilder().setCustomId('setup_home_x').setLabel('Back').setStyle(ButtonStyle.Secondary).setEmoji('◀️'),
        )],
    };
}

const backHome = () => new ButtonBuilder().setCustomId('setup_home_x').setLabel('Back').setStyle(ButtonStyle.Secondary);

/**
 * The basics (core/basics.js): the same four protections, settings and log channel as the button on the dashboard's overview. A
 * server without a log channel chooses one here, or has a private one made; that choice is the press that switches them on.
 */
export async function renderBasics(guild) {
    const plan = await basicsPlan(guild);
    const embed = new EmbedBuilder().setColor(themeColor(guild.id, 'primary')).setTitle('The basics')
        .setDescription(plan.off ? 'Only what is off is switched on. What is on already keeps its settings and channels.'
            : 'Raid detection, anti-nuke, phishing links and self-bot detection are all on.');
    const site = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/$/, '');
    for (const i of plan.items.filter((x) => !x.on)) {
        const lines = [i.does];
        if (i.except) lines.push(`${i.except.text} [${i.except.name}](${site}/manage/${guild.id}?page=${i.except.page}&field=${i.except.field}).`);
        if (i.missing.length) lines.push(`**Stays off for now.** ${needsText(i.missing)}`);
        embed.addFields({ name: i.label, value: lines.join('\n') });
    }
    const on = plan.items.filter((i) => i.on).map((i) => i.label);
    if (on.length && plan.off) embed.addFields({ name: 'On already', value: on.join(', ') });

    const rows = [];
    const buttons = [];
    if (plan.ready && plan.log) {
        embed.addFields({ name: 'Where alerts go', value: `<#${plan.log.id}>, the log channel this server uses already.` });
        buttons.push(new ButtonBuilder().setCustomId('setup_apply_basics').setLabel(`Turn on ${plan.ready}`).setStyle(ButtonStyle.Success));
    } else if (plan.ready) {
        embed.addFields({ name: 'Where alerts go', value: `This server has no log channel yet. Pick one below${plan.canCreate ? ', or have a private #mod-log made that only staff can see' : ''}. It becomes the mod log, where bans, kicks, timeouts and warnings made with the bot are posted too.` });
        rows.push(new ActionRowBuilder().addComponents(new ChannelSelectMenuBuilder().setCustomId('setup_chan_basics')
            .setPlaceholder('Pick the channel for alerts and turn them on').addChannelTypes(ChannelType.GuildText)));
        if (plan.canCreate) buttons.push(new ButtonBuilder().setCustomId('setup_apply_basics_new').setLabel('Make #mod-log and turn them on').setStyle(ButtonStyle.Success));
    }
    rows.push(new ActionRowBuilder().addComponents(...buttons, backHome()));
    return { embeds: [embed], components: rows };
}

/** What turnOnBasics() did, or why it did nothing. */
export function renderBasicsDone(guild, out) {
    const embed = new EmbedBuilder().setColor(themeColor(guild.id, out.ok && out.on.length ? 'success' : 'warning')).setTitle('The basics')
        .setDescription(!out.ok ? out.error : out.on.length ? `Switched on: ${out.on.join(', ')}. Alerts go to <#${out.log.id}>.` : out.stayed.length ? 'Nothing was switched on.' : 'All four are on already.');
    for (const s of out.stayed || []) embed.addFields({ name: `${s.label} stays off`, value: s.why });
    if (out.changeId) embed.setFooter({ text: 'To undo this: Recent changes on any settings page of the dashboard, with Show changes on every page ticked.' });
    return { embeds: [embed], components: [new ActionRowBuilder().addComponents(backHome())] };
}

/** The wizard's features whose channel the one table knows (core/feature-setup.js), for the picker's start value. */
const STORED_CHANNEL = Object.freeze({ welcome: 'welcome', logging: 'server_log', suggestions: 'suggestions', starboard: 'starboard', qotd: 'qotd', confessions: 'confessions' });

/** One category. A select rather than a button grid, so it scales past 5 features. */
export async function renderCategory(guildId, category) {
    const { isOn } = await whatIsOn(guildId);
    const features = setupableFeatures().filter((f) => f.category === category);

    if (!features.length) return renderHome(guildId);

    const embed = new EmbedBuilder()
        .setColor(themeColor(guildId, 'primary'))
        .setTitle(`⚙️ Setup • ${category}`)
        .setDescription(features.map((f) => `${isOn(f.key) ? '🟢' : '⚪'} **${f.name}** — ${f.description}`).join('\n\n'))
        .setFooter({ text: 'Pick one below to configure it.' });

    const menu = new StringSelectMenuBuilder()
        .setCustomId(`setup_feat_${category}`)
        .setPlaceholder('Configure a feature…')
        .addOptions(features.slice(0, 25).map((f) => ({
            label: f.name.slice(0, 100),
            value: f.key,
            emoji: isOn(f.key) ? '🟢' : '⚪',
            description: (isOn(f.key) ? 'Already on — reconfigure' : f.description).slice(0, 100),
        })));

    return {
        embeds: [embed],
        components: [
            new ActionRowBuilder().addComponents(menu),
            new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('setup_home_x').setLabel('Back to overview').setStyle(ButtonStyle.Secondary).setEmoji('◀️')
            ),
        ],
    };
}

/** The control for one feature — channel picker, role picker, or a button. */
export async function renderFeature(guildId, featureKey, chosen = {}) {
    const feature = featureByKey(featureKey);
    const action = ACTIONS[featureKey];
    if (!feature || !action) return renderHome(guildId);

    const on = (await whatIsOn(guildId)).isOn(featureKey);
    // The channel or role in the picker: the one just chosen, else the one the feature has. A message that is
    // drawn again starts its pickers empty, which read as "nothing is chosen".
    const channelNow = chosen.channelId ?? (STORED_CHANNEL[featureKey] ? (await readSetUp(STORED_CHANNEL[featureKey], guildId, { limit: 1 })).channels[0] : null) ?? null;
    const snowflake = (v) => (/^\d{15,21}$/.test(String(v ?? '')) ? String(v) : null);

    const embed = new EmbedBuilder()
        .setColor(themeColor(guildId, on ? 'success' : 'primary'))
        .setAuthor({ name: `Setup • ${feature.category}` })
        .setTitle(feature.name)
        .setDescription(feature.description)
        .addFields({ name: 'Status', value: on ? '🟢 Running' : '⚪ Not set up', inline: true });

    if (feature.command) embed.addFields({ name: 'Command', value: `\`${feature.command}\``, inline: true });

    const rows = [];

    if (action.input === 'channel' || action.input === 'channel_optional') {
        const menu = new ChannelSelectMenuBuilder()
            .setCustomId(`setup_chan_${featureKey}`)
            .setPlaceholder(action.input === 'channel_optional' ? 'Pick a channel (optional)…' : 'Pick a channel to turn this on…')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
            .setMinValues(1).setMaxValues(1);
        if (snowflake(channelNow)) menu.setDefaultChannels(snowflake(channelNow));
        rows.push(new ActionRowBuilder().addComponents(menu));
    } else if (action.input === 'role') {
        const menu = new RoleSelectMenuBuilder()
            .setCustomId(`setup_role_${featureKey}`)
            .setPlaceholder('Pick the role to grant…')
            .setMinValues(1).setMaxValues(1);
        if (snowflake(chosen.roleId)) menu.setDefaultRoles(snowflake(chosen.roleId));
        rows.push(new ActionRowBuilder().addComponents(menu));
    }

    const buttons = [];
    if (action.input === 'none' || action.input === 'channel_optional') {
        buttons.push(new ButtonBuilder()
            .setCustomId(`setup_on_${featureKey}`)
            .setLabel(action.input === 'channel_optional' ? 'Turn on (no channel)' : 'Turn on')
            .setStyle(ButtonStyle.Success).setEmoji('✅'));
    }
    buttons.push(new ButtonBuilder().setCustomId(`setup_cat_${feature.category}`).setLabel('Back').setStyle(ButtonStyle.Secondary).setEmoji('◀️'));
    rows.push(new ActionRowBuilder().addComponents(buttons));

    return { embeds: [embed], components: rows };
}

// ---------------------------------------------------------------------------
// Applying
// ---------------------------------------------------------------------------

/** Turn on one feature. Idempotent — safe to click twice. */
export async function applyFeature(guildId, featureKey, opts = {}) {
    const action = ACTIONS[featureKey];
    if (!action) throw new Error(`No setup action for "${featureKey}"`);
    await action.run(guildId, opts);
    // The features read their settings through the config cache: without this the switch showed as on here
    // and the feature went on with the old settings until the cache ran out.
    configCache.invalidateGuild(String(guildId));
    logger.info(`[setup] enabled ${featureKey}`, { guildId, ...opts });
}

/**
 * Apply a preset's no-input recommendations.
 *
 * Only what needs nothing from the user. Anything wanting a channel or role is
 * left alone rather than guessed at — picking a channel on someone's behalf is
 * how a wizard ends up posting welcome messages into #staff-only.
 *
 * Per-feature failures are collected, not thrown: one bad table must not
 * abandon the other six enables that would have worked.
 */
export async function applyPreset(guildId, presetKey, by) {
    const preset = PRESETS[presetKey];
    if (!preset) return { enabled: [], failed: [] };

    const { isOn } = await whatIsOn(guildId);

    const enabled = [];
    const failed = [];

    for (const key of preset.features) {
        if (ACTIONS[key]?.input !== 'none' || isOn(key)) continue;
        try {
            // A protection the bot cannot carry out stays off, with the permission named (as the basics do).
            const cannot = await refuseProtection(by?.guild, key);
            if (cannot) { failed.push(`${featureByKey(key)?.name || key}: ${cannot}`); continue; }
            // Switching it on gives the roles it has stored again: `by` ({ guild, guildId, userId }) is asked about them (core/given-roles.js).
            const no = await refuseSwitchOn({ guildId, ...by }, key);
            if (no) { failed.push(`${featureByKey(key)?.name || key}: ${no}`); continue; }
            await ACTIONS[key].run(guildId, {});
            enabled.push(featureByKey(key)?.name || key);
        } catch (error) {
            // The error itself goes to the log; a database message is nothing a person can act on.
            failed.push(`${featureByKey(key)?.name || key}: could not be switched on. Press the button again, and if it fails again, turn it on from its page on the dashboard`);
            logger.error(`[setup] preset enable failed for ${key}`, { guildId, error: error.message });
        }
    }

    if (enabled.length) configCache.invalidateGuild(String(guildId));
    return { enabled, failed };
}

/** Result screen after a preset is applied. */
export async function renderApplied(guildId, presetKey, result) {
    const preset = PRESETS[presetKey];

    const embed = new EmbedBuilder()
        .setColor(themeColor(guildId, result.failed.length ? 'warning' : 'success'))
        .setTitle(`${preset?.emoji || '✅'} ${preset?.label || 'Preset'} applied`)
        .setDescription(
            result.enabled.length
                ? `Turned on **${result.enabled.length}** feature${result.enabled.length === 1 ? '' : 's'}.`
                // "Already running" is only true when nothing failed either.
                : result.failed.length ? 'Nothing was turned on.'
                    : 'Nothing needed turning on — it was already running.'
        );

    if (result.enabled.length) embed.addFields({ name: 'Enabled', value: clip(result.enabled) });

    // Surfaced, never swallowed — a silent partial failure is how someone ends
    // up believing moderation is on when it isn't.
    if (result.failed.length) {
        embed.addFields({ name: `⚠️ Could not enable (${result.failed.length})`, value: clip(result.failed) });
    }

    // Only what is not running yet: a feature that already has its channel or role was listed here as still needing one.
    const { isOn: running } = await whatIsOn(guildId).catch((error) => {
        logger.warn('[setup] could not read what is already on for the result screen', { guildId, error: error.message });
        return { isOn: () => false };
    });
    const stillNeeded = (preset?.features || []).filter((k) => ACTIONS[k] && ACTIONS[k].input !== 'none' && !running(k));
    if (stillNeeded.length) {
        embed.addFields({
            name: 'Still needs a channel or role from you',
            value: clip(stillNeeded.map((k) => featureByKey(k)?.name || k)),
        });
    }

    return {
        embeds: [embed],
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('setup_home_x').setLabel('Back to overview').setStyle(ButtonStyle.Primary).setEmoji('⚙️')
        )],
    };
}

/** Bullet list clipped to Discord's 1024-char field limit, with an honest remainder. */
function clip(items, max = 1000) {
    if (!items.length) return '*none*';
    const out = [];
    let length = 0;
    for (const item of items) {
        const line = `• ${item}`;
        if (length + line.length + 1 > max - 28) {
            out.push(`*…and ${items.length - out.length} more*`);
            break;
        }
        out.push(line);
        length += line.length + 1;
    }
    return out.join('\n');
}

export default {
    renderHome, renderPreset, renderBasics, renderBasicsDone, renderCategory, renderFeature,
    applyFeature, applyPreset, renderApplied,
    PRESETS, PROTECTIONS, setupableFeatures, whatIsOn, refuseProtection, refuseChannel, dashboardPlace,
};
