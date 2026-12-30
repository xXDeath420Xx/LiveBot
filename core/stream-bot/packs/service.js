/*
 * Automation packs (Wave H, gap #23): what goes into a pack, the preview with its conflicts, and the import. The file format is in
 * format.js; the reads and writes go through a `sources` object (sources.js in the bot, a fake in the tests).
 *
 *   createPackService({ sources, keys?, now?, activity?, cacheMs?, render? })
 *     catalog(profile)                       → { automations, overlays, timers, commands, rewards } what can be exported (id + name)
 *     exportPack(profile, selection, { name, description, password, channelLock })   → pack object (the file)
 *     preview(profile, raw, { password })    → { ok, id, pack, signature, locks, items, counts } | { ok: false, code, message }
 *       kept in memory for the profile (30 minutes), so the import needs neither the file nor the password again
 *     getPreview(profile) / clear(profile)
 *     apply(profile, choices, { discord })   → { ok, results: [{ key, kind, name, result, detail }], counts }
 *       choices: { '<kind>:<ref>': 'skip' | 'rename' | 'replace' } for items whose name is taken (default 'skip')
 *       discord: { guildId, channelId } for "Post in Discord" steps (items with discord: true); the caller checked that the streamer may post there
 *     readySets()                            → our own sets (library.js) with what is inside, the texts filled with example names and numbers
 *     addReady(profile, key, { discord })    → adds one, like apply()
 *
 * Kinds: automation, overlay, timer, command, reward.
 *   - Everything is added switched off: automations off, timers off, chat commands off. Overlays have no switch: a new overlay
 *     gets its own new address and shows nothing until it is added to OBS. Rewards are never created on Twitch or Kick: they
 *     are saved like imported ones (Import page, "Recreate under CertiFried" when the streamer wants them).
 *   - What leaves the profile is cleaned: secrets, tokens and webhook signing keys are stripped (import/secrets.js), Discord
 *     server and channel ids, device ids, overlay keys and uploaded media ids are dropped; "Run another automation" steps
 *     point at other automations of the same pack by reference, never by id. A pack never says where to post in Discord.
 *   - On import each automation is checked like an imported one (import/mapper.js checkAutomation). A step type this server
 *     does not know is reported, and that automation is not added. One with a raw OBS request says so in the preview and the result.
 * Activity log (#54): an entry for each export and each import (area 'packs').
 * Tested in tests/wave-h-packs.test.js.
 */
import crypto from 'node:crypto';
import { buildPack, openPack, packKeys } from './format.js';
import { stripSecrets } from '../import/secrets.js';
import { checkAutomation } from '../import/mapper.js';
import { actionType, childLists, hasStep, FLOW_TYPES } from '../actions.js';
import { RAW_NOTE } from '../devices/studio-extras.js';
import { eventType } from '../events.js';
import { READY_SETS } from './library.js';
import { recordActivity, currentActor } from '../activity/log.js';
import { cleanTimerCategory } from '../timers.js';

export const PACK_LIMITS = Object.freeze({ automations: 100, overlays: 30, timers: 50, commands: 100, rewards: 50 });
export const KINDS = Object.freeze(['automation', 'overlay', 'timer', 'command', 'reward']);
export const CHOICES = Object.freeze(['skip', 'rename', 'replace']);
const LEFT_OUT = 'You already have one with this name, so it was left out';
const PLURAL = { automation: 'automations', overlay: 'overlays', timer: 'timers', command: 'commands', reward: 'rewards' };
// Fields that only mean something in the exporting account; dropped from every exported step and overlay config.
const ACCOUNT_FIELDS = /^(guildId|channelId|deviceId|deviceIds|overlayId|overlayIds|fileId|fileIds|mediaId|soundId|rewardId|redemptionId|webhookId|automationId|keyHash|keyHint|keyEnc|userId|broadcasterId)$/;

const txt = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);

