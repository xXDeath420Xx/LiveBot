/*
 * GET /home: where signing in leads. Your servers and your channels side by side, the channels you help on, the Studio app,
 * and what needs a look (core/site-places.js has the menus that go with it).
 *
 * Only what is yours: the servers are the ones /dashboard lists for you, channels are your own, and somebody else's channel is
 * there when its owner gave you a part of it. Whoever has the old layout is sent to /dashboard. Somebody signed in with Kick or
 * Twitch only (no Discord) sees what that sign-in opens, and what a Discord sign-in would add.
 *
 * The page does not wait for Discord or Kick. What only they can say (whether you hold a bot-manager role in a server, whether
 * Kick still sends the bot your channel's events) is left out at first; js/places.js then asks for /home?wait=1 and swaps the
 * parts in. Nothing here writes: looking at the page does not start a stream bot profile.
 *
 * While somebody works on another streamer's channel, every address about a channel is that streamer's (editors.js). Their own
 * channels are then not linked, but the way back to them is.
 */
import express from 'express';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { plainText } from '../../core/perm-drift-logic.js';
import { countDrift, getDriftState } from '../../core/security-guard-settings.js';
import { FOR_EVERYBODY } from '../../core/site-places.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { createEditorStore, EDITOR_AREAS } from '../../core/stream-bot/activity/editors.js';
import { connectionHealth } from '../../core/stream-bot/live.js';
import { liveState, within } from './stream-bot.js';
import { playersOf } from './music-player.js';

