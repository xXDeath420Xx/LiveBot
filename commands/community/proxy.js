/**
 * /proxy — proxy members and fronting for plural systems (core/proxy; migration 564).
 *
 *   /proxy member add|edit|remove|list|info     the people who share the account: name, brackets, avatar, pronouns …
 *   /proxy front switch|add|out|clear|show|history   who is at the front (several can co-front)
 *   /proxy autoproxy                            off · front (whoever fronts first) · latch (whoever spoke last) · one member
 *   /proxy system                               system name, a tag after every name, whether others see the front
 *   /proxy whois · /proxy edit · /proxy help
 *
 * A system belongs to the account and works in every server that turned proxying on (dashboard: Proxy members). The
 * same things can be done on the website at /proxy.
 */
import { SlashCommandBuilder, EmbedBuilder, MessageFlags, PermissionFlagsBits } from 'discord.js';
import * as store from '../../core/proxy/store.js';
import { parseBrackets, bracketsLabel, frontText, cleanColor, AUTOPROXY_MODES } from '../../core/proxy/logic.js';
import { saveAvatarFromUrl, removeAvatarFile, avatarUrl } from '../../core/proxy/avatars.js';
import { whoSent, editProxied } from '../../core/proxy/proxy.js';
import { getConfig, isEnabledValue } from '../../core/feature-config.js';
import { actorIn, canReadChannel } from '../../core/staff-rights.js';

const EPHEMERAL = { flags: MessageFlags.Ephemeral };
const SITE = () => `${String(process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/$/, '')}/proxy`;
const CLEARABLE = [
    ['avatar', 'avatar_file'], ['brackets', null], ['display name', 'display_name'], ['pronouns', 'pronouns'],
    ['description', 'description'], ['colour', 'color'],
];
const BASE_COLOR = 0x8b5cf6;

const memberOpt = (o, required = true, desc = 'Which member') => o.setName('member').setDescription(desc).setRequired(required).setAutocomplete(true);
/** A subcommand whose first option is the (required) member. */
const withMember = (s) => s.addStringOption((o) => memberOpt(o));
const fieldOpts = (s) => s
    .addStringOption((o) => o.setName('brackets').setDescription('How you mark their messages, with the word text where the message goes: [text]  A: text  text -a').setMaxLength(90))
    .addAttachmentOption((o) => o.setName('avatar').setDescription('Their picture'))
    .addStringOption((o) => o.setName('avatar-url').setDescription('Or a link to their picture').setMaxLength(500))
    .addStringOption((o) => o.setName('pronouns').setDescription('Such as they/them').setMaxLength(40))
    .addStringOption((o) => o.setName('colour').setDescription('A colour for their card, such as #8b5cf6').setMaxLength(7))
    .addStringOption((o) => o.setName('description').setDescription('A few words about them').setMaxLength(1000));