/** A copy without the account-only fields (recursively), then secrets stripped. */
export function portable(value) {
    const walk = (v) => {
        if (Array.isArray(v)) return v.map(walk);
        if (v && typeof v === 'object') {
            const o = {};
            for (const [k, x] of Object.entries(v)) if (!ACCOUNT_FIELDS.test(k)) o[k] = walk(x);
            return o;
        }
        return v;
    };
    return stripSecrets(walk(value)).value;
}

/**
 * A copy of the steps with each one, the ones inside a step too, as `fn` makes it (null: left out). A pack is a file from anywhere, so this
 * looks into every list that can hold steps, also in a step this server does not know; mapSteps in ../actions.js goes by the types it knows.
 */
export function mapSteps(list, fn) {
    return (Array.isArray(list) ? list : []).map((s) => {
        const out = s && typeof s === 'object' ? fn({ ...s }) : s;
        if (!out || typeof out !== 'object') return out;
        for (const k of ['actions', 'then', 'else', 'do', 'otherwise', 'default']) if (Array.isArray(out[k])) out[k] = mapSteps(out[k], fn);
        for (const k of ['branches', 'cases']) if (Array.isArray(out[k])) out[k] = out[k].map((b) => (b && typeof b === 'object' ? { ...b, actions: mapSteps(b.actions, fn) } : b));
        return out;
    }).filter((s) => s !== null);
}

/** Every step, the ones inside a step too. */
const allSteps = (actions) => { const out = []; mapSteps(actions, (s) => { out.push(s); return s; }); return out; };
const postsInDiscord = (a) => allSteps(a.actions).some((s) => s.type === 'discord.post');

/** Steps with automation.run turned into a pack reference ({ type, ref: 'a<id>' }), then made portable (refs survive: their key is `ref`). */
const exportSteps = (actions) => portable(mapSteps(actions, (s) => (s.type === 'automation.run' ? { type: 'automation.run', ref: s.automationId ? `a${s.automationId}` : null } : s)));

/** What an automation does, for somebody who has not added it yet: when it starts, and a line for each thing it does with its texts. */
export async function outline(a, fill = async (text) => text) {
    const word = a.trigger_config?.match?.text;
    const does = [];
    for (const s of allSteps(a.actions).filter((x) => !FLOW_TYPES.includes(x.type))) {
        const def = actionType(s.type);
        const texts = await Promise.all((def?.templates || []).filter((k) => String(s[k] || '').trim()).map(async (k) => `“${txt(await fill(String(s[k])), 300)}”`));
        does.push([def?.label || txt(s.type, 40), [...texts, ...(s.url ? [txt(s.url, 200)] : []), ...(s.type === 'delay' ? [`${s.seconds} s`] : [])].join(', ')].filter(Boolean).join(': '));
    }
    return { when: `${eventType(a.trigger_type)?.label || txt(a.trigger_type, 60)}${word ? ` “${txt(word, 100)}”` : ''}`, does };
}

/** Every step type used (nested too) that this server does not know. */
export function unknownSteps(actions) {
    const out = new Set();
    const walk = (list) => (Array.isArray(list) ? list : []).forEach((s) => {
        if (!s || typeof s !== 'object') return;
        if (!actionType(s.type)) out.add(String(s.type || '(no type)').slice(0, 40));
        try { for (const c of childLists(s) || []) walk(c); } catch { /* not a flow step */ }
        for (const k of ['actions', 'else', 'then']) if (Array.isArray(s[k])) walk(s[k]);
        for (const k of ['branches', 'cases']) if (Array.isArray(s[k])) s[k].forEach((b) => walk(b?.actions));
    });
    walk(actions);
    return [...out];
}

function rewardDef(r, platform) {
    return {
        platform, title: txt(r.title, 50), cost: Math.max(1, Math.round(Number(r.cost) || 1)), prompt: txt(r.prompt, 200), enabled: false,
        userInput: !!r.userInput, skipQueue: !!r.skipQueue, color: /^#[0-9a-f]{6}$/i.test(String(r.color || '')) ? r.color : null,
        maxPerStream: Number(r.maxPerStream) || 0, maxPerUserPerStream: Number(r.maxPerUserPerStream) || 0, cooldownSeconds: Number(r.cooldownSeconds) || 0,
    };
}

