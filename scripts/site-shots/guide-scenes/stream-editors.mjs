// Screenshot for the stream-editors guide: Editors and activity in Studio Web, rendered the way dashboard/routes/studio-web-wave-h.js does it. The
// editors and the changes, which the page's script reads from /stream/bot/api/editors and /activity, are invented.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export default async function ({ page, ctx }) {
    const imp = (rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);
    const [{ EDITOR_AREAS, AREA_KEYS, INVITE_DAYS, areaOfPath }, log, { CHANNEL_MENU }] = await Promise.all([imp('core/stream-bot/activity/editors.js'), imp('core/stream-bot/activity/log.js'), imp('core/site-places.js')]);
    const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
    const menu = CHANNEL_MENU.flatMap((s) => s.pages);
    ctx.stub(/^\/stream\/bot\/api\/editors$/, () => ({
        ok: true, editing: [], twitch: { ok: true, list: [] },
        editors: [{ id: 1, userName: 'BrambleByte', label: 'Mod', areas: ['commands', 'timers', 'giveaways'], status: 'active', acceptedAt: ago(60 * 24 * 12) }, { id: 2, userName: null, label: 'Hazel', areas: ['filters', 'moderation'], status: 'invited', expired: false }],
    }));
    const entry = (id, minutes, kind, actor, action, target, area, detail) => ({ id, at: ago(minutes), kind, actor, action, target, area, detail });
    ctx.stub(/^\/stream\/bot\/api\/activity$/, () => ({
        ok: true, more: false, entries: [
            entry(9, 14, 'editor', 'BrambleByte', 'edit', '!discord', 'commands', { before: { reply: 'Join us!' }, after: { reply: 'Join us in the hollow!' } }),
            entry(8, 95, 'editor', 'BrambleByte', 'on', 'Socials', 'timers', null),
            entry(7, 240, 'owner', null, 'add', 'Confetti', 'rewards', { after: { cost: 2000 } }),
        ],
    }));
    page('stream-editors-page', 'studio-web-editors', () => ({
        inviteDays: INVITE_DAYS, kept: menu.filter((p) => !areaOfPath(p.href)).map((p) => p.label),
        areas: AREA_KEYS.map((k) => ({ key: k, label: EDITOR_AREAS[k].label, pages: menu.filter((p) => areaOfPath(p.href) === k).map((p) => p.label) })),
        logAreas: Object.entries(log.AREAS).map(([key, label]) => ({ key, label })), kinds: log.ACTOR_KINDS.map((key) => ({ key, label: log.ACTOR_LABELS[key] })),
    }), {
        alt: 'Editors and activity: BrambleByte may change commands, timers and giveaways, an invite for Hazel was not used yet, and below is the form for another invite with a tick box for each part.',
        guides: ['stream-editors'], height: 1300,
    });
}
