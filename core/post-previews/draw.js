/*
 * A message as the bot sends it (content, embeds, components, files) as plain JSON for /js/cf-msgpreview.js, with the names of the
 * channels, roles and members in it, and with its uploaded pictures inside.
 */
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import logger from '../../utils/logger.js';
import { mentionNames, mentionedUserIds } from '../embed-user-names.js';
import { channelName } from '../hidden-channels.js';

const json = (x) => (typeof x?.toJSON === 'function' ? x.toJSON() : x);
const PICTURE = /\.(png|jpe?g|webp|gif)$/i;
const WIDTH = 1040;   // twice what Discord shows, enough for a sharp picture on any screen
const STYLES = { 1: 'primary', 2: 'secondary', 3: 'success', 4: 'danger' };   // 5 is a link, which the page draws when there is no style

/** An uploaded picture as a data: address, small enough for a phone. null when it is none, or cannot be read. */
async function pictureOf(file) {
    const source = file?.attachment ?? file;
    if (typeof source === 'string' && /^https?:\/\//.test(source)) return source;
    try {
        const bytes = Buffer.isBuffer(source) ? source : await readFile(source);
        const small = await sharp(bytes).resize({ width: WIDTH, withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
        return `data:image/webp;base64,${small.toString('base64')}`;
    } catch (error) {
        logger.debug(`[PostPreview] picture left out: ${error.message}`);
        return null;
    }
}

async function names(guild, text) {
    const found = (re, name) => Object.fromEntries([...new Set([...text.matchAll(re)].map((m) => m[1]))].map((id) => [id, name(id)]).filter(([, n]) => n));
    return {
        channels: found(/<#(\d{17,20})>/g, (id) => channelName(guild.channels.cache.get(id))),
        roles: found(/<@&(\d{17,20})>/g, (id) => { const r = guild.roles.cache.get(id); return r && { name: r.name, color: r.hexColor }; }),
        users: await mentionNames(guild, mentionedUserIds(text)),
    };
}

function emojiOf(emoji) {
    if (!emoji) return null;
    return emoji.id ? `<${emoji.animated ? 'a' : ''}:${emoji.name || 'emoji'}:${emoji.id}>` : emoji.name ?? null;
}

/**
 * @param {{ as?: { username, avatarURL }|null, picture?: string, reactions?: string[] }} [how]  see core/post-previews/index.js
 * @returns {Promise<{ username, avatarUrl, content, embeds, attachments, poll, buttons, selects, reactions, names }>}
 */
export async function drawn(guild, message, { as = null, picture: stand = null, reactions = [] } = {}) {
    const me = guild.members.me;
    const files = await Promise.all((message.files ?? []).map(async (f) => ({ name: f?.name ?? 'file', url: PICTURE.test(f?.name ?? '') ? await pictureOf(f) : null })));
    const inEmbeds = new Set();
    const picture = (media) => {
        const name = /^attachment:\/\/(.+)$/.exec(media?.url ?? '')?.[1];
        if (!name) return media?.url ? { url: media.url } : null;
        inEmbeds.add(name);
        return { url: files.find((f) => f.name === name)?.url ?? null, placeholder: 'Picture' };
    };
    const embeds = (message.embeds ?? []).map(json).map((e) => ({
        color: e.color ?? null, title: e.title, url: e.url, description: e.description, fields: e.fields,
        author: e.author ? { name: e.author.name, iconUrl: e.author.icon_url } : null,
        footer: e.footer ? { text: e.footer.text } : null,
        thumbnail: picture(e.thumbnail), image: picture(e.image), timestamp: e.timestamp ?? null,
    }));
    if (stand && embeds[0] && !embeds[0].image) embeds[0].image = { placeholder: stand };
    const parts = (message.components ?? []).map(json).flatMap((row) => row.components ?? []);
    const content = message.content ?? '';
    return {
        username: as?.username || me?.displayName || 'CertiFried', avatarUrl: as?.avatarURL || me?.displayAvatarURL?.({ size: 64 }) || null,
        content, embeds,
        attachments: files.filter((f) => !inEmbeds.has(f.name)).map((f) => ({ url: f.url, placeholder: f.name })),
        poll: message.poll ? {
            question: message.poll.question?.text ?? '', hours: message.poll.duration ?? 24, multi: !!message.poll.allowMultiselect,
            answers: (message.poll.answers ?? []).map((a) => ({ text: a.text ?? '', emoji: typeof a.emoji === 'string' ? a.emoji : emojiOf(a.emoji) })),
        } : null,
        buttons: parts.filter((c) => c.type === 2).map((c) => ({ label: c.label ?? '', style: STYLES[c.style] ?? null, emoji: emojiOf(c.emoji) })),
        selects: parts.filter((c) => c.type !== 2).map((c) => c.placeholder ?? 'Choose'),
        reactions: reactions.map((emoji) => ({ emoji, count: 1 })),
        names: await names(guild, JSON.stringify([content, embeds])),
    };
}
