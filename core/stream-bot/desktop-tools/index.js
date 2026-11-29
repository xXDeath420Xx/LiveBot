/*
 * Stream bot Wave F, desktop half (2026-11-23; competitor-gap-analysis.md gaps #38, #43, #57, #58, #62): what the server
 * needs for CertiFried Studio 0.2.23's tools.
 *
 *   steps.js   obs.tween, app.window, app.volume, printer.print, serial.send (Studio), studio.prompt, obs.ocr (wait for Studio)
 *   chat.js    the 'desktop.chat' request: new chat lines for Studio's local chat translation
 *
 *   attachDesktopTools(box, { actionsMod }) → { chat }
 *     Registers the steps, and chains CertiFried Studio's 'desktop.*' requests in front of the handlers already there (the
 *     same way Wave C chains 'games.*'). Called from effects/index.js right after Wave C registers its own steps.
 *     Audio-level triggers (#38) and live captions (#62) need nothing here: they run in Studio and start automations through
 *     the existing automations.run request; the captions themselves never reach CertiFried.
 */
import { STUDIO_TOOL_ACTIONS, serverToolSteps } from './steps.js';
import { createChatTap } from './chat.js';

export async function attachDesktopTools(box, { actionsMod } = {}) {
    const { hub, feed, logger } = box;
    const actions = actionsMod || await import('../actions.js');
    for (const def of STUDIO_TOOL_ACTIONS) actions.registerActionType(def);
    for (const def of serverToolSteps({ hub })) actions.registerActionType(def);

    const chat = createChatTap();
    if (feed?.publish) {
        const publish = feed.publish.bind(feed);
        feed.publish = (profileId, ev) => {
            publish(profileId, ev);
            try { chat.onPublish(profileId, ev); } catch (err) { logger?.debug?.(`[StreamBotDesktopTools] chat tap failed: ${err?.message}`); }
        };
    }
    if (hub?.use) {
        const prev = typeof hub.handler === 'function' ? hub.handler('onRequest') : null;
        hub.use({ onRequest: (conn, method, params) => {
            if (method === 'desktop.chat') return chat.request(conn.profileId, params);
            return prev ? prev(conn, method, params) : Promise.reject(Object.assign(new Error('Unknown method'), { code: 'unknown_method' }));
        } });
    }
    return { chat };
}

export default { attachDesktopTools };