export default {
    category: 'community',
    data: new SlashCommandBuilder()
        .setName('proxy')
        .setDescription('Proxy members for plural systems: post as a member, and say who is fronting')
        .addSubcommandGroup((g) => g.setName('member').setDescription('The members of your system')
            .addSubcommand((s) => fieldOpts(s.setName('add').setDescription('Add a member')
                .addStringOption((o) => o.setName('name').setDescription('Their name').setRequired(true).setMaxLength(80))))
            .addSubcommand((s) => fieldOpts(withMember(s.setName('edit').setDescription('Change a member'))
                .addStringOption((o) => o.setName('name').setDescription('A new name').setMaxLength(80)))
                .addStringOption((o) => o.setName('display-name').setDescription('The name their messages show (if not their name)').setMaxLength(80))
                .addStringOption((o) => o.setName('clear').setDescription('Remove one of their details')
                    .addChoices(...CLEARABLE.map(([label]) => ({ name: label, value: label })))))
            .addSubcommand((s) => withMember(s.setName('remove').setDescription('Remove a member'))
                .addBooleanOption((o) => o.setName('confirm').setDescription('Yes, remove them').setRequired(true)))
            .addSubcommand((s) => s.setName('list').setDescription('List the members of a system')
                .addUserOption((o) => o.setName('user').setDescription('Whose system (yours if empty)')))
            .addSubcommand((s) => withMember(s.setName('info').setDescription('A member\'s card'))
                .addUserOption((o) => o.setName('user').setDescription('Whose system (yours if empty)'))))
        .addSubcommandGroup((g) => g.setName('front').setDescription('Who is at the front')
            .addSubcommand((s) => s.setName('switch').setDescription('Set who is fronting now')
                .addStringOption((o) => o.setName('members').setDescription('Names, separated by commas').setRequired(true).setAutocomplete(true).setMaxLength(1000))
                .addBooleanOption((o) => o.setName('announce').setDescription('Say it in this channel too')))
            .addSubcommand((s) => withMember(s.setName('add').setDescription('Someone joins the front (co-fronting)'))
                .addBooleanOption((o) => o.setName('announce').setDescription('Say it in this channel too')))
            .addSubcommand((s) => withMember(s.setName('out').setDescription('Someone leaves the front'))
                .addBooleanOption((o) => o.setName('announce').setDescription('Say it in this channel too')))
            .addSubcommand((s) => s.setName('clear').setDescription('Nobody set at the front'))
            .addSubcommand((s) => s.setName('show').setDescription('Who is fronting')
                .addUserOption((o) => o.setName('user').setDescription('Whose system (yours if empty)'))
                .addBooleanOption((o) => o.setName('share').setDescription('Show it to the channel, not only you')))
            .addSubcommand((s) => s.setName('history').setDescription('Your recent switches')))
        .addSubcommand((s) => s.setName('autoproxy').setDescription('Post as a member without typing brackets')
            .addStringOption((o) => o.setName('mode').setDescription('How').setRequired(true).addChoices(
                { name: 'off', value: 'off' },
                { name: 'front: whoever is fronting first', value: 'front' },
                { name: 'latch: whoever you proxied last', value: 'latch' },
                { name: 'member: always one member', value: 'member' }))
            .addStringOption((o) => o.setName('member').setDescription('For "member": who').setAutocomplete(true)))
        .addSubcommand((s) => s.setName('system').setDescription('Your system\'s name, tag and privacy')
            .addStringOption((o) => o.setName('name').setDescription('The system\'s name').setMaxLength(100))
            .addStringOption((o) => o.setName('tag').setDescription('Added after every member\'s name, such as | The Grove (type none to remove)').setMaxLength(40))
            .addBooleanOption((o) => o.setName('public').setDescription('Others can see your members and who is fronting')))
        .addSubcommand((s) => s.setName('whois').setDescription('Who really sent a proxied message')
            .addStringOption((o) => o.setName('message').setDescription('The message link or id').setRequired(true)))
        .addSubcommand((s) => s.setName('edit').setDescription('Edit your last proxied message here (or one you link)')
            .addStringOption((o) => o.setName('text').setDescription('The new text').setRequired(true).setMaxLength(2000))
            .addStringOption((o) => o.setName('message').setDescription('The message link or id (your last one here if empty)')))
        .addSubcommand((s) => s.setName('help').setDescription('How proxy members work')),

    async autocomplete(interaction) {
        const focused = interaction.options.getFocused(true);
        let members = [];
        try { members = await store.listMembers(interaction.user.id); } catch { /* no suggestions */ }
        const raw = String(focused.value || '');
        if (focused.name === 'members') {
            const parts = raw.split(',');
            const last = parts.pop().trim().toLowerCase();
            const done = parts.map((p) => p.trim()).filter(Boolean);
            const head = done.length ? `${done.join(', ')}, ` : '';
            const choices = members.filter((m) => !done.some((d) => d.toLowerCase() === m.name.toLowerCase()))
                .filter((m) => m.name.toLowerCase().includes(last)).slice(0, 25)
                .map((m) => ({ name: `${head}${m.name}`.slice(0, 100), value: `${head}${m.name}`.slice(0, 100) }));
            return interaction.respond(choices).catch(() => {});
        }
        const q = raw.toLowerCase();
        const choices = members.filter((m) => m.name.toLowerCase().includes(q) || String(m.display_name || '').toLowerCase().includes(q))
            .slice(0, 25).map((m) => ({ name: `${m.name}${m.pronouns ? ` (${m.pronouns})` : ''}`.slice(0, 100), value: String(m.id) }));
        return interaction.respond(choices).catch(() => {});
    },

    async execute(interaction) {
        const group = interaction.options.getSubcommandGroup(false);
        const sub = interaction.options.getSubcommand();
        try {
            if (group === 'member') return await memberCommand(interaction, sub);
            if (group === 'front') return await frontCommand(interaction, sub);
            if (sub === 'autoproxy') return await autoproxyCommand(interaction);
            if (sub === 'system') return await systemCommand(interaction);
            if (sub === 'whois') return await whoisCommand(interaction);
            if (sub === 'edit') return await editCommand(interaction);
            return await helpCommand(interaction);
        } catch (err) {
            const text = err instanceof store.ProxyError || err?.code ? err.message : 'Something went wrong. Try again in a minute.';
            const payload = { content: `⚠️ ${text}`, ...EPHEMERAL };
            return interaction.deferred || interaction.replied ? interaction.editReply({ content: payload.content }) : interaction.reply(payload);
        }
    },
};

