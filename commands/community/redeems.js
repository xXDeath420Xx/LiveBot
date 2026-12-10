/**
 * /redeems — how many times viewers redeemed a channel point reward on this server's Twitch channel.
 *
 * Every reply is private (ephemeral). Staff (Manage Server, or the member whose linked Twitch account is the channel) see the
 * top list for a reward and can look up any viewer; everyone else sees only their own counts, through the Twitch account they
 * linked (twitch_oauth_accounts). Counting rules live in core/twitch-redemption-counts.js (shared with the dashboard and !redeems).
 * Typed as text it answers by DM (PRIVATE_TEXT_COMMANDS in core/command-registration.js).
 */
import { SlashCommandBuilder, EmbedBuilder, MessageFlags, PermissionFlagsBits, escapeMarkdown } from 'discord.js';
import { matchReward, normalizeTitle, periodDays } from '../../core/twitch-redemption-counts.js';

const TOP_VIEWERS = 15;
const TOP_REWARDS = 5;
const ALL_TIME = 365;

const data = new SlashCommandBuilder()
    .setName('redeems')
    .setDescription("How many times viewers redeemed a channel point reward on this server's Twitch channel")
    .setDMPermission(false)
    .addStringOption(o => o.setName('reward').setDescription('The channel point reward').setAutocomplete(true))
    .addUserOption(o => o.setName('member').setDescription('A member with a linked Twitch account (staff only, unless it is you)'))
    .addStringOption(o => o.setName('twitch').setDescription('A Twitch username (staff only, unless it is you)').setMaxLength(25))
    .addIntegerOption(o => o.setName('period').setDescription('How far back to count (default: 365 days)')
        .addChoices({ name: '30 days', value: 30 }, { name: '90 days', value: 90 }, { name: '365 days', value: 365 }));

// ── dependencies (tests inject fakes; production loads the pool lazily so importing this file never touches the DB) ──
let deps = null;
let injected = null;
export function _setDeps(over) { injected = over ? { ...(injected || {}), ...over } : null; }

async function getDeps() {
    if (!deps) {
        const [{ default: db }, core] = await Promise.all([import('../../utils/db.js'), import('../../core/twitch-redemption-counts.js')]);
        deps = {
            counts: core.createRedemptionCounts({ db }),
            broadcasterForGuild: (guildId, opts) => core.broadcasterForGuild(db, guildId, opts),
            linkedTwitch: (discordUserId) => core.linkedTwitch(db, discordUserId),
        };
    }
    return { ...deps, ...(injected || {}) };
}

