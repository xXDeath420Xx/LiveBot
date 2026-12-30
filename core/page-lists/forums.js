/* Forum channels page: the rules of each forum, by the same functions as /utilities forum (core/forum-manager.js). */
import { ChannelType } from 'discord.js';
import { ARCHIVE_LABELS, forumRules, removeForumRules, saveForumRules } from '../forum-manager.js';
import { NO_BOT, channelName, no, yes } from './words.js';

const GONE = 'That forum is not on the list any more. Reload the page.';
const forumsOf = (guild) => [...(guild?.channels?.cache?.values() ?? [])].filter((c) => c.type === ChannelType.GuildForum);
const rowOf = async (guildId, id) => (await forumRules(guildId)).find((r) => String(r.id) === String(id));
const nameOf = (guild, id) => (guild && !guild.channels.cache.has(String(id)) ? 'A forum that is gone' : channelName(guild, id));

/** The forums that have no rules yet, as choices of the Add form. */
async function free({ guildId, guild }) {
    const taken = new Set((await forumRules(guildId)).map((r) => String(r.forum_channel_id)));
    return forumsOf(guild).filter((c) => !taken.has(c.id)).map((c) => ({ value: c.id, label: `#${c.name}` }));
}

export default {
    async rows({ guildId, guild }) {
        return (await forumRules(guildId)).map((r) => {
            const facts = [
                Number(r.require_tag) ? 'Needs a tag' : null, Number(r.default_slowmode) ? `Slowmode ${r.default_slowmode} seconds` : null,
                ARCHIVE_LABELS[r.default_auto_archive] ? `Archived after ${ARCHIVE_LABELS[r.default_auto_archive]}` : null,
                Number(r.auto_lock_on_archive) ? 'Locked when archived' : null, r.default_reaction_emoji ? `Reacts with ${r.default_reaction_emoji}` : null,
            ];
            const here = !guild || guild.channels.cache.has(String(r.forum_channel_id));
            return {
                id: r.id, name: nameOf(guild, r.forum_channel_id), state: here ? null : ['Gone', 'bad'], facts: facts.some(Boolean) ? facts : ['No rule set'],
                can: here ? ['edit', 'remove'] : ['remove'],
                values: {
                    require_tag: Number(r.require_tag) ? 1 : 0, default_slowmode: Number(r.default_slowmode) || 0,
                    default_auto_archive: ARCHIVE_LABELS[r.default_auto_archive] ? String(r.default_auto_archive) : '0',
                    auto_lock_on_archive: Number(r.auto_lock_on_archive) ? 1 : 0, default_reaction_emoji: r.default_reaction_emoji || '',
                },
            };
        });
    },
    async addOff(ctx) {
        if (!ctx.guild) return NO_BOT;
        if ((await free(ctx)).length) return null;
        return forumsOf(ctx.guild).length ? 'Every forum of this server is on the list.' : 'This server has no forum channel the bot can see.';
    },
    options: async (ctx) => ({ forum_channel_id: await free(ctx) }),
    async add({ guild }, { forum_channel_id, ...rules }) {
        const forum = guild?.channels.cache.get(String(forum_channel_id));
        if (!forum) return no(NO_BOT);
        const r = await saveForumRules(forum, rules);
        return r.error ? no(r.error) : yes('Added. The rules count for new posts from now on.', `Added rules for the forum #${forum.name}`);
    },
    async edit({ guildId, guild }, id, rules) {
        const row = await rowOf(guildId, id), forum = row && guild?.channels.cache.get(String(row.forum_channel_id));
        if (!forum) return no(row && !guild ? NO_BOT : GONE);
        const r = await saveForumRules(forum, rules);
        return r.error ? no(r.error) : yes('Saved. The rules count for new posts from now on.', `Changed the rules of the forum #${forum.name}`);
    },
    async remove({ guildId, guild }, id) {
        const row = await rowOf(guildId, id);
        return row && await removeForumRules(guildId, row.forum_channel_id)
            ? yes('Removed. New posts there are left alone.', `Removed the rules of ${nameOf(guild, row.forum_channel_id)}`) : no(GONE);
    },
};
