/*
 * The page "Discord features" (partials/manage/discord-native.ejs): the channels its lists offer, in the order they have in
 * Discord. Text and announcement channels and forums for the welcome screen and onboarding, voice and stage channels for events.
 */
import { rowName } from '../../core/hidden-channels.js';
import { pickerChannels } from './channel-picker.js';

const KIND = Object.freeze({ 0: 'text', 5: 'text', 15: 'forum', 2: 'voice', 13: 'stage' });

/** → [{ id, name, kind, parent }] */
export async function featureChannels(guild) {
    const inOrder = (a, b) => (a.parent?.rawPosition ?? -1) - (b.parent?.rawPosition ?? -1) || a.rawPosition - b.rawPosition;
    const channels = await pickerChannels(guild, (c) => KIND[c.type] !== undefined, inOrder);
    return channels.map((c) => ({ id: c.id, name: c.name, kind: KIND[c.type], parent: rowName(c.parent) }));
}

export default { featureChannels };
