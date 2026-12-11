// Screenshots for the translation guide. Format copied from: core/translate/reaction-translate.js (a member reacts
// with a flag; the bot replies to the message, pinging nobody, with `${lineTag(lang)} ${translation}` and a small
// "-# asked by <display name>" line) and core/translate/langs.js (lineTag('en') is the first English flag, 🇬🇧).
export default async function ({ discord, ctx, demo }) {
    const { channels, roles, member: M } = demo;
    const BOT = 'CertiFried Utility';
    const B = () => ctx.av('x').slice(0, -'/__demo/x.png'.length);
    discord('translation-discord', () => ({
        channel: 'general',
        emojiFont: true, // the flags need a colour emoji font
        ctx: {
            channels: channels.map((c) => ({ id: c.id, name: c.name })),
            roles: roles.map((r) => ({ id: r.id, name: r.name, color: r.hexColor })),
            users: [{ id: demo.BOT_ID, name: BOT }, ...demo.members.map((m) => ({ id: m.id, name: m.displayName }))],
        },
        messages: [
            { username: M.hazel.displayName, avatarUrl: ctx.av('hazel'), bot: false, time: 'Today at 8:12 PM',
                content: '¿Alguien se apunta a una partida esta noche? Empiezo a las nueve.',
                reactions: [{ emoji: '🇬🇧', count: 1 }] },
            { username: BOT, avatarUrl: `${B()}/images/CertiFried.png`, time: 'Today at 8:12 PM',
                content: `🇬🇧 Is anyone up for a game tonight? I'm starting at nine.\n-# asked by ${M.wren.displayName}` },
        ],
    }), {
        alt: 'Hazel Marsh writes in Spanish in #general and Wren Alder reacts with the British flag; the bot replies under it with the English translation and a small "asked by Wren Alder" line.',
        guides: ['translation'],
    });
}
