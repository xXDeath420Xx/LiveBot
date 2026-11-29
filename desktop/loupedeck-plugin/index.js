/*
 * CertiFried for the Logi Plugin Service (bundled to dist/index.mjs by build.mjs). Registers the text to speech buttons
 * and the volume dial (src/actions.js) and connects them to CertiFried Studio's local bridge (src/link.js). Network:
 * only ws://127.0.0.1:<port>. No telemetry. The token is never logged.
 */
import { PluginSDK, CommandAction, AdjustmentAction } from '@logitech/plugin-sdk';
import { createStudioClient } from './src/studio-client.js';
import { createLink } from './src/link.js';
import { createDeck, TTS_BUTTONS } from './src/actions.js';

const VERSION = '0.2.23';
const log = (level, msg) => { try { console[level === 'warn' ? 'warn' : 'log'](`[CertiFried] ${msg}`); } catch { /* ignore */ } };
const client = createStudioClient({ log, pluginVersion: `loupedeck ${VERSION}` });
const link = createLink({ client });
const deck = createDeck({ link, log });
client.on('status', (s) => log('info', `Studio connection: ${s}`));

const sdk = new PluginSDK();
for (const b of TTS_BUTTONS) {
    sdk.registerAction(new (class extends CommandAction {
        name = b.name;
        displayName = b.label;
        description = b.description;
        groupName = 'Text to speech';
        async onKeyDown() { await deck.press(b.name); }
    })());
}
sdk.registerAction(new (class extends AdjustmentAction {
    name = 'tts_volume';
    displayName = 'TTS: volume';
    description = 'Turn to change the text to speech volume (5 % a step).';
    groupName = 'Text to speech';
    hasReset = false;
    async execute(ev) { await deck.turn(ev?.tick); }
})());

link.start();
await sdk.connect();
