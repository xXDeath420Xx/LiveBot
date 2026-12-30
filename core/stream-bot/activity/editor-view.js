/*
 * What an editor (editors.js) sees of an automation, and what their save means.
 *
 * Three addresses in an automation are keys: the one a "Webhook received" trigger listens on, the one a webhook step sends to, and the one a
 * step puts in an OBS browser source (an overlay's address opens for everybody who has it). Whoever has
 * seen them can use them for good, also when they are no longer an editor. So an editor sees that there is one: for a step the host and
 * /hidden-from-editors/<number>, for the trigger nothing. Saving puts the real ones back. An editor can still enter an address of their own
 * for a step; the address of a trigger is made here, and only the streamer sees it.
 *
 *   forEditor(automation)          → a copy to hand out
 *   fromEditor(body, automation)   → what was sent, with the real addresses (automation: the saved one, or null for a new one)
 *   notForEditor(actions, list)    → why an editor may not save these steps (list: the automations of the streamer): []
 */
import { childLists } from '../actions.js';
import { newHookKey } from '../extras/hooks.js';

const HIDDEN = /^\/hidden-from-editors\/(\d{1,4})$/;
const parse = (url) => { try { return new URL(String(url)); } catch { return null; } };

/** Every step of a kind, those inside other steps too, always in the same order. */
function stepsOf(type, actions, out = []) {
    for (const step of Array.isArray(actions) ? actions : []) {
        if (step?.type === type) out.push(step);
        for (const inner of childLists(step)) stepsOf(type, inner, out);
    }
    return out;
}
const WITH_KEY = ['webhook.post', 'obs.browser_url'];   // each kind is counted by itself

/** A post on Bluesky is on the streamer's own account, before everybody who follows them. As with Discord servers: only where they do it already. */
export function notForEditor(actions, automations) {
    const posts = (list) => stepsOf('bluesky.post', list).length > 0;
    return posts(actions) && !automations.some((a) => posts(a.actions)) ? ['Only the streamer can add the first automation that posts on Bluesky.'] : [];
}

export function forEditor(automation) {
    const a = structuredClone(automation);
    if (a.trigger_config?.hook) delete a.trigger_config.hook;
    for (const type of WITH_KEY) stepsOf(type, a.actions).forEach((step, n) => { step.url = `https://${parse(step.url)?.host || 'unknown'}/hidden-from-editors/${n}`; });
    return a;
}

export function fromEditor(body, automation = null) {
    const b = structuredClone(body && typeof body === 'object' ? body : {});
    for (const type of WITH_KEY) {
        const saved = stepsOf(type, automation?.actions);
        for (const step of stepsOf(type, b.actions)) {
            const u = parse(step.url), n = u?.pathname.match(HIDDEN)?.[1];
            if (n === undefined) continue;
            const real = saved[Number(n)]?.url;
            step.url = real && parse(real)?.host === u.host ? real : '';
        }
    }
    // Text only: a list with one name in it would become that name later. No hook that was sent counts, whatever the trigger is.
    if (typeof b.trigger_type !== 'string') delete b.trigger_type;
    if (b.trigger_config && typeof b.trigger_config === 'object') delete b.trigger_config.hook;
    if (b.trigger_type === 'webhook.in') {
        const hook = automation?.trigger_type === 'webhook.in' ? automation.trigger_config?.hook : null;
        b.trigger_config = { ...(b.trigger_config && typeof b.trigger_config === 'object' ? b.trigger_config : {}), hook: hook || { key: newHookKey() } };
    }
    return b;
}
