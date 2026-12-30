/*
 * Right-click a message → Apps → Translate.
 *
 * Replies only to the person who asked (ephemeral). The target language is the member's saved
 * translation language, else the language their bot replies already use, else their Discord
 * locale, else English. A message already in that language gets buttons for the other server
 * languages (custom id `translate:<messageId>:<lang>`, handled by handleTranslateButton).
 *
 * People who added CertiFried to their own account have it everywhere (core/personal-install.js): in servers without
 * CertiFried and in private chats, with every language and no server's settings.
 *
 * Right-click is explicit, so it ignores the guild's rate limit and the "enabled" switch, but it
 * never translates bots, webhooks, or members who opted out (translation or voice).
 * Everything that touches the database is injected; the defaults import it at call time.
 */
import { ApplicationCommandType, ApplicationIntegrationType, ContextMenuCommandBuilder, InteractionContextType } from 'discord.js';
import { buildReply, resolveTargetLanguage } from '../../core/translate/target.js';
import { LANGS, DEFAULT_LANGS } from '../../core/translate/langs.js';
import { isPersonalUse } from '../../core/personal-install.js';

const data = new ContextMenuCommandBuilder()
    .setName('Translate')
    .setType(ApplicationCommandType.Message)
    .setDefaultMemberPermissions(null)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall)
    .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel);

const NO_MENTIONS = { parse: [] };

export const defaultDeps = {
    async getTranslationConfig(guildId) { return (await import('../../core/translate/config.js')).getTranslationConfig(guildId); },
    async getUserPrefs(userId) { return (await import('../../core/translate/config.js')).getUserPrefs(userId); },
    async getStoredLocale(scope, id) { return (await import('../../utils/i18n.js')).getStoredLocale(scope, id); },
    async translate(text, opts) { return (await import('../../core/translate/translator.js')).translate(text, opts); },
    async isVoiceOptedOut(userId) { return (await import('../../core/voice-transcription-manager.js')).isOptedOutStrict(userId); },
    async logWarn(msg) { (await import('../../utils/logger.js')).default.warn(msg); },
};

const FAILED = "Couldn't translate that right now — try again in a minute.";
const say = (content) => ({ content, ephemeral: true });
export const LANGUAGE_HINT = 'For another language, use `/my translate`, or choose yours with `/my language`.';

/** The language somebody reads translations in: the one they chose, else the one the bot answers them in, else their Discord's. */
export async function languageFor({ userId, locale, languages = LANGS }, deps = defaultDeps) {
    let prefs = {};
    try { prefs = (await deps.getUserPrefs(userId)) ?? {}; } catch { /* no saved language */ }
    let storedLocale = null;
    try { storedLocale = await deps.getStoredLocale('user', userId); } catch { /* none stored */ }
    return resolveTargetLanguage({ prefs, storedLocale, locale, languages });
}

/**
 * Shared by the context menu and the language buttons. Returns the reply payload.
 * `forceLang` (a button press) overrides the saved language. No `guildId`: somebody's own use, outside a server.
 */
export async function translateMessage({ message, userId, guildId, locale, forceLang = null }, deps = defaultDeps) {
    const text = message?.content?.trim();
    if (!text) return say('There is no text to translate.');
    if (message.author?.bot || message.webhookId) return say("I don't translate bot or webhook messages.");

    let authorOptedOut = true;
    try {
        const authorPrefs = await deps.getUserPrefs(message.author.id);
        authorOptedOut = !!authorPrefs?.opted_out || !!(await deps.isVoiceOptedOut(message.author.id));
    } catch { /* unknown preference: keep the member protected */ }
    if (authorOptedOut) return say('That member has asked not to be translated.');

    let languages = guildId ? DEFAULT_LANGS : LANGS;
    if (guildId) try { languages = (await deps.getTranslationConfig(guildId))?.languages ?? DEFAULT_LANGS; } catch { /* defaults */ }

    const to = forceLang && LANGS.includes(forceLang) ? forceLang : await languageFor({ userId, locale, languages }, deps);
    // The buttons read the message again, which the bot cannot do outside its own servers.
    return guildId ? buildReply({ text, to, languages, messageId: message.id, guildId, translate: deps.translate })
        : buildReply({ text, to, languages: [], hint: LANGUAGE_HINT, translate: deps.translate });
}

export async function respond(interaction, deps, fn) {
    await interaction.deferReply({ ephemeral: true, allowedMentions: NO_MENTIONS }).catch(() => {});
    let reply;
    try {
        reply = await fn();
    } catch (err) {
        await deps.logWarn?.(`[Translate] right-click failed: ${err.message}`);
        reply = say(FAILED);
    }
    const { ephemeral, more = [], ...payload } = reply;
    // An editReply that Discord rejects must not leave the member on "thinking...": retry once with the plain notice.
    try {
        const sent = await interaction.editReply({ ...payload, allowedMentions: NO_MENTIONS });
        for (const content of more) await interaction.followUp({ ...say(content), allowedMentions: NO_MENTIONS });
        return sent;
    } catch (err) {
        await deps.logWarn?.(`[Translate] right-click reply failed: ${err.message}`);
        try {
            return await interaction.editReply({ content: FAILED, components: [], allowedMentions: NO_MENTIONS });
        } catch (err2) {
            await deps.logWarn?.(`[Translate] right-click retry reply failed: ${err2.message}`);
            return undefined;
        }
    }
}

async function execute(interaction, deps = defaultDeps) {
    const message = interaction.targetMessage;
    if (!message) return interaction.reply({ ...say('That message is gone.'), allowedMentions: NO_MENTIONS });
    return respond(interaction, deps, () => translateMessage({
        message, userId: interaction.user.id, guildId: isPersonalUse(interaction) ? null : interaction.guildId, locale: interaction.locale,
    }, deps));
}

/** Button press `translate:<messageId>:<lang>`. Returns true when the id was ours. */
export async function handleTranslateButton(interaction, deps = defaultDeps) {
    const [, messageId, lang] = String(interaction.customId).split(':');
    if (!messageId || !LANGS.includes(lang)) return false;
    await respond(interaction, deps, async () => {
        const message = await interaction.channel?.messages?.fetch(messageId).catch(() => null);
        if (!message) return say('That message is gone.');
        return translateMessage({
            message, userId: interaction.user.id, guildId: interaction.guildId,
            locale: interaction.locale, forceLang: lang,
        }, deps);
    });
    return true;
}

export { data, execute };
export default { category: 'context', data, execute };
