/*
 * Every step, condition and trigger of the stream bot, registered the way core/stream-bot/index.js does it, with nothing behind
 * them: no database, no Twitch, nothing sent. For tests that check imported or edited steps against the real catalogue (and for the
 * Import page of the theme audit). Importing this file registers them once per process. Left out: the triggers of core/stream-bot/moderation
 * (mod.action, mod.sweep, mod.lockdown, mod.ping), whose module opens the database.
 *
 *   ACTION_TYPES, CONDITION_TYPES, EVENT_TYPES   the full lists afterwards
 */
import * as actions from '../../core/stream-bot/actions.js';
import * as conditions from '../../core/stream-bot/conditions.js';
import * as events from '../../core/stream-bot/events.js';
import { controlActions } from '../../core/stream-bot/control/actions.js';
import { controlConditions } from '../../core/stream-bot/control/conditions.js';
import { CONTROL_EVENT_TYPES } from '../../core/stream-bot/control/events.js';
import { createQueues, validateQueue } from '../../core/stream-bot/control/queues.js';
import { createChatPolls } from '../../core/stream-bot/control/chat-polls.js';
import { flowActions } from '../../core/stream-bot/extras/flow.js';
import { extraActions, currencyCondition } from '../../core/stream-bot/extras/register.js';
import { EXTRA_EVENT_TYPES } from '../../core/stream-bot/extras/events.js';
import { validateHookOption } from '../../core/stream-bot/extras/hooks.js';
import { groupActions, groupCondition } from '../../core/stream-bot/wave4/groups.js';
import { wave4Steps } from '../../core/stream-bot/wave4/steps.js';
import { chatConditions } from '../../core/stream-bot/wave4/live.js';
import { createFx } from '../../core/stream-bot/wave4/overlay-fx.js';
import { WAVE4_EVENT_TYPES } from '../../core/stream-bot/wave4/events.js';
import { createBasicsSteps } from '../../core/stream-bot/channel-basics/steps.js';
import { overlayActionDefs } from '../../core/stream-bot/overlays/actions.js';
import { LIGHT_ACTIONS, VOICEMEETER_ACTIONS } from '../../core/stream-bot/devices/catalog.js';
import { STUDIO_EXTRA_ACTIONS } from '../../core/stream-bot/devices/studio-extras.js';
import { STUDIO_TOOL_ACTIONS, serverToolSteps } from '../../core/stream-bot/desktop-tools/steps.js';
import { STUDIO_GAME_ACTIONS, serverSteps, EFFECT_EVENT_TYPES } from '../../core/stream-bot/effects/steps.js';
import { communityActions, STORE_REDEEMED } from '../../core/stream-bot/community/register.js';
import { viewerActions, viewerConditions, RANK_UP } from '../../core/stream-bot/viewers/register.js';
import { musicAction, SONG_CHANGED } from '../../core/stream-bot/music/register.js';
import { registerYouTubeActions } from '../../core/stream-bot/youtube/register.js';
import { ttsSteps, TTS_EVENT_TYPES } from '../../core/stream-bot/tts/steps.js';
import { mediaSteps, MEDIA_EVENT_TYPES } from '../../core/stream-bot/media/steps.js';
import { economyActions, ECONOMY_EVENT_TYPES } from '../../core/stream-bot/economy/register.js';
import { aiSteps, AI_EVENT_TYPES } from '../../core/stream-bot/ai-chat/steps.js';
import { watchActionDefs } from '../../core/stream-bot/watch/steps.js';
import { heartCondition } from '../../core/stream-bot/heart/index.js';
import { HEART_RATE } from '../../core/stream-bot/heart/rules.js';
import { GAME_MOMENT } from '../../core/stream-bot/watch/index.js';

/** Stands in for every service: any property and any call gives itself back, and it is never a promise. */
const inert = new Proxy(function () {}, { get: (t, k) => (k === 'then' || typeof k === 'symbol' ? undefined : inert), apply: () => inert });

const steps = [
    ...overlayActionDefs({}), ...LIGHT_ACTIONS, ...VOICEMEETER_ACTIONS, ...STUDIO_EXTRA_ACTIONS, ...STUDIO_TOOL_ACTIONS, ...serverToolSteps({ hub: inert }),
    ...controlActions({ twitch: inert, kick: inert, hub: inert, timers: inert, commands: inert, queues: createQueues(), polls: createChatPolls({ raise: inert }) }), ...flowActions({ signals: inert }), ...extraActions(inert),
    ...groupActions({ ref: inert, raise: inert }), ...wave4Steps({ db: inert, hub: inert, helix: inert, tracker: inert, viewersRef: inert }),
    ...createFx({ hub: inert, helix: inert, raise: inert, persist: inert }).actions(), ...createBasicsSteps({ tools: inert, hub: inert, store: inert, helix: inert }).steps,
    ...communityActions(inert), ...viewerActions(inert), musicAction(inert), ...ttsSteps({ service: () => null }), ...mediaSteps({ media: () => null }), ...economyActions(inert),
    ...aiSteps({ ai: () => null }), ...watchActionDefs({ store: inert }), ...STUDIO_GAME_ACTIONS, ...serverSteps({ board: () => null, youtube: () => null }),
];
for (const def of steps) actions.registerActionType({ ...def });
registerYouTubeActions(actions);

for (const def of [...CONTROL_EVENT_TYPES, ...EXTRA_EVENT_TYPES, ...WAVE4_EVENT_TYPES, ...EFFECT_EVENT_TYPES, ...TTS_EVENT_TYPES, ...MEDIA_EVENT_TYPES,
    ...ECONOMY_EVENT_TYPES, ...AI_EVENT_TYPES, STORE_REDEEMED, RANK_UP, SONG_CHANGED, HEART_RATE, GAME_MOMENT]) events.registerEventType(def);

for (const def of [...controlConditions({ streamInfo: inert, followedAt: inert, variable: inert }), ...viewerConditions(inert), ...chatConditions(inert), groupCondition({ groups: null, viewers: () => null }),
    currencyCondition(inert), heartCondition(inert)]) conditions.registerConditionType(def);
conditions.registerTriggerOption('queue', validateQueue);
conditions.registerTriggerOption('hook', validateHookOption);

export const { ACTION_TYPES } = actions;
export const { CONDITION_TYPES } = conditions;
export const { EVENT_TYPES } = events;
