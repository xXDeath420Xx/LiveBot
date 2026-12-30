/*
 * /tools translate text and detect (typed as text; /tools translate my-language, opt-out and opt-in are in
 * tools-translate-prefs-handler.js). Both use the bot's own translator (core/translate/translator.js), as the right-click
 * Translate does: Google, and LibreTranslate on our server while Google refuses.
 */
import { AttachmentBuilder, EmbedBuilder } from 'discord.js';
import { themeColor } from '../../core/guild-theme.js';
import { LANGUAGE_META, matchServerLang, parseLanguageInput } from '../../core/translate/langs.js';

const live = {
    async translate(text, opts) { return (await import('../../core/translate/translator.js')).translate(text, opts); },
    async detect(text) { return (await import('../../core/translate/translator.js')).detect(text); },
};

const MAX_TEXT = 5000;
const IN_EMBED = 4000;          // an embed description holds 4096 characters
const UNKNOWN_LANGUAGE = "I don't know that language. Try a name like French, Deutsch, or pt-BR.";
const FAILED = "Couldn't translate that right now. Try again in a minute.";
const ENGINES = { google: 'Google Translate', libre: 'LibreTranslate, on our own server' };

const nameOf = (code) => { const m = LANGUAGE_META[code]; return m ? `${m.label}${m.flag ? ` ${m.flag}` : ''}` : String(code).toUpperCase(); };
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const say = (interaction, content) => interaction.editReply({ content, allowedMentions: { parse: [] } });

export async function handleTranslateText(interaction, deps = live) {
    await interaction.deferReply();
    const text = interaction.options.getString('text');
    // !translate <text> has no target: English, as before.
    const to = parseLanguageInput(interaction.options.getString('to') || 'en');
    const from = parseLanguageInput(interaction.options.getString('from') || 'auto');
    if (!to || to === 'auto' || !from) return say(interaction, UNKNOWN_LANGUAGE);
    if (text.length > MAX_TEXT) return say(interaction, `That text is too long. ${MAX_TEXT} characters is the most.`);

    const result = await deps.translate(text, { to, from, guildId: interaction.guildId, priority: 'user' });
    if (!result?.text) return say(interaction, FAILED);
    if (matchServerLang(result.from, [to]) === to) return say(interaction, `That is already ${nameOf(to)}.`);

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setTitle(`Translated to ${nameOf(to)}`)
        .setDescription(cut(result.text, IN_EMBED))
        .addFields({ name: result.from ? `From ${nameOf(result.from)}` : 'Original', value: cut(text, 1000) })
        .setFooter({ text: ENGINES[result.engine] ?? 'Machine translation' })
        .setTimestamp();
    // Too long for one message: the whole translation as a file.
    const files = result.text.length > IN_EMBED ? [new AttachmentBuilder(Buffer.from(result.text, 'utf8'), { name: `translation-${to}.txt` })] : [];
    return interaction.editReply({ embeds: [embed], files, allowedMentions: { parse: [] } });
}

export async function handleTranslateDetect(interaction, deps = live) {
    await interaction.deferReply();
    const text = interaction.options.getString('text');
    if (text.length > 500) return say(interaction, 'That text is too long. 500 characters is the most.');

    const found = await deps.detect(text);
    if (!found) return say(interaction, 'Couldn\'t tell which language that is right now. Try again in a minute, or with a longer text.');
    const sure = found.confidence >= 0.8;
    const others = sure ? [] : (found.candidates ?? []).slice(1).filter((c) => c.confidence >= 0.1).map((c) => nameOf(c.lang));
    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'accent'))
        .setTitle(`${sure ? '' : 'Probably '}${nameOf(found.lang)}`)
        .setDescription(cut(text, 1000));
    if (!sure) embed.setFooter({ text: `${Math.round(found.confidence * 100)} percent sure.${others.length ? ` It could also be ${others.join(' or ')}.` : ''} A longer text is easier to tell.` });
    return interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
}
