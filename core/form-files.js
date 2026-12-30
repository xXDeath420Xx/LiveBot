/**
 * Pictures and files people send with a form (question type 'file', core/form-questions.js).
 *
 * Discord hands them over with the pop-up. The bot posts them again where the answers go and keeps no copy, so exactly the people
 * who can see the answers can see the files:
 *   a ticket's form     in the ticket, under its first message
 *   a form of its own   in the channel its responses go to, under the response; without one, with the DM to each recipient
 * What is saved is the names of the files, and for a response a link to that post. A form whose responses are only on the dashboard
 * has no such place (takesFiles) and asks for a link instead, and so does the application page on the website: nobody uploads to us.
 *
 * An upload is { name, size, url } (uploadsOf in core/form-questions.js); `uploads` below is a list of { question, files: [upload] }.
 */
import { AttachmentBuilder, escapeMarkdown } from 'discord.js';
import logger from '../utils/logger.js';
import { fetchBounded } from './evidence-capture.js';
import { packBatches } from './evidence-helpers.js';
import { parseRecipients } from './form-dm.js';
import { uploadLimit } from './upload-limit.js';

const DOWNLOAD_MS = 60_000;

/** Can this form take files at all? `panelId`: the ticket panel it was opened from; a channel that is not on `guild` is none. */
export function takesFiles(form, panelId = null, guild = null) {
    const channel = form.submit_channel_id && (!guild?.channels?.cache || guild.channels.cache.has(String(form.submit_channel_id)));
    return !!(panelId || channel || (Number(form.dm_on_submit ?? 1) && parseRecipients(form.dm_user_ids).length));
}

/** The largest file the bot can post in this server, or in a direct message without one: Discord's limit, with room for the rest of the request. */
export const postLimit = (guild = null) => Math.floor(uploadLimit(guild) * 0.95);

/** One sentence for each file the bot could not post again. */
export function tooLarge(files, limit) {
    const mb = Math.floor(limit / 1048576);
    return files.filter((f) => f.size > limit).map((f) => `**${escapeMarkdown(f.name)}** is too large. Discord lets a bot post files of up to ${mb} MB here, so send a smaller one or a link to it.`);
}

/**
 * Post uploads with the question they answer. A file that is gone or refused does not hold up the others.
 * @param {{ send: Function }} target  a channel or a user
 * @param {{ limit?: number, reply?: { id: string }|null, fetchFile?: Function }} [options]
 * @returns {Promise<{ url: string|null, failed: string[] }>}  url: the first post; failed: names of files that did not make it
 */
export async function postUploads(target, uploads, { limit = postLimit(), reply = null, fetchFile = fetchBounded } = {}) {
    let url = null;
    const failed = [];
    for (const { question, files } of uploads) {
        const { batches, tooLarge: big } = packBatches(files, limit);
        failed.push(...big.map((f) => f.name));
        for (const batch of batches) {   // one batch in memory at a time
            const loaded = [];
            for (const f of batch) {
                const data = await fetchFile(f.url, limit, DOWNLOAD_MS);
                if (data) loaded.push(new AttachmentBuilder(data, { name: f.name })); else failed.push(f.name);
            }
            if (!loaded.length) continue;
            try {
                const sent = await target.send({
                    content: `**${escapeMarkdown(String(question)).slice(0, 1500)}**`, files: loaded, allowedMentions: { parse: [] },
                    ...(reply ? { reply: { messageReference: reply.id, failIfNotExists: false } } : {}),
                });
                url ??= sent?.url ?? null;
            } catch (err) {
                logger.warn(`[Form Files] not posted: ${err.message}`, { category: 'tickets' });
                failed.push(...loaded.map((a) => a.name));
            }
        }
    }
    return { url, failed };
}

/** The answers with a link to the files next to their names. */
export function linkUploads(answers, uploads, url) {
    const out = { ...answers };
    if (url) for (const { question } of uploads) out[question] = `${out[question]}\n${url}`;
    return out;
}
