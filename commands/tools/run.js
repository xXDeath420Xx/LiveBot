import { SlashCommandBuilder, Collection } from 'discord.js';
import {
    listCommandPaths, isTextOnlyPath, runUniversalCommand, describePath, resolve, ensureIndex, scopedCommandOf,
} from '../../core/universal-commands.js';
import { isScopedCommandAvailable } from '../../core/guild-scoped-access.js';
import { adultRefusal } from '../../core/adult-channels.js';
import logger from '../../utils/logger.js';

/**
 * /run — the typed (text) commands in Discord's / menu.
 *
 * About 40 command trees (/voice, /tools, /server, /pokemon …) are served as text only: they are typed as a
 * message and never registered with Discord, so nobody finds them by browsing the / menu. /run is one slash
 * command whose autocomplete searches all of them; picking one runs it through the same bridge a typed
 * message uses (core/universal-commands.js runUniversalCommand), so permissions, per-server restrictions,
 * cooldowns, feature switches and usage tracking are exactly the same as typing it.
 */

const OPTION_TYPES = { 3: 'text', 4: 'whole number', 5: 'yes/no', 6: 'member', 7: 'channel', 8: 'role', 9: 'member or role', 10: 'number', 11: 'file' };
const LIST_TTL_MS = 5 * 60_000;
let listCache = null;

const clip = (s, n = 100) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** The description of one chat path ("voice stay") from its command's JSON. */
export function descriptionOf(json, path) {
    const words = String(path).split(' ').slice(1);
    let node = json;
    for (const w of words) {
        const next = (node?.options ?? []).find(o => o.name === w && (o.type === 1 || o.type === 2));
        if (!next) break;
        node = next;
    }
    return node?.description || json?.description || '';
}

