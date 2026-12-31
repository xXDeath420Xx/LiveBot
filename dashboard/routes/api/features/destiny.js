/**
 * Destiny 2 API, for the page "Destiny 2" (destiny). The settings themselves are the `destiny` spec, saved through /feature-config/destiny.
 *   GET    /api/guilds/:guildId/destiny                  the source, the clans and the linked members
 *   GET    /api/guilds/:guildId/destiny/board/:board     the first 25 of a leaderboard
 *   POST   /api/guilds/:guildId/destiny/clans            add a clan ({ clan: name, number or address })
 *   DELETE /api/guilds/:guildId/destiny/clans/:clanId    take it out ({ old }: what becomes of the roles it gave)
 *   PUT    /api/guilds/:guildId/destiny/clans/:clanId/roles   the roles for its members ({ roles: { all, founder, ... }, old })
 *   POST   /api/guilds/:guildId/destiny/roles/settle     what becomes of the roles given so far ({ old }), while they are switched off, or with
 *                                                        { clan } of the roles of a clan that no longer exists
 * `old` is 'keep' or 'take'. Where members have such a role and it is missing, the answer is 409 with { ask: { count } } and nothing changes.
 *   DELETE /api/guilds/:guildId/destiny/links/:userId    remove what a member said about their Bungie name
 * The rules are in core/destiny/, which /destiny uses as well.
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { BungieError, NOT_READY, notReady, sourceStatus } from '../../../../core/destiny/bungie.js';
import { addClan, clansOf, removeClan } from '../../../../core/destiny/clans.js';
import { names } from '../../../../core/destiny/definitions.js';
import { BOARDS, leaderboard, linksOf, unlinkMember } from '../../../../core/destiny/links.js';
import { canSignIn } from '../../../../core/destiny/signin.js';
import { clanRolesOf, givenCount, notForAClan, rolesOfClan, saveClanRoles, settle } from '../../../../core/destiny/roles.js';
import { mentionNames } from '../../../../core/embed-user-names.js';

const router = express.Router({ mergeParams: true });
const guildOf = (req) => global.botManager?.getClientForGuild?.(req.params.guildId)?.guilds.cache.get(req.params.guildId) ?? null;
const ID = /^\d{1,20}$/;

/** What went wrong, for the person at the page. */
function fail(res, what, err) {
    if (err instanceof BungieError) return res.status(['busy', 'maintenance', 'off', 'names', 'failed', 'not_set_up'].includes(err.kind) ? 503 : 400).json({ error: err.message });
    if (notReady(err)) return res.status(503).json({ error: NOT_READY });
    logger.error(`[API Destiny] ${what}`, { error: err.message });
    return res.status(500).json({ error: 'Something went wrong. Try again in a moment.' });
}

const decided = (req) => (['keep', 'take'].includes(req.body?.old) ? req.body.old : null);
const nameIn = (found, id) => found?.[id] || 'Not in the server';

router.get('/', async (req, res) => {
    const g = req.params.guildId;
    try {
        const [source, known, clans, links] = [await sourceStatus(), await names(), await clansOf(g), await linksOf(g)];
        const [guild, roles, given] = [guildOf(req), await clanRolesOf(g), await givenCount(g)];
        const gone = {};
        for (const c of clans) if (c.gone_since) gone[c.clan_id] = await givenCount(g, await rolesOfClan(g, c.clan_id));
        const people = await mentionNames(guild, new Set(links.map((l) => l.user_id)));
        const wrong = (mine) => (guild ? [...new Set(Object.values(mine).map((id) => notForAClan(guild.roles.cache.get(id))).filter(Boolean))] : []);
        res.json({
            source: { ...source, names: !!known.version, signIn: canSignIn() },
            given,
            clans: clans.map((c) => ({ id: c.clan_id, name: c.name, tag: c.tag, members: c.members, checked: c.checked_at, problem: c.problem, gone: c.gone_since ? { given: gone[c.clan_id] } : null, roles: roles[c.clan_id] || {}, roleProblems: wrong(roles[c.clan_id] || {}) })),
            links: links.map((l) => ({ id: l.user_id, member: nameIn(people, l.user_id), name: l.bungie_name, confirmed: Number(l.confirmed) === 1, since: l.linked_at, read: l.synced_at, problem: l.problem ? new BungieError(l.problem).message : null })),
        });
    } catch (err) { fail(res, 'the page could not be read', err); }
});

