/*
 * Stream bot import: "Remove what this import added" (the Import page, a past import).
 *
 *   planRemoval({ store, importStore, profileId, importId })   → { imp, remove: [{ row, name, type, ids }], left: [{ name, why }] } | null
 *   removeImport({ … })                                        → { removed, left, report } | null       (null: no such import)
 *
 * Removed is only what the import created and nobody touched since:
 *   automations        still off and exactly as the importer wrote them, not linked by hand, and not used by anything that stays (another
 *                      automation, a timer, the loyalty store, a deck, an overlay, the effect board)
 *   channel commands   still off, never used and never saved again                 timers   still off, never sent and unchanged
 *   saved rewards      not made again under CertiFried                             banned words   not applied anywhere
 * Counters, quotes, viewers, groups and replies put into ready-made commands stay: they cannot be told apart from the streamer's own.
 * Each removed thing also loses its line in stream_bot_import_items, so importing the same file again brings it back.
 * Tested in tests/stream-bot-import-remove.test.js.
 */
import { mapSteps } from '../actions.js';
import { untouchedAutomation, untouchedCommand, untouchedTimer } from './apply.js';

const idsOf = (ref, prefix) => String(ref || '').split(',').filter((x) => x.startsWith(prefix)).map((x) => Number(x.slice(prefix.length))).filter(Boolean);
/** The automations an automation's steps point at. */
function pointsAt(a) {
    const out = [];
    mapSteps(a?.actions, (s) => { if (Number(s?.automationId) > 0) out.push(Number(s.automationId)); return s; });
    return out;
}

export async function planRemoval({ store, importStore, profileId, importId }) {
    const imp = await importStore.getImport(profileId, importId);
    if (!imp) return null;
    const remove = [];
    const left = [];
    for (const r of imp.report?.results || []) {
        if (r.result !== 'created' || r.removed) continue;
        const row = await importStore.getItem(profileId, r.source, r.kind, r.sourceId);
        const add = (type, ids = []) => remove.push({ row, name: r.name, type, ids });
        const keep = (why) => left.push({ name: r.name, why });
        switch (row?.target_kind) {
            case 'automation': {
                const [id] = idsOf(row.target_ref, 'automation:');
                const a = id ? await store.getAutomation(profileId, id) : null;
                if (!a) break;   // deleted by the streamer already
                if (untouchedAutomation(a, row)) add('automation', [id]); else keep(a.enabled ? 'It is on' : 'You changed it');
                break;
            }
            case 'channel_command': {
                const rows = [];
                for (const id of idsOf(row.target_ref, 'cc:')) { const c = await importStore.getChannelCommand(id); if (c) rows.push(c); }
                if (!rows.length) break;
                if (rows.every(untouchedCommand)) add('command', rows.map((c) => Number(c.id))); else keep(rows.some((c) => Number(c.is_enabled)) ? 'It is on' : 'You changed or used it');
                break;
            }
            case 'bot_timer': {
                const t = await importStore.getBotTimerFull(idsOf(row.target_ref, 'timer:')[0] || 0);
                if (!t) break;
                if (row.data?.hash && untouchedTimer(t, profileId, row)) add('timer', [Number(t.id)]); else keep(Number(t.is_enabled) ? 'It is on' : 'It may have been changed');
                break;
            }
            case 'reward_definition': if (row.data?.recreated) keep('You made it again under CertiFried'); else add('saved'); break;
            case 'pending_words': if (row.data?.applied || row.data?.twitch) keep('Its words are in use'); else add('saved'); break;
            default: break;   // counters, quotes, viewers, groups, ready-made replies: see above
        }
    }
    // An automation something else uses stays, and so does what that one points at.
    if (remove.some((x) => x.type === 'automation')) {
        const going = new Map(remove.filter((x) => x.type === 'automation').map((x) => [x.ids[0], x]));
        const timers = new Set(remove.filter((x) => x.type === 'timer').flatMap((x) => x.ids));
        const all = await store.listAutomations(profileId);
        const uses = await importStore.automationUses(profileId);
        for (;;) {
            const held = new Set([...uses.other, ...uses.timers.filter((t) => !timers.has(t.id)).map((t) => t.automationId), ...all.filter((a) => !going.has(Number(a.id))).flatMap(pointsAt)]);
            const stay = [...going.keys()].filter((id) => held.has(id));
            if (!stay.length) break;
            for (const id of stay) { left.push({ name: going.get(id).name, why: 'Something you kept uses it' }); going.delete(id); }
        }
        return { imp, remove: remove.filter((x) => x.type !== 'automation' || going.has(x.ids[0])), left };
    }
    return { imp, remove, left };
}

export async function removeImport({ store, importStore, profileId, importId, now = () => new Date() }) {
    const plan = await planRemoval({ store, importStore, profileId, importId });
    if (!plan) return null;
    const gone = new Set();
    // Timers first: one may run an automation that goes too.
    for (const x of [...plan.remove].sort((a, b) => Number(b.type === 'timer') - Number(a.type === 'timer'))) {
        for (const id of x.ids) {
            if (x.type === 'automation') await store.deleteAutomation(profileId, id);
            else if (x.type === 'command') await importStore.deleteChannelCommand(id);
            else if (x.type === 'timer') await importStore.deleteTimer(profileId, id);
        }
        await importStore.deleteItem(profileId, x.row.id);
        gone.add(`${x.row.source}|${x.row.kind}|${x.row.source_id}`);
    }
    const report = plan.imp.report;
    for (const r of report?.results || []) if (r.result === 'created' && gone.has(`${r.source}|${r.kind}|${String(r.sourceId).slice(0, 191)}`)) { r.removed = true; r.links = []; }
    if (gone.size) {
        const summary = { ...(plan.imp.summary || {}), removed: (plan.imp.summary?.removed || 0) + gone.size, removedAt: now().toISOString() };
        await importStore.finishImport(importId, { summary, report });
    }
    return { removed: gone.size, left: plan.left, report };
}

export default { planRemoval, removeImport };
