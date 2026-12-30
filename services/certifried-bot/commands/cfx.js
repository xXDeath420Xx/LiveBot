/**
 * !cfx, !cfxdaily, !cfxmarket, !cfxleaderboard and !cfxsell belonged to CertiFried Tycoon, which closed on
 * 19 November 2026. People still type them, so each says in one line where the game went. The command pages and the
 * public command list do not offer them (dashboard/routes/channel-bot-commands.js, studio-web-wave-h.js,
 * core/stream-bot/channel-basics/public-page.js).
 */
import { oldGameMovedMessage } from '../../cfx/integrations/cutover.js';

export async function oldGameCommand(ctx) {
    try { await ctx.reply(oldGameMovedMessage()); } catch { /* the chat did not take the line; there is nothing else to do */ }
}