const SHOWN = 8;
const PLATFORM = { twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube' };

/** Your own servers first, then those with something to fix, then by name. */
export function orderServers(guilds, ownIds, toFix) {
    const own = new Set(ownIds.map(String));
    return guilds.map((g) => ({ ...g, id: String(g.id), own: own.has(String(g.id)), toFix: toFix.get(String(g.id)) || 0 }))
        .sort((a, b) => Number(b.own) - Number(a.own) || Number(b.toFix > 0) - Number(a.toFix > 0) || String(a.name).localeCompare(String(b.name)));
}

/** What a sign-in without Discord opens: [{ platform, name, text, href }]. */
export function otherSignIns(session) {
    const out = [];
    const tokes = session?.tokesUser;     // Kick Defender's own sign-in, with Kick or Twitch (routes/auth-tokes-bot.js)
    if (tokes) out.push({ platform: PLATFORM[tokes.platform] || 'Kick', name: tokes.name || tokes.login || 'Your account', text: 'Kick Defender for your channel', href: '/kick' });
    const twitch = session?.twitchUser;   // schedules (routes/auth-twitch.js)
    if (twitch) out.push({ platform: 'Twitch', name: twitch.display_name || twitch.login || 'Your account', text: 'Your schedules', href: '/my-schedules' });
    return out;
}

export function createHomeRouter({ guildsFor, db = pool, streamBot = getStreamBot, editors = null, drift = { countDrift, getDriftState }, health = connectionHealth, playersOfPerson = playersOf, everybody = FOR_EVERYBODY }) {
    const router = express.Router();
    let editorStore = editors;

    async function servers(req, wait) {
        const guilds = await guildsFor(req, { ask: wait });
        const toFix = await drift.countDrift(guilds.map((g) => g.id)).catch(() => new Map());
        const list = orderServers(guilds, (req.user.guilds || []).filter((g) => g.owner === true).map((g) => g.id), toFix);
        const shown = list.slice(0, SHOWN).map((g) => {
            const cached = globalThis.botManager?.getClientForGuild?.(g.id)?.guilds?.cache?.get(g.id);
            return { id: g.id, name: g.name, icon: g.icon || null, own: g.own, toFix: g.toFix, members: cached?.memberCount || null };
        });
        const look = [];
        for (const g of list.filter((x) => x.toFix && x.own).slice(0, 6)) {
            for (const p of ((await drift.getDriftState(g.id))?.problems || []).slice(0, 2)) {
                look.push({ where: g.name, text: plainText(p.text), href: `/manage/${g.id}${/^[a-z0-9-]{1,64}$/.test(String(p.page || '')) ? `?page=${p.page}` : ''}` });
            }
        }
        return { shown, total: list.length, othersToFix: list.slice(SHOWN).filter((g) => g.toFix).length, look, more: guilds.unasked === true };
    }

    async function channels(req, wait) {
        const sb = await streamBot();
        const profile = await sb.store.getProfileByOwner(req.user.id);
        if (!profile) return { list: [], studio: null, look: [], more: false };
        const linked = await sb.store.listChannels(profile.id);
        const [live, states, devices] = await Promise.all([
            liveState(sb.store, profile.id, linked), within(wait ? 4000 : 1000, health(db, sb.store, profile, { ask: wait })), sb.store.listDevices(profile.id)]);
        // Only what is certain: an answer that did not come is not a broken connection.
        const known = new Map((states || []).filter((h) => h.platform !== 'kick' || h.webhook?.known).map((h) => [h.channel.id, h.ok]));
        const list = live.map((c) => ({ platform: PLATFORM[c.platform] || c.platform, name: c.display_name || c.login, live: c.live === true, broken: known.get(c.id) === false }));
        const pc = devices.filter((d) => d.kind === 'studio' && !d.revokedAt).sort((a, b) => new Date(b.lastSeenAt || 0) - new Date(a.lastSeenAt || 0))[0];
        return {
            list, studio: pc ? { name: pc.name, on: Date.now() - new Date(pc.lastSeenAt || 0).getTime() < 3 * 60_000 } : null,
            look: list.filter((c) => c.broken).map((c) => ({ where: c.name, text: `The bot is not connected to your ${c.platform} channel.`, href: '/stream/bot/connections' })),
            more: !wait && linked.some((c) => !known.has(c.id)),
        };
    }

    /** Other people's channels this person may work on: { name, areas, profileId, href, working }. */
    async function helping(req) {
        editorStore ||= createEditorStore({ db });
        const working = Number(req.session?.cfEditFor?.profileId) || null;
        return (await editorStore.editableBy(req.user.id)).filter((e) => e.areas.length)
            .map((e) => ({ name: e.ownerName, areas: e.areas.map((a) => EDITOR_AREAS[a].label), profileId: e.profileId, href: EDITOR_AREAS[e.areas[0]].pages[0], working: working === e.profileId }));
    }

    router.get('/home', async (req, res) => {
        const signIns = otherSignIns(req.session);
        const user = req.isAuthenticated?.() && req.user?.id ? req.user : null;
        if (!user && !(everybody && signIns.length)) return res.redirect('/auth/discord?returnTo=%2Fhome');
        if (user && !res.locals.newLayout) return res.redirect('/dashboard');
        const wait = req.query.wait === '1';
        const part = (name, p, empty) => p.catch((err) => { logger.error(`[Home] ${name} failed`, { error: err.message }); return { ...empty, failed: true }; });
        const nothing = { shown: [], total: 0, othersToFix: 0, look: [], more: false };
        const [s, c, h, players] = !user ? [nothing, { list: [], studio: null, look: [], more: false }, [], []] : await Promise.all([
            part('servers', servers(req, wait), nothing),
            part('channels', channels(req, wait), { list: [], studio: null, look: [], more: false }),
            helping(req).catch(() => []),     // the table is newer than the page
            playersOfPerson(user).catch(() => []),
        ]);
        if (h.some((e) => e.working)) Object.assign(c, { list: [], studio: null, look: [], more: false });
        return res.set('Cache-Control', 'no-store').render('home-places', { user, signIns, servers: s, channels: c, helping: h, players, look: [...c.look, ...s.look].slice(0, 8), more: !wait && (s.more || c.more) });
    });
    return router;
}

export default createHomeRouter;