router.get('/board/:board', async (req, res) => {
    if (!Object.hasOwn(BOARDS, req.params.board)) return res.status(404).json({ error: 'There is no such leaderboard.' });
    try {
        const b = BOARDS[req.params.board];
        const rows = await leaderboard(req.params.guildId, req.params.board, { limit: 25 });
        const people = await mentionNames(guildOf(req), new Set(rows.map((r) => r.user_id)));
        res.json({ note: b.note || null, rows: rows.map((r) => ({ member: nameIn(people, r.user_id), name: r.bungie_name, confirmed: Number(r.confirmed) === 1, value: b.text(r.value) })) });
    } catch (err) { fail(res, 'a leaderboard could not be read', err); }
});

router.post('/clans', async (req, res) => {
    try {
        const clan = await addClan(req.params.guildId, String(req.body?.clan ?? '').slice(0, 300));
        res.locals.changeSummary = `Added the Destiny clan ${clan.name}`;
        res.json({ success: true, name: clan.name });
    } catch (err) { fail(res, 'a clan could not be added', err); }
});

router.delete('/clans/:clanId', async (req, res) => {
    if (!ID.test(req.params.clanId)) return res.status(404).json({ error: 'That clan is not in the list.' });
    try {
        const name = (await clansOf(req.params.guildId)).find((c) => c.clan_id === req.params.clanId)?.name;
        const roles = await rolesOfClan(req.params.guildId, req.params.clanId), count = await givenCount(req.params.guildId, roles);
        if (count && !decided(req)) return res.status(409).json({ error: 'Say what becomes of the roles this clan gave.', ask: { count } });
        if (count) await settle(req.params.guildId, decided(req), roles);
        if (!await removeClan(req.params.guildId, req.params.clanId)) return res.status(404).json({ error: 'That clan is not in the list any more. Reload the page.' });
        res.locals.changeSummary = `Removed the Destiny clan ${name}`;
        res.json({ success: true });
    } catch (err) { fail(res, 'a clan could not be removed', err); }
});

router.put('/clans/:clanId/roles', async (req, res) => {
    if (!ID.test(req.params.clanId)) return res.status(404).json({ error: 'That clan is not in the list.' });
    const guild = guildOf(req);
    if (!guild) return res.status(503).json({ error: 'The bot is not connected to this server right now.' });
    try {
        const done = await saveClanRoles(guild, req.user?.id, req.params.clanId, req.body?.roles, decided(req));
        if (done.error) return res.status(400).json({ error: done.error });
        if (done.ask) return res.status(409).json({ error: 'Say what becomes of the roles given so far.', ask: done.ask });
        res.locals.changeSummary = 'Changed the roles for members of a Destiny clan';
        res.json({ success: true });
    } catch (err) { fail(res, 'the roles of a clan could not be saved', err); }
});

router.post('/roles/settle', async (req, res) => {
    if (!decided(req)) return res.status(400).json({ error: 'Say whether the roles stay or are taken back.' });
    try {
        const clan = req.body?.clan;
        if (clan !== undefined && !ID.test(String(clan))) return res.status(404).json({ error: 'That clan is not in the list.' });
        await settle(req.params.guildId, decided(req), clan === undefined ? null : await rolesOfClan(req.params.guildId, String(clan)));
        res.locals.changeSummary = decided(req) === 'keep' ? 'Let members keep the roles a Destiny clan gave them' : 'Took back the roles a Destiny clan gave';
        res.json({ success: true });
    } catch (err) { fail(res, 'the given roles could not be settled', err); }
});

router.delete('/links/:userId', async (req, res) => {
    if (!ID.test(req.params.userId)) return res.status(404).json({ error: 'That link is not in the list.' });
    try {
        if (!await unlinkMember(req.params.guildId, req.params.userId)) return res.status(404).json({ error: 'That link is not in the list any more. Reload the page.' });
        res.locals.changeSummary = 'Removed the Bungie name of a member';
        res.json({ success: true });
    } catch (err) { fail(res, 'a link could not be removed', err); }
});

export default router;
