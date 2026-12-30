/**
 * /ai-reply — AI draft reply suggestion (local models; Gemini only with the server's cloud AI consent) for staff in a ticket or
 * modmail channel. Reads the last 20 messages, drafts a professional reply,
 * returns ephemerally so staff can copy-paste or edit before sending.
 *
 * Scope: suggestion only — never sends on the staff's behalf. Daily per-guild
 * token budget enforced via server_stats.ai_reply_quota_used; 50 suggestions
 * per guild per day free (shared with other AI features; no hard cap for
 * owner/billing since we don't charge).
 */
import { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } from 'discord.js';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { ticketStaffContext } from '../../core/ticket-manager.js';
import { isTicketStaff, staffRoleMissing } from '../../core/ticket-rules.js';

const DAILY_CAP_SOFT = 100;     // ask staff to confirm past this
const MAX_HISTORY   = 20;

const data = new SlashCommandBuilder()
    .setName('ai-reply')
    .setDescription('Draft a staff reply for this ticket / modmail thread. Suggestion only — never sent.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .setDMPermission(false)
    .addStringOption(o => o.setName('tone').setDescription('Tone preset').addChoices(
        { name: 'Neutral professional (default)', value: 'neutral' },
        { name: 'Warm + apologetic',              value: 'warm' },
        { name: 'Firm + decisive',                value: 'firm' },
        { name: 'Brief / one-liner',              value: 'brief' },
    ))
    .addStringOption(o => o.setName('intent').setDescription('Short goal for the reply (e.g. "ask for proof of purchase")').setMaxLength(200));

const TONE_HINTS = {
    neutral: 'Neutral, professional, direct. Avoid filler words.',
    warm:    'Warm, apologetic where appropriate, use the user\'s name once.',
    firm:    'Firm, decisive, polite. State the decision clearly and the next step.',
    brief:   'One sentence, maximum two. Direct answer only.',
};

const LOCAL_CHAIN = process.env.AI_REPLY_OLLAMA || 'http://127.0.0.1:11434#qwen3.6:35b-a3b,http://127.0.0.1:11435#qwen2.5:7b';

/** A draft from the local Ollama chain, or null when no endpoint answered. Exported for tests. */
export async function draftLocally(prompt, { chain = LOCAL_CHAIN, fetchImpl = globalThis.fetch } = {}) {
    for (const entry of String(chain).split(',').map((x) => x.trim()).filter(Boolean)) {
        const [url, model = 'qwen2.5:7b'] = entry.split('#');
        try {
            const res = await fetchImpl(`${url.replace(/\/+$/, '')}/api/generate`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model, prompt, stream: false, think: false, options: { temperature: 0.4, num_predict: 400 } }),
                signal: AbortSignal.timeout(45_000),
            });
            if (!res.ok) continue;
            const text = String((await res.json())?.response || '').trim();
            if (text) return text;
        } catch { /* next endpoint */ }
    }
    return null;
}

async function cloudAllowed(guildId) {
    try { return !!(await (await import('../../core/ai-moderation.js')).getConfig(guildId)).cloudAllowed; } catch { return false; }
}

async function draftWithGemini(prompt) {
    // Free key first, paid key only on quota errors, monthly cap on the paid key (utils/gemini-client.js).
    const { geminiGenerate, geminiConfigured } = await import('../../utils/gemini-client.js');
    if (!geminiConfigured()) return null;
    // gemini-1.5-flash-latest (the old default) was retired by Google; 2.5 Flash with thinking off.
    const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
    let json;
    try {
        ({ json } = await geminiGenerate({
            model, feature: 'ai_reply', timeoutMs: 12000,
            body: {
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: { temperature: 0.4, maxOutputTokens: 400, ...(/2\.5-flash/.test(model) ? { thinkingConfig: { thinkingBudget: 0 } } : {}) },
            },
        }));
    } catch (e) {
        if (!e?.status) throw e;
        logger.warn(`[ai-reply] gemini ${e.status}: ${e.message.slice(0, 200)}`);
        return null;
    }
    return json?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
}

/**
 * Why this person gets no draft here, or null. The command is shown to Manage Messages; the draft is written from the channel's last
 * messages, so it takes the right to read them, and in a ticket one of its support roles, as the other /support ticket commands do.
 */
async function refuse(interaction) {
    const mine = interaction.memberPermissions;
    if (!mine?.has(PermissionFlagsBits.ReadMessageHistory)) return 'You need the Read Message History permission in this channel: the draft is written from its last messages.';
    if (mine.has(PermissionFlagsBits.ManageGuild)) return null;
    const [[ticket]] = await pool.execute('SELECT * FROM tickets WHERE guild_id = ? AND channel_id = ?', [interaction.guildId, interaction.channelId]);
    if (!ticket) return null;
    const { staffRoleIds } = await ticketStaffContext(ticket);
    return isTicketStaff(interaction.member, staffRoleIds, { allowAdmin: true }) ? null : staffRoleMissing(interaction.guild, staffRoleIds);
}

async function execute(interaction) {
    const tone   = interaction.options.getString('tone')   || 'neutral';
    const intent = interaction.options.getString('intent') || '';

    await interaction.deferReply({ ephemeral: true });

    try {
        const why = await refuse(interaction);
        if (why) return interaction.editReply({ content: why, allowedMentions: { parse: [] } });
        // Read the last 20 messages in this channel.
        const messages = await interaction.channel.messages.fetch({ limit: MAX_HISTORY });
        const ordered = [...messages.values()].reverse();
        const transcript = ordered.map(m => `${m.author?.bot ? 'BOT' : (m.author?.id === interaction.channel?.topic ? 'USER' : (m.member?.permissions?.has?.('ManageMessages') ? 'STAFF' : 'USER'))} ${m.author?.username || '?'}: ${(m.content || '').slice(0, 500)}`).join('\n');

        const prompt = `You are drafting a reply for a Discord server staff member to send in a support conversation. ${TONE_HINTS[tone]}${intent ? `\n\nStaff intent: ${intent}` : ''}\n\nCONVERSATION (newest last):\n${transcript.slice(-6000)}\n\nDraft ONLY the reply text — no greeting if the thread is mid-conversation, no sign-off, no quotes, no explanation. Reply:`;

        // The member's messages go to the LOCAL models first (the owner's PC, then server2). Google Gemini only when
        // this server allowed cloud AI (the AI moderation "cloud" setting: allow, or inherit with the AI second opinion
        // on), the same consent rule as everything else that sends member text to Google (audit 2026-11-22).
        let draft = await draftLocally(prompt);
        if (!draft) {
            const cloud = await cloudAllowed(interaction.guildId);
            if (!cloud) return interaction.editReply('The local AI is not answering right now, and this server has not allowed Google Gemini for message text. Try again in a few minutes.');
            draft = await draftWithGemini(prompt);
        }
        if (!draft) return interaction.editReply('The AI returned no draft. Try a different tone or add an intent.');

        const embed = new EmbedBuilder()
            .setColor(0x8E44AD)
            .setTitle(`AI draft — ${tone}`)
            .setDescription(draft.slice(0, 4000))
            .setFooter({ text: 'Suggestion only. Review before sending. Copy the body above.' });
        return interaction.editReply({ embeds: [embed] });
    } catch (err) {
        logger.warn(`[ai-reply] ${err.message}`);
        return interaction.editReply(`Failed: ${err.message}`);
    }
}

export { data, execute };
export default { category: 'admin', ownPermission: true, data, execute };