const say = (interaction, content) => interaction.editReply({ content, allowedMentions: { parse: [] } });
const esc = (s) => escapeMarkdown(String(s ?? ''));
const unix = (v) => { const n = v instanceof Date ? v.getTime() : Date.parse(v); return Number.isFinite(n) ? Math.floor(n / 1000) : null; };
const times = (n) => `${n} ${n === 1 ? 'time' : 'times'}`;
const dashboard = () => String(process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
const lastSeen = (v) => { const t = unix(v); return t ? ` (last <t:${t}:R>)` : ''; };

async function resolveReward(counts, broadcasterId, input) {
    const rewards = await counts.rewards(broadcasterId, { days: ALL_TIME });
    const byId = rewards.find((r) => r.reward_id === input);
    if (byId) return { reward: byId };
    return matchReward(rewards, input);
}

async function autocomplete(interaction) {
    try {
        if (!interaction.inGuild?.() && !interaction.guildId) return await interaction.respond([]);
        const d = await getDeps();
        const b = await d.broadcasterForGuild(interaction.guildId, { ownerDiscordId: interaction.guild?.ownerId ?? null });
        if (!b) return await interaction.respond([]);
        const term = normalizeTitle(interaction.options.getFocused());
        const rewards = await d.counts.rewards(b.id, { days: ALL_TIME });
        const out = rewards
            .filter((r) => !term || normalizeTitle(r.title).includes(term))
            .slice(0, 25)
            .map((r) => ({ name: `${r.title} (${r.total})`.slice(0, 100), value: String(r.reward_id).slice(0, 100) }));
        return await interaction.respond(out);
    } catch {
        try { await interaction.respond([]); } catch { /* the autocomplete window closed */ }
    }
}

async function execute(interaction) {
    if (!interaction.guildId) return interaction.reply({ content: 'This command only works in a server.', flags: MessageFlags.Ephemeral });
    // Up to a handful of queries follow; answer Discord's 3 second window first, then edit in the (private) reply.
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const d = await getDeps();
    const b = await d.broadcasterForGuild(interaction.guildId, { ownerDiscordId: interaction.guild?.ownerId ?? null });
    if (!b) return say(interaction, 'This server has no Twitch channel connected.');

    const days = periodDays(interaction.options.getInteger('period'));
    const rewardInput = interaction.options.getString('reward');
    const member = interaction.options.getUser('member');
    const twitchInput = interaction.options.getString('twitch');

    let me;   // this member's linked Twitch account (looked up once, only when needed)
    const getMe = async () => (me === undefined ? (me = (await d.linkedTwitch(interaction.user.id)) || null) : me);

    // Who is being asked about: 'none' (nobody named), 'self', or another viewer.
    const wanted = String(twitchInput || '').trim().replace(/^@/, '').toLowerCase();
    if (twitchInput && !/^[a-z0-9_]{1,25}$/.test(wanted)) return say(interaction, 'That does not look like a Twitch username.');
    let kind = 'none';
    if (member && member.id !== interaction.user.id) kind = 'other';
    else if (wanted) kind = (await getMe())?.login?.toLowerCase() === wanted ? 'self' : 'other';
    else if (member) kind = 'self';

    const isStaff = interaction.memberPermissions?.has?.(PermissionFlagsBits.ManageGuild)
        || ((await getMe())?.id != null && String((await getMe()).id) === String(b.id));

    const linkFirst = () => say(interaction, `Link your Twitch account first: ${dashboard()}/auth/twitch/link?guildId=${interaction.guildId}`);
    if (kind === 'other' && !isStaff) {
        // A Twitch name from a member with no linked account may well be their own; it cannot be checked until they link it.
        if (wanted && !(member && member.id !== interaction.user.id) && !(await getMe())) return linkFirst();
        return say(interaction, 'Only server staff can look up other viewers.');
    }

    let reward = null;
    if (rewardInput) {
        const m = await resolveReward(d.counts, b.id, rewardInput);
        if (m.none) return say(interaction, `No reward matches "${esc(rewardInput.slice(0, 60))}". Start typing in the reward box to pick one from the list.`);
        if (m.ambiguous) return say(interaction, `More than one reward matches. Pick one from the list: ${m.ambiguous.slice(0, 5).map((r) => `**${esc(r.title)}**`).join(', ')}`);
        reward = m.reward;
    }

    // Staff, a reward and nobody named: the top list.
    if (reward && kind === 'none' && isStaff) {
        const { total, viewers } = await d.counts.byViewer(b.id, reward.reward_id, { days, limit: TOP_VIEWERS });
        if (!viewers.length) return say(interaction, `Nobody redeemed **${esc(reward.title)}** in the last ${days} days.`);
        const lines = viewers.map((v, i) => `${i + 1}. **${esc(v.display_name || v.login || 'Unknown')}**: ${times(v.count)}${lastSeen(v.last_at)}`);
        const embed = new EmbedBuilder()
            .setTitle(esc(reward.title).slice(0, 256))
            .setDescription(`${times(total)} in total\n\n${lines.join('\n')}`.slice(0, 4096))
            .setFooter({ text: `Last ${days} days · Counting started when the channel was connected · Refunded ones are not counted` });
        return interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
    }

    // Everything else is one viewer's counts: themselves, or (staff) someone else.
    let who;
    let label;
    if (kind === 'other') {
        if (member && member.id !== interaction.user.id) {
            const linked = await d.linkedTwitch(member.id);
            if (!linked) return say(interaction, 'That member has not linked a Twitch account.');
            who = { userId: linked.id, login: linked.login };
            label = linked.login || member.username;
        } else {
            who = { userId: await d.counts.idForLogin(b.id, wanted), login: wanted };
            label = wanted;
        }
    } else {
        const mine = await getMe();
        if (!mine) return linkFirst();
        who = { userId: mine.id, login: mine.login };
        label = null;
    }
    const subject = label ? `**${esc(label)}**` : 'You';

    const rows = await d.counts.forViewer(b.id, who, reward ? { rewardId: reward.reward_id, days, limit: 1 } : { days, limit: TOP_REWARDS });
    if (reward) {
        const n = rows[0]?.count ?? 0;
        return say(interaction, n
            ? `${subject} redeemed **${esc(reward.title)}** ${times(n)} in the last ${days} days${lastSeen(rows[0].last_at)}.`
            : `${subject} did not redeem **${esc(reward.title)}** in the last ${days} days.`);
    }
    if (!rows.length) return say(interaction, `${subject} did not redeem any rewards in the last ${days} days.`);
    const lines = rows.map((r, i) => `${i + 1}. **${esc(r.title)}**: ${times(r.count)}${lastSeen(r.last_at)}`);
    const embed = new EmbedBuilder()
        .setTitle(label ? `${esc(label)}'s top rewards`.slice(0, 256) : 'Your top rewards')
        .setDescription(lines.join('\n').slice(0, 4096))
        .setFooter({ text: `Last ${days} days · Counting started when the channel was connected · Refunded ones are not counted` });
    return interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
}

export default { category: 'community', data, execute, autocomplete };