function card(m, system = null) {
    const e = new EmbedBuilder().setTitle(m.display_name && m.display_name !== m.name ? `${m.display_name} (${m.name})` : m.name)
        .setColor(m.color ? parseInt(m.color.slice(1), 16) : BASE_COLOR);
    const url = avatarUrl(m.avatar_file);
    if (url) e.setThumbnail(url);
    const fields = [];
    if (m.pronouns) fields.push({ name: 'Pronouns', value: m.pronouns, inline: true });
    if (bracketsLabel(m)) fields.push({ name: 'Brackets', value: `\`${bracketsLabel(m)}\``, inline: true });
    fields.push({ name: 'Messages', value: String(m.message_count || 0), inline: true });
    if (m.description) e.setDescription(m.description);
    if (system?.name) e.setFooter({ text: system.name });
    return e.addFields(fields);
}

async function applyAvatar(interaction, userId, member) {
    const att = interaction.options.getAttachment('avatar');
    const link = interaction.options.getString('avatar-url');
    if (!att && !link) return null;
    if (att && !/^image\//.test(att.contentType || '')) throw new store.ProxyError('not_image', 'The avatar has to be a picture.');
    const file = await saveAvatarFromUrl(userId, member.id, att ? att.url : link);
    if (member.avatar_file && member.avatar_file !== file) await removeAvatarFile(member.avatar_file);
    return file;
}

function bracketPatch(raw) {
    if (raw == null) return {};
    const b = parseBrackets(raw);
    if (!b) throw new store.ProxyError('brackets', 'Brackets need the word text where the message goes, such as [text] or A: text.');
    return { prefix: b.prefix, suffix: b.suffix };
}

async function serverNote(interaction) {
    if (!interaction.guild) return '';
    const cfg = await getConfig('proxy', interaction.guild.id).catch(() => null);
    return isEnabledValue(cfg?.enabled) ? '' : '\n-# Proxying is off in this server: an admin can turn it on in the dashboard (Proxy members).';
}

async function memberCommand(interaction, sub) {
    const me = interaction.user.id;
    if (sub === 'add') {
        await interaction.deferReply(EPHEMERAL);
        const fields = {
            name: interaction.options.getString('name'),
            pronouns: interaction.options.getString('pronouns'),
            description: interaction.options.getString('description'),
            ...bracketPatch(interaction.options.getString('brackets')),
        };
        const colour = interaction.options.getString('colour');
        if (colour) { if (!cleanColor(colour)) throw new store.ProxyError('colour', 'A colour looks like #8b5cf6.'); fields.color = colour; }
        let m = await store.addMember(me, fields);
        try {
            const file = await applyAvatar(interaction, me, m);
            if (file) m = await store.updateMember(me, m.id, { avatar_file: file });
        } catch (err) {
            return interaction.editReply({ content: `✅ Added **${m.name}**, but not the avatar: ${err.message}`, embeds: [card(m)] });
        }
        const how = bracketsLabel(m) ? `Type \`${bracketsLabel(m).replace('text', 'hello')}\` to post as them.` : 'Give them brackets with `/proxy member edit` to post as them.';
        return interaction.editReply({ content: `✅ Added **${m.name}**. ${how}${await serverNote(interaction)}`, embeds: [card(m)] });
    }
    if (sub === 'edit') {
        await interaction.deferReply(EPHEMERAL);
        const current = await store.findMember(me, interaction.options.getString('member'));
        if (!current) throw new store.ProxyError('not_found', 'That member is not in your system.');
        const patch = { ...bracketPatch(interaction.options.getString('brackets')) };
        for (const [opt, col] of [['name', 'name'], ['display-name', 'display_name'], ['pronouns', 'pronouns'], ['description', 'description']]) {
            const v = interaction.options.getString(opt);
            if (v != null) patch[col] = v;
        }
        const colour = interaction.options.getString('colour');
        if (colour) { if (!cleanColor(colour)) throw new store.ProxyError('colour', 'A colour looks like #8b5cf6.'); patch.color = colour; }
        const clear = interaction.options.getString('clear');
        if (clear) {
            const col = CLEARABLE.find(([label]) => label === clear)?.[1];
            if (clear === 'brackets') { patch.prefix = null; patch.suffix = null; } else if (col) patch[col] = null;
            if (clear === 'avatar' && current.avatar_file) await removeAvatarFile(current.avatar_file);
        }
        const file = await applyAvatar(interaction, me, current);
        if (file) patch.avatar_file = file;
        if (!Object.keys(patch).length) return interaction.editReply({ content: 'Nothing to change: pick at least one detail.' });
        const m = await store.updateMember(me, current.id, patch);
        return interaction.editReply({ content: `✅ Updated **${m.name}**.`, embeds: [card(m)] });
    }
    if (sub === 'remove') {
        if (!interaction.options.getBoolean('confirm')) return interaction.reply({ content: 'Nothing removed (confirm was not set).', ...EPHEMERAL });
        const m = await store.deleteMember(me, interaction.options.getString('member'));
        if (m.avatar_file) await removeAvatarFile(m.avatar_file);
        return interaction.reply({ content: `🗑️ Removed **${m.name}** from your system.`, ...EPHEMERAL });
    }
    const target = interaction.options.getUser('user') || interaction.user;
    const own = target.id === me;
    const system = await store.getSystem(target.id);
    if (!own && (!system || !system.front_public)) return interaction.reply({ content: `${target} has no public system.`, allowedMentions: { parse: [] }, ...EPHEMERAL });
    if (sub === 'info') {
        const m = await store.findMember(target.id, interaction.options.getString('member'));
        if (!m) return interaction.reply({ content: 'No member by that name.', ...EPHEMERAL });
        return interaction.reply({ embeds: [card(m, system)], ...EPHEMERAL });
    }
    const members = await store.listMembers(target.id);
    if (!members.length) {
        return interaction.reply({ content: own ? `You have no members yet. Add one with \`/proxy member add\`, or on ${SITE()}.` : `${target} has no members.`,
            allowedMentions: { parse: [] }, ...EPHEMERAL });
    }
    const lines = members.map((m) => `**${m.name}**${m.pronouns ? ` (${m.pronouns})` : ''}${bracketsLabel(m) ? ` · \`${bracketsLabel(m)}\`` : ''}`);
    let text = '';
    let shown = 0;
    for (const l of lines) { if (text.length + l.length > 3800) break; text += `${l}\n`; shown++; }
    if (shown < lines.length) text += `…and ${lines.length - shown} more: ${SITE()}`;
    const e = new EmbedBuilder().setTitle(system?.name || (own ? 'Your system' : `${target.username}'s system`))
        .setDescription(text).setColor(BASE_COLOR).setFooter({ text: `${members.length} member${members.length === 1 ? '' : 's'}` });
    return interaction.reply({ embeds: [e], ...EPHEMERAL });
}

function namesToIds(members, raw) {
    const want = String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
    const ids = []; const unknown = [];
    for (const w of want) {
        const m = members.find((x) => String(x.id) === w) || members.find((x) => x.name.toLowerCase() === w.toLowerCase())
            || members.find((x) => String(x.display_name || '').toLowerCase() === w.toLowerCase());
        if (m) ids.push(m.id); else unknown.push(w);
    }
    return { ids, unknown };
}

async function frontReply(interaction, fronters, verb) {
    const who = frontText(fronters);
    const text = who ? `${verb}: **${who}** at the front.` : 'Nobody is set at the front now.';
    const announce = interaction.options.getBoolean('announce');
    if (announce && interaction.channel) {
        await interaction.reply({ content: `🔄 ${interaction.user} switched. ${who ? `Fronting: **${who}**` : 'Nobody is set at the front.'}`, allowedMentions: { parse: [] } });
        return;
    }
    await interaction.reply({ content: `🔄 ${text}`, ...EPHEMERAL });
}

async function frontCommand(interaction, sub) {
    const me = interaction.user.id;
    if (sub === 'switch') {
        const members = await store.listMembers(me);
        const { ids, unknown } = namesToIds(members, interaction.options.getString('members'));
        if (unknown.length) return interaction.reply({ content: `Not in your system: ${unknown.map((u) => `**${u.slice(0, 40)}**`).join(', ')}.`, ...EPHEMERAL });
        return frontReply(interaction, await store.setFront(me, ids), 'Switched');
    }
    if (sub === 'add' || sub === 'out') {
        const m = await store.findMember(me, interaction.options.getString('member'));
        if (!m) throw new store.ProxyError('not_found', 'That member is not in your system.');
        const f = sub === 'add' ? await store.addFront(me, m.id) : await store.removeFront(me, m.id);
        return frontReply(interaction, f, sub === 'add' ? `${m.name} joined` : `${m.name} left`);
    }
    if (sub === 'clear') return frontReply(interaction, await store.clearFront(me), 'Cleared');
    if (sub === 'history') {
        const rows = await store.recentSwitches(me, 15);
        if (!rows.length) return interaction.reply({ content: 'No switches yet.', ...EPHEMERAL });
        const lines = rows.map((r) => `<t:${Math.floor(new Date(r.switched_at).getTime() / 1000)}:R> · ${r.member_names || '*nobody*'}`);
        return interaction.reply({ embeds: [new EmbedBuilder().setTitle('Recent switches').setDescription(lines.join('\n')).setColor(BASE_COLOR)], ...EPHEMERAL });
    }
    // show
    const target = interaction.options.getUser('user') || interaction.user;
    const own = target.id === me;
    const front = await store.publicFront(target.id, { includePrivate: own });
    if (!front) return interaction.reply({ content: `${target} does not share who is fronting.`, allowedMentions: { parse: [] }, ...EPHEMERAL });
    const who = frontText(front.members);
    const since = front.since ? ` (since <t:${Math.floor(new Date(front.since).getTime() / 1000)}:R>)` : '';
    const e = new EmbedBuilder().setColor(front.members[0]?.color ? parseInt(front.members[0].color.slice(1), 16) : BASE_COLOR)
        .setTitle(front.system?.name ? `${front.system.name}: fronting` : 'Fronting')
        .setDescription(who ? `**${who}**${since}` : `Nobody is set at the front${since}.`);
    const pic = avatarUrl(front.members[0]?.avatar_file);
    if (pic) e.setThumbnail(pic);
    const share = interaction.options.getBoolean('share');
    return interaction.reply({ embeds: [e], ...(share ? {} : EPHEMERAL) });
}

async function autoproxyCommand(interaction) {
    const me = interaction.user.id;
    const mode = interaction.options.getString('mode');
    if (!AUTOPROXY_MODES.includes(mode)) throw new store.ProxyError('mode', 'Pick off, front, latch or member.');
    const patch = { autoproxy_mode: mode };
    if (mode === 'member') {
        const m = await store.findMember(me, interaction.options.getString('member'));
        if (!m) throw new store.ProxyError('not_found', 'For "member", pick who with the member option.');
        patch.autoproxy_member_id = m.id;
    }
    if (mode === 'latch') patch.latch_member_id = null;
    await store.updateSystem(me, patch);
    const words = {
        off: 'Autoproxy is off: only messages in brackets are proxied.',
        front: 'Autoproxy follows the front: your messages post as whoever is fronting first (`/proxy front switch`).',
        latch: 'Autoproxy latches: after you proxy someone with brackets, your next messages keep posting as them.',
        member: 'Autoproxy is on for one member: every message posts as them unless you use other brackets.',
    };
    return interaction.reply({ content: `✅ ${words[mode]}\n-# Start a message with \\ to send it as yourself; \\\\ also lets go of the latch.${await serverNote(interaction)}`, ...EPHEMERAL });
}

async function systemCommand(interaction) {
    const me = interaction.user.id;
    const patch = {};
    const name = interaction.options.getString('name');
    const tag = interaction.options.getString('tag');
    const pub = interaction.options.getBoolean('public');
    if (name != null) patch.name = name;
    if (tag != null) patch.tag = /^none$/i.test(tag.trim()) ? null : tag;
    if (pub != null) patch.front_public = pub;
    const s = Object.keys(patch).length ? await store.updateSystem(me, patch) : await store.ensureSystem(me);
    const members = await store.listMembers(me);
    const e = new EmbedBuilder().setTitle(s.name || 'Your system').setColor(BASE_COLOR).addFields(
        { name: 'Members', value: String(members.length), inline: true },
        { name: 'Tag', value: s.tag ? `\`${s.tag}\`` : 'none', inline: true },
        { name: 'Autoproxy', value: s.autoproxy_mode, inline: true },
        { name: 'Others can see', value: s.front_public ? 'members and front' : 'nothing', inline: true },
    ).setFooter({ text: `Manage it on the website too: ${SITE()}` });
    return interaction.reply({ embeds: [e], ...EPHEMERAL });
}

function messageIdOf(raw) {
    const s = String(raw || '').trim();
    const link = /channels\/\d+\/\d+\/(\d{15,22})/.exec(s);
    if (link) return link[1];
    return /^\d{15,22}$/.test(s) ? s : null;
}

/** A message id opens nothing by itself: the person asking has to be able to read the channel the message is in, also in a direct message. */
async function canSee(interaction, row) {
    const guild = interaction.guild?.id === row.guild_id ? interaction.guild
        : (global.botManager?.getClientForGuild?.(row.guild_id) ?? interaction.client).guilds.cache.get(row.guild_id);
    return !!guild && canReadChannel(await actorIn(guild, interaction.user.id), row.thread_id || row.channel_id);
}

async function whoisCommand(interaction) {
    const id = messageIdOf(interaction.options.getString('message'));
    if (!id) return interaction.reply({ content: 'Paste the message link (right-click it, Copy Message Link) or its id.', ...EPHEMERAL });
    const row = await whoSent(id);
    if (!row || (interaction.guild && row.guild_id !== interaction.guild.id) || !(await canSee(interaction, row))) {
        return interaction.reply({ content: 'That is not a proxied message CertiFried knows about (they are kept for 90 days).', ...EPHEMERAL });
    }
    const sender = await interaction.client.users.fetch(row.user_id).catch(() => null);
    return interaction.reply({ content: `That message was sent by <@${row.user_id}>${sender ? ` (${sender.username})` : ''} as **${row.member_name}**.`,
        allowedMentions: { parse: [] }, ...EPHEMERAL });
}

async function editCommand(interaction) {
    const me = interaction.user.id;
    const linked = interaction.options.getString('message');
    let row;
    if (linked) {
        const id = messageIdOf(linked);
        row = id ? await whoSent(id) : null;
        if (!row) throw new store.ProxyError('not_found', 'That is not a proxied message CertiFried knows about.');
        if (row.user_id !== me) throw new store.ProxyError('not_yours', 'You can only edit your own proxied messages.');
        if (!(await canSee(interaction, row))) throw new store.ProxyError('not_there', 'You can only edit a message in a channel you can still read.');
    } else {
        row = await store.lastMessage(me, interaction.channelId);
        if (!row) throw new store.ProxyError('not_found', 'You have no proxied message here from the last day.');
    }
    const member = interaction.guild?.members?.me;
    if (member && !interaction.channel?.permissionsFor(member)?.has(PermissionFlagsBits.ManageWebhooks) && !interaction.channel?.parent?.permissionsFor(member)?.has(PermissionFlagsBits.ManageWebhooks)) {
        throw new store.ProxyError('perms', 'CertiFried needs Manage Webhooks here to edit it.');
    }
    await editProxied(interaction.client, row, interaction.options.getString('text'));
    return interaction.reply({ content: '✅ Edited.', ...EPHEMERAL });
}

async function helpCommand(interaction) {
    const e = new EmbedBuilder().setTitle('Proxy members').setColor(BASE_COLOR).setDescription([
        'For plural systems: post as one of the people who share your account, under their own name and picture, and let others see who is fronting.',
        '',
        '**1.** `/proxy member add name:Ash brackets:[text] avatar:` adds a member.',
        '**2.** Type `[hello]` and CertiFried posts **hello** as Ash, and deletes your message.',
        '**3.** `/proxy front switch members:Ash, Rowan` says who is fronting; `/proxy front show` tells anyone who asks.',
        '**4.** `/proxy autoproxy` posts as the front (or one member) without brackets. Start a message with \\ to send it as yourself.',
        '',
        'React ❌ to one of your proxied messages to delete it, ❓ to get a DM saying who sent one. `/proxy edit` changes your last one.',
        `Everything is on the website as well: ${SITE()}`,
    ].join('\n')).setFooter({ text: 'Servers turn proxying on in the dashboard (Proxy members). Moderators can always see the real account.' });
    return interaction.reply({ embeds: [e], ...EPHEMERAL });
}