/** Every text-only path as { form, path, command, description }: `form` is what a member types, without "/". */
function textEntries(client) {
    const size = client?.commands?.size ?? 0;
    if (listCache && listCache.size === size && Date.now() - listCache.at < LIST_TTL_MS) return listCache.list;
    ensureIndex(client);
    const list = [];
    for (const p of listCommandPaths()) {
        if (!isTextOnlyPath(p.path)) continue;
        const command = client.commands.get(p.command);
        if (!command) continue;
        let json = null;
        try { json = command.data.toJSON(); } catch { continue; }
        const form = (describePath(p.path).text || `/${p.path}`).replace(/^\//, '');
        list.push({
            form, path: p.path, command: p.command,
            description: descriptionOf(json, p.path),
            perms: json.default_member_permissions ?? null,
            scoped: !!command.guildScoped,
        });
    }
    list.sort((a, b) => a.form.localeCompare(b.form));
    listCache = { at: Date.now(), size, list };
    return list;
}

/**
 * Rank entries for what was typed: the form starting with it first, then a word of it starting with it, then
 * the words appearing anywhere (form or description). Blank input lists the forms alphabetically.
 */
export function rankCommands(entries, typed, limit = 25) {
    const q = String(typed ?? '').toLowerCase().replace(/^[/!]/, '').trim();
    if (!q) return entries.slice(0, limit);
    const terms = q.split(/\s+/);
    const scored = [];
    for (const e of entries) {
        const form = e.form.toLowerCase();
        const hay = `${form} ${String(e.description).toLowerCase()}`;
        if (!terms.every(t => hay.includes(t))) continue;
        let score = 3;
        if (form.startsWith(q)) score = 0;
        else if (form.split(' ').some(w => w.startsWith(terms[0]))) score = 1;
        else if (form.includes(terms[0])) score = 2;
        scored.push([score, e]);
    }
    scored.sort((a, b) => a[0] - b[0] || a[1].form.length - b[1].form.length || a[1].form.localeCompare(b[1].form));
    return scored.slice(0, limit).map(([, e]) => e);
}

/** Option names already given in `typed` (`channel:#x off:true` → channel, off). */
function givenNames(typed) {
    return new Set([...String(typed).matchAll(/(?:^|\s)([a-z0-9_-]+):/gi)].map(m => m[1].toLowerCase()));
}

/**
 * Suggestions for the "with" box: what was typed so far (run it as it is) followed by the options not yet
 * given, each one appended as `name:` so the member keeps typing its value. A yes/no option is offered as
 * `name:true`, an option with fixed choices as each choice.
 */
export function suggestOptions(optionDefs, typed, limit = 25) {
    const t = String(typed ?? '').trim();
    const out = [];
    if (t) out.push({ name: clip(`Run with: ${t}`), value: clip(t, 1000) });
    const given = givenNames(t);
    const base = t ? `${t} ` : '';
    for (const o of optionDefs ?? []) {
        if (out.length >= limit) break;
        if (given.has(o.name) || o.type === 11) continue;
        const kind = OPTION_TYPES[o.type] || 'value';
        const req = o.required ? 'required' : 'optional';
        if (Array.isArray(o.choices) && o.choices.length) {
            for (const c of o.choices) {
                if (out.length >= limit) break;
                const value = `${base}${o.name}:${String(c.value).includes(' ') ? `"${c.value}"` : c.value}`;
                out.push({ name: clip(`${o.name}: ${c.name} (${req})`), value: clip(value, 1000) });
            }
            continue;
        }
        const value = o.type === 5 ? `${base}${o.name}:true` : `${base}${o.name}:`;
        out.push({ name: clip(`${o.name}: ${o.description || kind} (${kind}, ${req})`), value: clip(value, 1000) });
    }
    return out;
}

/** Ids of the user, channel and role mentions written in `text`. */
export function mentionIdsOf(text) {
    const s = String(text ?? '');
    return {
        users: [...s.matchAll(/<@!?(\d{17,20})>/g)].map(m => m[1]),
        channels: [...s.matchAll(/<#(\d{17,20})>/g)].map(m => m[1]),
        roles: [...s.matchAll(/<@&(\d{17,20})>/g)].map(m => m[1]),
    };
}

/** A reply payload without the bits an edited slash reply cannot take. */
export function editablePayload(options) {
    const o = typeof options === 'string' ? { content: options } : { ...(options || {}) };
    delete o.ephemeral;
    delete o.fetchReply;
    delete o.withResponse;
    if (o.flags != null) {
        const f = Number(o.flags) || 0;
        const rest = f & ~64;
        if (rest) o.flags = rest; else delete o.flags;
    }
    return o;
}

/**
 * A stand-in for the chat message the bridge expects, backed by this interaction: its first reply fills the
 * deferred slash reply, later ones are follow-ups. Mentions resolve from the caches, as the bridge's own
 * option resolver does for names.
 */
export function messageShim(interaction, text, files = []) {
    const ids = mentionIdsOf(text);
    const guild = interaction.guild;
    const users = new Collection();
    for (const id of ids.users) {
        const u = interaction.client.users.cache.get(id) ?? guild?.members.cache.get(id)?.user;
        if (u) users.set(id, u);
    }
    const channels = new Collection();
    for (const id of ids.channels) { const c = guild?.channels.cache.get(id); if (c) channels.set(id, c); }
    const roles = new Collection();
    for (const id of ids.roles) { const r = guild?.roles.cache.get(id); if (r) roles.set(id, r); }
    const attachments = new Collection(files.filter(Boolean).map(f => [f.id, f]));

    const shim = {
        id: interaction.id,
        content: `/${text}`,
        author: interaction.user,
        member: interaction.member,
        guild,
        guildId: interaction.guildId,
        channel: interaction.channel,
        channelId: interaction.channelId,
        showsThinking: true,
        client: interaction.client,
        createdTimestamp: interaction.createdTimestamp,
        mentions: { users, channels, roles, everyone: false },
        attachments,
        replies: 0,
        /** An answer for this person only, in place of the one everybody would see. */
        async refuse(payload) {
            shim.replies++;
            await interaction.deleteReply().catch(() => {});
            await interaction.followUp(payload).catch(() => {});
        },
        async reply(options) {
            const payload = editablePayload(options);
            if (payload.allowedMentions) {
                payload.allowedMentions = { ...payload.allowedMentions };
                delete payload.allowedMentions.repliedUser;
            }
            shim.replies++;
            const first = shim.replies === 1;
            const msg = first ? await interaction.editReply(payload) : await interaction.followUp(payload);
            // Edit and delete through the interaction, not the channel: it works without channel permissions.
            if (msg && typeof msg === 'object') {
                const target = first ? '@original' : msg.id;
                msg.edit = p => interaction.editReply({ ...editablePayload(p), message: target });
                msg.delete = () => interaction.deleteReply(target);
            }
            return msg;
        },
    };
    return shim;
}

async function allowedFor(interaction, entries) {
    const perms = interaction.memberPermissions;
    const scopedOk = new Map();
    const out = [];
    for (const e of entries) {
        if (e.perms && perms && !perms.has(BigInt(e.perms))) continue;
        if (e.scoped) {
            if (!scopedOk.has(e.command)) {
                scopedOk.set(e.command, await isScopedCommandAvailable(interaction.client, interaction.guildId, e.command).catch(() => false));
            }
            if (!scopedOk.get(e.command)) continue;
        }
        out.push(e);
    }
    return out;
}

export default {
    category: 'tools',
    cooldown: 3,
    data: new SlashCommandBuilder()
        .setName('run')
        .setDescription('Find and run any command you can type as a message (/voice, /tools, /pokemon …)')
        .setDMPermission(false)
        .addStringOption(o => o
            .setName('command')
            .setDescription('Start typing to search, e.g. "voice stay" or "translate"')
            .setRequired(true)
            .setMaxLength(100)
            .setAutocomplete(true))
        .addStringOption(o => o
            .setName('with')
            .setDescription('The rest of the command: the box suggests its options as you type')
            .setMaxLength(1000)
            .setAutocomplete(true))
        .addAttachmentOption(o => o
            .setName('file')
            .setDescription('A file, for commands that take one')),

    async autocomplete(interaction) {
        const focused = interaction.options.getFocused(true);
        try {
            if (focused.name === 'command') {
                const all = await allowedFor(interaction, textEntries(interaction.client));
                const picks = rankCommands(all, focused.value);
                return interaction.respond(picks.map(e => ({
                    name: clip(e.description ? `/${e.form} — ${e.description}` : `/${e.form}`),
                    value: clip(e.form),
                })));
            }
            const form = String(interaction.options.getString('command') ?? '').replace(/^[/!]/, '').trim();
            ensureIndex(interaction.client);
            const hit = form ? resolve(form.split(/\s+/)) : null;
            return interaction.respond(hit?.entry ? suggestOptions(hit.entry.options, focused.value) : []);
        } catch (err) {
            logger.warn(`[run] autocomplete failed: ${err.message}`);
            return interaction.respond([]).catch(() => {});
        }
    },

    async execute(interaction) {
        if (!interaction.guild) {
            return interaction.reply({ content: '`/run` works inside a server.', ephemeral: true });
        }
        const form = String(interaction.options.getString('command', true)).replace(/^[/!]/, '').trim();
        const extra = String(interaction.options.getString('with') ?? '').trim();
        const text = [form, extra].filter(Boolean).join(' ');
        const tokens = text.split(/\s+/).filter(Boolean);
        if (!tokens.length) {
            return interaction.reply({ content: 'Pick a command from the list first.', ephemeral: true });
        }

        // Said here and not by the bridge, whose answer goes into the channel: only the member needs to read it.
        ensureIndex(interaction.client);
        const scoped = scopedCommandOf(resolve(tokens))?.data.name;
        const adultOnly = adultRefusal(scoped, interaction.channel);
        if (adultOnly && await isScopedCommandAvailable(interaction.client, interaction.guildId, scoped)) {
            return interaction.reply({ content: adultOnly, ephemeral: true });
        }

        await interaction.deferReply();
        const file = interaction.options.getAttachment('file');
        const shim = messageShim(interaction, text, file ? [file] : []);
        let handled = false;
        try {
            handled = await runUniversalCommand(shim, tokens, '/', { textOnly: true });
        } catch (err) {
            logger.error(`[run] ${text} failed: ${err.message}`, { stack: err.stack, guildId: interaction.guildId });
            if (!shim.replies) await interaction.editReply('Something went wrong running that command.').catch(() => {});
            return;
        }
        if (!handled) {
            const slash = describePath(form).slash;
            const msg = slash
                ? `\`/${form}\` is a normal slash command: pick \`${slash}\` from the / menu.`
                : `I couldn't find \`/${clip(form, 60)}\`. Start typing in the **command** box and pick one from the list, or try \`/help\`.`;
            await interaction.editReply(msg).catch(() => {});
            return;
        }
        // The command answered some other way (a message in the channel, a DM): don't leave "thinking…" behind.
        if (!shim.replies) await interaction.editReply(`Ran \`/${clip(text, 80)}\`.`).catch(() => {});
    },
};
