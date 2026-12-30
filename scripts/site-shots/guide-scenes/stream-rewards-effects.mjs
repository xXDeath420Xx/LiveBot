// Screenshots for the stream-rewards-effects guide: the Effect board and the Channel point rewards page of Studio Web. Their scripts read
// /stream/bot/api/effects and /rewards; the board, effects and rules here come from the routes' own cleaners, the rewards are invented.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export default async function ({ page, ctx }) {
    const imp = (rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);
    const [E, { REWARD_LIMITS }] = await Promise.all([imp('core/stream-bot/effects/settings.js'), imp('core/stream-bot/effects/rewards.js')]);
    const board = E.cleanBoard({ on: true }, {}).value;
    const effects = E.cleanEffects([
        { id: 'a00000000001', name: 'Confetti', key: 'confetti', automationId: 1, price: 200, cooldownSeconds: 30, twitchRewardId: 'demo-confetti' },
        { id: 'a00000000002', name: 'Lights out', key: 'dark', automationId: 2, price: 500, sessionMax: 5, durationSeconds: 20 },
        { id: 'a00000000003', name: 'Play a sound', key: 'sound', automationId: 3, price: 100, options: ['drum roll', 'applause', 'sad trombone'] },
    ]).value;
    ctx.stub(/^\/stream\/bot\/api\/effects$/, () => ({
        ok: true, board, effects, tablesReady: true, publicUrl: null, studio: { connected: true, games: false }, youtubeNote: '',
        automations: [{ id: 1, name: 'Effect: confetti', enabled: false }, { id: 2, name: 'Effect: lights out', enabled: false }, { id: 3, name: 'Effect: play a sound', enabled: false }],
        live: { running: { effect: 'Lights out', option: '', quantity: 1, who: 'MapleFan_88', platform: 'twitch', payment: 'points', price: 500 },
            queue: [{ id: 'q1', effect: 'Play a sound', option: 'drum roll', quantity: 1, who: 'Pip', platform: 'kick', payment: 'points', price: 100 }, { id: 'q2', effect: 'Confetti', option: '', quantity: 1, who: 'Wren_Reads', platform: 'twitch', payment: 'channel_points', price: 0 }],
            effects: [{ id: 'a00000000002', usedThisStream: 2 }] },
    }));
    ctx.stub(/^\/stream\/bot\/api\/effects\/log$/, () => ({ ok: true, requests: [] }));
    page('stream-rewards-effects-board', 'studio-web-effects', { site: 'https://certifriedmultitool.com', limits: { effects: E.EFFECT_LIMITS, rewards: REWARD_LIMITS, votes: E.VOTE_LIMITS }, ruleModes: E.RULE_MODES }, {
        alt: 'The Effect board: it is open, Lights out is running, a sound and confetti wait with Refund next to them, and below are three effects with their chat word, price and buttons.',
        guides: ['stream-rewards-effects'], height: 1100,
    });

    const reward = (id, title, cost, o = {}) => ({ id, title, cost, enabled: true, paused: false, prompt: '', userInput: false, skipQueue: false, cooldownSeconds: 0, maxPerStream: 0, maxPerUserPerStream: 0, color: '#5b8c5a', manageable: true, ...o });
    const rules = E.cleanRules({ rules: [{ platform: 'twitch', rewardId: 'demo-boss', title: 'Name the boss', mode: 'group', group: 'boss' }], groups: { boss: true } }).value;
    ctx.stub(/^\/stream\/bot\/api\/rewards$/, () => ({
        ok: true, abilities: { twitch: { ok: true }, kick: { ok: true } }, limits: REWARD_LIMITS, modes: E.RULE_MODES, rules,
        twitch: { ok: true, rewards: [reward('demo-confetti', 'Confetti', 2000, { cooldownSeconds: 30 }), reward('demo-read', 'Read my message', 1000, { userInput: true, prompt: 'Type what should be read' }), reward('demo-boss', 'Name the boss', 5000, { userInput: true, prompt: 'Type the name' }), reward('demo-hydrate', 'Hydrate', 300, { manageable: false })] },
        kick: { ok: true, rewards: [reward('demo-kick', 'Pick the next song', 1500)] },
    }));
    page('stream-rewards-effects-rewards', 'studio-web-rewards', { site: 'https://certifriedmultitool.com', limits: { effects: E.EFFECT_LIMITS, rewards: REWARD_LIMITS, votes: E.VOTE_LIMITS }, ruleModes: E.RULE_MODES }, {
        alt: 'The Channel point rewards page: Twitch rewards with Switch off, Edit, Delete and Add a rule, a locked reward from another app with Make a CertiFried copy, and a Kick reward.',
        guides: ['stream-rewards-effects'], height: 900,
    });
}