export function createPackService({ sources, keys = null, now = () => Date.now(), activity = recordActivity, cacheMs = 30 * 60_000, render = null } = {}) {
    const k = () => keys || packKeys();
    const cache = new Map();
    const sweep = () => { for (const [id, v] of cache) if (now() - v.at > cacheMs) cache.delete(id); };
    const log = (profile, action, target, after) => activity({ profileId: profile.id, actor: currentActor() ? null : { kind: 'pack', name: target }, area: 'packs', action, target, after });

    async function catalog(profile) {
        const [automations, overlays, timers, commands, rewards] = await Promise.all([
            sources.listAutomations(profile.id), sources.listOverlays(profile.id), sources.listTimers(profile.id), sources.listCommands(profile.id),
            sources.listRewards(profile).catch(() => []),
        ]);
        return {
            automations: automations.map((a) => ({ id: a.id, name: a.name, enabled: !!a.enabled, trigger: a.trigger_type })),
            overlays: overlays.map((o) => ({ id: o.id, name: o.name, type: o.type })),
            timers: timers.map((t) => ({ id: t.id, name: t.name })),
            commands: commands.map((c) => ({ id: c.id, name: `!${c.name}`, platform: c.platform })),
            rewards: rewards.map((r) => ({ id: r.id, name: r.title, platform: r.platform })),
        };
    }

    async function exportPack(profile, sel = {}, { name, description = '', password = null, channelLock = false } = {}) {
        const pick = (list, ids, cap) => {
            const want = new Set((Array.isArray(ids) ? ids : []).map(String));
            return list.filter((x) => want.has(String(x.id))).slice(0, cap);
        };
        const [allA, allO, allT, allC, allR] = await Promise.all([
            sources.listAutomations(profile.id), sources.listOverlays(profile.id), sources.listTimers(profile.id), sources.listCommands(profile.id),
            (sel.rewards?.length ? sources.listRewards(profile) : Promise.resolve([])).catch(() => []),
        ]);
        const automations = pick(allA, sel.automations, PACK_LIMITS.automations);
        // A timer that runs an automation brings it along.
        const timers = pick(allT, sel.timers, PACK_LIMITS.timers);
        for (const t of timers) if (t.automationId && !automations.some((a) => a.id === t.automationId)) { const a = allA.find((x) => x.id === t.automationId); if (a) automations.push(a); }
        const content = {
            automations: automations.map((a) => ({ ref: `a${a.id}`, name: txt(a.name, 100), trigger_type: a.trigger_type, trigger_config: portable(a.trigger_config || {}),
                conditions: portable(a.conditions || []), actions: exportSteps(a.actions || []) })),
            overlays: pick(allO, sel.overlays, PACK_LIMITS.overlays).map((o) => ({ ref: `o${o.id}`, type: o.type, name: txt(o.name, 80), config: portable(o.config || {}) })),
            timers: timers.map((t) => ({ ref: `t${t.id}`, name: txt(t.name, 100), message: txt(t.message, 500), extraMessages: (t.extraMessages || []).map((m) => txt(m, 500)).slice(0, 10),
                rotation: t.rotation === 'random' ? 'random' : 'rotate', intervalMin: Math.min(1440, Math.max(1, Number(t.intervalMin) || 15)), onlyLive: !!t.onlyLive,
                minChatLines: Math.max(0, Number(t.minChatLines) || 0), platforms: t.platforms || 'all', automationRef: t.automationId ? `a${t.automationId}` : null,
                onlyCategory: cleanTimerCategory(t.onlyCategory), onlyCategoryOp: t.onlyCategoryOp === 'contains' ? 'contains' : 'eq' })),
            commands: pick(allC, sel.commands, PACK_LIMITS.commands).map((c) => ({ ref: `c${c.id}`, name: txt(c.name, 50).toLowerCase(), response: txt(c.response, 500),
                cooldown: Math.max(0, Number(c.cooldown) || 0), modOnly: !!c.modOnly, broadcasterOnly: !!c.broadcasterOnly, platform: c.platform })),
            rewards: pick(allR, sel.rewards, PACK_LIMITS.rewards).map((r) => ({ ref: `r${crypto.createHash('sha256').update(String(r.id)).digest('hex').slice(0, 10)}`, ...rewardDef(r, r.platform) })),
        };
        const total = Object.values(content).reduce((n, l) => n + l.length, 0);
        if (!total) return { ok: false, code: 'empty', message: 'Pick at least one thing to put in the pack.' };
        if (password != null && password !== '' && String(password).length < 6) return { ok: false, code: 'password', message: 'A pack password needs at least 6 characters.' };
        const pack = buildPack({ name, description, content, password: password || null, lockProfileId: channelLock ? profile.id : null, now, keys: k() });
        await log(profile, 'export', pack.name, { counts: pack.counts, locks: pack.locks });
        return { ok: true, pack };
    }

    async function preview(profile, raw, { password = null } = {}) {
        const o = openPack(raw, { password, profileId: profile.id, keys: k() });
        if (!o.ok) return o;
        const items = await itemsOf(profile, o.content);
        sweep();
        const id = crypto.randomBytes(6).toString('hex');
        cache.set(String(profile.id), { id, at: now(), content: o.content, pack: o.pack, signature: o.signature, locks: o.locks, items });
        return { ok: true, id, pack: o.pack, signature: o.signature, locks: o.locks, items, counts: { total: items.length, conflicts: items.filter((i) => i.conflict).length, problems: items.filter((i) => i.problem).length } };
    }

    /** What is in a pack's content for this profile: names that are taken, what cannot be added, and what each automation does. */
    async function itemsOf(profile, c) {
        const [haveA, haveO, haveT, haveC, haveR, bots] = await Promise.all([
            sources.listAutomations(profile.id), sources.listOverlays(profile.id), sources.listTimers(profile.id), sources.listCommands(profile.id),
            sources.savedRewards(profile.id).catch(() => []), sources.channelBots(profile.id),
        ]);
        const items = [];
        const add = (kind, x, name, taken, extra = {}) => items.push({ key: `${kind}:${String(x.ref || items.length).slice(0, 40)}`, kind, ref: x.ref || null, name, conflict: !!taken, ...extra });
        const lower = (s) => String(s || '').toLowerCase();
        for (const a of (c.automations || []).slice(0, PACK_LIMITS.automations)) {
            const unknown = unknownSteps(a.actions);
            const draft = { name: txt(a.name, 100), enabled: false, trigger_type: a.trigger_type, trigger_config: a.trigger_config || {}, conditions: a.conditions || [], actions: placeholder(a.actions) };
            const chk = unknown.length ? { ok: false, errors: [] } : checkAutomation(draft);
            add('automation', a, draft.name, haveA.some((h) => lower(h.name) === lower(draft.name)), {
                ...(await outline(a)), ...(postsInDiscord(a) ? { discord: true } : {}),
                problem: unknown.length ? `Uses steps this server does not have: ${unknown.join(', ')}` : chk.ok ? null : `It cannot be added: ${chk.errors.slice(0, 2).join(' ')}`,
                note: chk.ok && hasStep(a.actions, 'obs.raw') ? RAW_NOTE : null,
            });
        }
        for (const ov of (c.overlays || []).slice(0, PACK_LIMITS.overlays)) {
            add('overlay', ov, txt(ov.name, 80), haveO.some((h) => lower(h.name) === lower(ov.name)), { problem: sources.isOverlayType(ov.type) ? null : `Unknown overlay type ${txt(ov.type, 30)}` });
        }
        for (const t of (c.timers || []).slice(0, PACK_LIMITS.timers)) add('timer', t, txt(t.name, 100), haveT.some((h) => lower(h.name) === lower(t.name)));
        for (const cmd of (c.commands || []).slice(0, PACK_LIMITS.commands)) {
            const name = txt(cmd.name, 50).toLowerCase().replace(/^!/, '');
            const targets = bots.filter((b) => !cmd.platform || b.platform === cmd.platform || !bots.some((x) => x.platform === cmd.platform));
            add('command', cmd, `!${name}`, haveC.some((h) => h.name === name && targets.some((b) => b.id === h.channelBotId)),
                { problem: !/^[a-z0-9_-]{1,50}$/.test(name) ? 'Its name is not a valid chat command' : targets.length ? null : 'Link a Twitch or Kick channel with the chat bot first' });
        }
        for (const r of (c.rewards || []).slice(0, PACK_LIMITS.rewards)) add('reward', r, txt(r.title, 50), haveR.some((h) => lower(h.title) === lower(r.title)));
        return items;
    }

    /** The steps with something in every place that is filled in later, for the check. */
    const placeholder = (actions) => mapSteps(actions, (s) => (s.type === 'automation.run' ? { type: 'automation.run', automationId: 1 }
        : s.type === 'discord.post' ? { ...s, guildId: '1'.repeat(18), channelId: '1'.repeat(18) } : s));
    /** Pack references → this profile's automation ids (a reference with no automation drops its step), and Discord posts → the chosen channel. */
    const resolveRefs = (actions, ids, notes, discord) => mapSteps(actions, (s) => {
        if (s.type === 'discord.post') return { ...s, guildId: discord?.guildId, channelId: discord?.channelId };
        if (s.type !== 'automation.run') return s;
        const id = s.ref ? ids.get(s.ref) : null;
        if (!id) notes.add('A "Run another automation" step pointed at an automation that was not added, so it was left out');
        return id ? { type: 'automation.run', automationId: id } : null;
    });
    const freeName = (name, taken, max, sep = ' (pack)') => {
        let n = `${name}${sep}`.slice(0, max);
        for (let i = 2; taken(n) && i < 100; i++) n = `${name}${sep === ' (pack)' ? ` (pack ${i})` : i}`.slice(0, max);
        return n;
    };

    async function apply(profile, choices = {}, { discord = null } = {}) {
        sweep();
        const p = cache.get(String(profile.id));
        if (!p) return { ok: false, code: 'no_preview', message: 'Upload the pack again (a preview is kept for 30 minutes).' };
        const r = await addItems(profile, p, choices, discord);
        cache.delete(String(profile.id));
        return r;
    }

    let shown = null;
    /** Our own sets for the page. The texts are the same for everybody, so they are filled once. */
    function readySets() {
        return shown ||= Promise.all(READY_SETS.map(async ({ key, name, description, content }) => ({ key, name, description, discord: content.automations.some(postsInDiscord),
            items: [...await Promise.all(content.automations.map(async (a) => {
                const ev = { ...eventType(a.trigger_type)?.sample, type: a.trigger_type };
                return { kind: 'automation', name: a.name, note: a.note, ...(await outline(a, render ? (text) => render(text, { ev, profileId: 0, vars: a.example?.vars, stream: async () => a.example?.stream }) : undefined)) };
            })), ...(content.overlays || []).map((o) => ({ kind: 'overlay', name: o.name, note: o.note }))] })))
            .catch((err) => { shown = null; throw err; });
    }
    async function addReady(profile, key, { discord = null } = {}) {
        const set = READY_SETS.find((s) => s.key === key);
        if (!set) return { ok: false, code: 'unknown_set', message: 'That set does not exist. Reload the page.' };
        if (!discord && set.content.automations.every(postsInDiscord)) return { ok: false, code: 'discord', message: 'Choose the Discord server and channel first.' };
        return addItems(profile, { content: set.content, pack: { name: set.name }, signature: 'valid', items: await itemsOf(profile, set.content) }, {}, discord);
    }

    /** Adds what is in a pack (p: { content, pack, items, signature }), all of it switched off. */
    async function addItems(profile, p, choices, discord) {
        const choose = (it) => (it.conflict ? (CHOICES.includes(choices?.[it.key]) ? choices[it.key] : 'skip') : 'add');
        const results = [];
        const res = (it, result, detail = '') => results.push({ key: it.key, kind: it.kind, name: it.name, result, detail });
        const c = p.content;
        const byRef = (kind, ref) => (c[PLURAL[kind]] || []).find((x) => (x.ref || null) === ref);
        const lower = (s) => String(s || '').toLowerCase();
        const ids = new Map();
        const notesFor = new Map();
        const createdAutos = [];

        // automations first (timers may run one; "run another automation" steps are resolved afterwards)
        let haveA = await sources.listAutomations(profile.id);
        for (const it of p.items.filter((x) => x.kind === 'automation')) {
            if (it.problem) { res(it, 'skipped', it.problem); continue; }
            const a = byRef('automation', it.ref);
            const mode = choose(it);
            if (mode === 'skip') { res(it, 'skipped', LEFT_OUT); continue; }
            if (it.discord && !discord) { res(it, 'skipped', 'It posts in Discord: choose the server and channel, then add it again'); continue; }
            const draft = { name: it.name, enabled: false, trigger_type: a.trigger_type, trigger_config: a.trigger_config || {}, conditions: a.conditions || [], actions: placeholder(a.actions) };
            const chk = checkAutomation(draft);
            if (!chk.ok) { res(it, 'skipped', `It cannot be added: ${chk.errors.slice(0, 2).join(' ')}`); continue; }
            // Created with no steps first; the steps are written once every automation of the pack has its id (below).
            const value = { ...chk.value, actions: [], enabled: false };
            let id;
            if (mode === 'replace') {
                const old = haveA.find((h) => lower(h.name) === lower(it.name));
                await sources.updateAutomation(profile.id, old.id, { ...value, name: old.name });
                id = old.id;
            } else {
                if (mode === 'rename') value.name = freeName(it.name, (n) => haveA.some((h) => lower(h.name) === lower(n)), 100);
                id = await sources.createAutomation(profile.id, value);
                haveA = [...haveA, { id, name: value.name }];
            }
            ids.set(it.ref, id);
            createdAutos.push({ it, id, value, mode });
        }
        for (const x of createdAutos) {
            const notes = new Set();
            const a = byRef('automation', x.it.ref);
            const resolved = resolveRefs(a.actions, ids, notes, discord);
            const chk = checkAutomation({ ...x.value, actions: resolved });
            const name = x.mode === 'replace' ? haveA.find((h) => h.id === x.id)?.name || x.value.name : x.value.name;
            if (!chk.ok) notes.add(`Its steps could not be added (${chk.errors.slice(0, 2).join(' ')}), so it has none yet`);
            await sources.updateAutomation(profile.id, x.id, { ...x.value, actions: chk.ok ? chk.value.actions : [], enabled: false, name });
            notesFor.set(x.it.key, [...notes]);
            res(x.it, x.mode === 'replace' ? 'replaced' : 'created', ['Added switched off', ...(x.it.note ? [x.it.note] : []), ...notes].join('. '));
        }

        let haveO = await sources.listOverlays(profile.id);
        for (const it of p.items.filter((x) => x.kind === 'overlay')) {
            if (it.problem) { res(it, 'skipped', it.problem); continue; }
            const ov = byRef('overlay', it.ref);
            const mode = choose(it);
            if (mode === 'skip') { res(it, 'skipped', LEFT_OUT); continue; }
            if (mode === 'replace') {
                const old = haveO.find((h) => lower(h.name) === lower(it.name));
                await sources.updateOverlay(profile.id, old.id, { config: ov.config || {} });
                res(it, 'replaced', 'Its settings were replaced; its address in OBS stays the same');
                continue;
            }
            const name = mode === 'rename' ? freeName(it.name, (n) => haveO.some((h) => lower(h.name) === lower(n)), 80) : it.name;
            const r = await sources.createOverlay(profile.id, { type: ov.type, name, config: ov.config || {} });
            if (!r.ok) { res(it, 'skipped', r.message || 'It could not be added'); continue; }
            haveO = [...haveO, { id: r.id, name }];
            res(it, 'created', 'Added with its own new address: add it to OBS from the Overlays page. Pictures and sounds you uploaded are not part of a pack');
        }

        let haveT = await sources.listTimers(profile.id);
        for (const it of p.items.filter((x) => x.kind === 'timer')) {
            const t = byRef('timer', it.ref);
            const mode = choose(it);
            if (mode === 'skip') { res(it, 'skipped', LEFT_OUT); continue; }
            const v = { name: it.name, message: t.message || '', extraMessages: t.extraMessages || [], rotation: t.rotation, intervalMin: t.intervalMin, enabled: false, onlyLive: !!t.onlyLive,
                minChatLines: t.minChatLines || 0, platforms: t.platforms || 'all', automationId: t.automationRef ? ids.get(t.automationRef) || null : null,
                onlyCategory: cleanTimerCategory(t.onlyCategory), onlyCategoryOp: t.onlyCategoryOp === 'contains' ? 'contains' : 'eq' };
            if (!v.message && !v.automationId) { res(it, 'skipped', 'It has no message, and the automation it ran was not added'); continue; }
            if (mode === 'replace') {
                const old = haveT.find((h) => lower(h.name) === lower(it.name));
                await sources.updateTimer(profile.id, old.id, { ...v, name: old.name });
                res(it, 'replaced', 'Replaced and switched off');
                continue;
            }
            if (mode === 'rename') v.name = freeName(it.name, (n) => haveT.some((h) => lower(h.name) === lower(n)), 100);
            const id = await sources.createTimer(profile.id, v);
            haveT = [...haveT, { id, name: v.name }];
            res(it, 'created', 'Added switched off');
        }

        const bots = await sources.channelBots(profile.id);
        let haveC = await sources.listCommands(profile.id);
        for (const it of p.items.filter((x) => x.kind === 'command')) {
            if (it.problem) { res(it, 'skipped', it.problem); continue; }
            const cmd = byRef('command', it.ref);
            const mode = choose(it);
            if (mode === 'skip') { res(it, 'skipped', LEFT_OUT); continue; }
            const targets = bots.filter((b) => !cmd.platform || b.platform === cmd.platform || !bots.some((x) => x.platform === cmd.platform));
            let name = it.name.slice(1);
            if (mode === 'rename') name = freeName(name, (n) => haveC.some((h) => h.name === n && targets.some((b) => b.id === h.channelBotId)), 50, '');
            let done = 0;
            for (const b of targets) {
                const old = haveC.find((h) => h.name === name && h.channelBotId === b.id);
                const v = { name, response: cmd.response, cooldown: cmd.cooldown, modOnly: !!cmd.modOnly, broadcasterOnly: !!cmd.broadcasterOnly };
                if (old && mode === 'replace') { await sources.updateCommand(old.id, v); done++; } else if (!old) { await sources.createCommand(b.id, v); done++; }
            }
            haveC = await sources.listCommands(profile.id);
            res(it, done ? (mode === 'replace' ? 'replaced' : 'created') : 'skipped', done ? `!${name} added switched off on ${done} channel${done === 1 ? '' : 's'}` : 'Nothing to add');
        }

        for (const it of p.items.filter((x) => x.kind === 'reward')) {
            const r = byRef('reward', it.ref);
            const mode = choose(it);
            if (mode === 'skip') { res(it, 'skipped', 'A saved reward has that name; you chose to leave it out'); continue; }
            const title = mode === 'rename' ? `${it.name} 2`.slice(0, 45) : it.name;
            await sources.saveReward(profile.id, { ...r, title, enabled: false }, { replace: mode === 'replace' });
            res(it, mode === 'replace' ? 'replaced' : 'created', 'Saved, not created on Twitch or Kick. Use "Recreate under CertiFried" on the Import page when you want it');
        }

        const counts = {};
        for (const r of results) counts[r.result] = (counts[r.result] || 0) + 1;
        await log(profile, 'import', p.pack.name, { counts, signature: p.signature });
        return { ok: true, results, counts, pack: p.pack };
    }

    return {
        catalog, exportPack, preview, apply, readySets, addReady,
        getPreview(profile) { sweep(); const p = cache.get(String(profile.id)); return p ? { id: p.id, pack: p.pack, signature: p.signature, locks: p.locks, items: p.items } : null; },
        clear(profile) { cache.delete(String(profile.id)); },
    };
}

export default { createPackService, portable, unknownSteps, mapSteps, outline, PACK_LIMITS, KINDS, CHOICES };
