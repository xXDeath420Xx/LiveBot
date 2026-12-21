/*
 * Knock to join card buttons: `vknock_in:<channelId>:<userId>` (Come in) and `vknock_no:<channelId>:<userId>` (Not now).
 * Everything rides in the customId and the call is read fresh on every press, so a restart never strands a card.
 * The rules live in core/voice-knock.js (who may answer: a temp room's owner while in the call, else anyone in it).
 */
import { handleKnockButton } from '../../core/voice-knock.js';

export async function handleVoiceKnockButton(interaction) {
    return handleKnockButton(interaction);
}
