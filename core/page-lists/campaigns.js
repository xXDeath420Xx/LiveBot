/* RPG page: open campaigns, as /rpg campaign create and end (core/rpg-campaign-manager.js). One made here waits for players: nobody is in it yet. */
import RPGCampaignManager from '../rpg-campaign-manager.js';
import pool from '../../utils/db.js';
import { count, n, no, yes } from './words.js';

const STATES = { setup: ['Not played yet', 'info'], active: ['Running', 'ok'], paused: ['Paused', 'warn'] };
const OVER = 'That campaign has ended already.';

export default {
    async rows({ guildId }) {
        const [rows] = await pool.execute(
            `SELECT c.*, m.module_name, (SELECT COUNT(*) FROM dnd_campaign_players p WHERE p.campaign_id = c.campaign_id) AS players
               FROM dnd_campaigns c LEFT JOIN dnd_campaign_modules m ON m.module_id = c.module_id
              WHERE c.guild_id = ? AND c.status IN ('setup', 'active', 'paused')
              ORDER BY c.last_session_at DESC, c.campaign_id DESC LIMIT 100`, [guildId]);
        return rows.map((c) => ({
            id: c.campaign_id, name: c.campaign_name, state: STATES[c.status],
            facts: [`Number ${c.campaign_id}`, c.module_name || c.setting, `${n(c.players)} of ${count(c.max_players, 'player', 'players')}`,
                Number(c.session_count) ? count(c.session_count, 'session', 'sessions') : null, c.last_session_at ? ['Last played ', { at: new Date(c.last_session_at).getTime() }] : null],
            can: ['edit', 'stop'],
            values: { name: c.campaign_name, theme: c.theme, difficulty: c.difficulty, ai_personality: c.ai_personality || 'classic', max_players: c.max_players },
        }));
    },
    async options() {
        const modules = await RPGCampaignManager.getModules();
        return { adventure: [{ value: '', label: 'None, the story is made up as you play' }, ...modules.map((m) => ({ value: m.module_id, label: `${m.module_name} (levels ${m.min_level} to ${m.max_level})` }))] };
    },
    async add({ guildId }, v) {
        const adventure = v.adventure ? await RPGCampaignManager.findModule(v.adventure) : null;
        const c = await RPGCampaignManager.createCampaign(guildId, null, {
            name: v.name, type: adventure ? 'official' : 'homebrew', moduleId: adventure?.module_id ?? null, setting: v.setting || adventure?.setting || undefined,
            theme: v.theme, difficulty: v.difficulty, maxPlayers: v.max_players, aiPersonality: v.ai_personality,
        });
        return yes(`Added. Members join with /rpg campaign join campaign:${c.campaign_id} and play with /rpg session start.`, `Added the campaign "${c.campaign_name}"`);
    },
    async edit({ guildId }, id, v) {
        const done = await RPGCampaignManager.updateCampaign(guildId, id, { name: v.name, theme: v.theme, difficulty: v.difficulty, maxPlayers: v.max_players, aiPersonality: v.ai_personality });
        return done ? yes('Saved. The story goes on with it.', `Changed the campaign "${v.name}"`) : no(OVER);
    },
    actions: {
        async stop({ guildId }, id) {
            const c = await RPGCampaignManager.getOpenCampaign(Number(id) || 0, guildId);
            if (!c || !await RPGCampaignManager.endCampaign(c.campaign_id)) return no(OVER);
            return yes(`${c.campaign_name} has ended. Its players can start or join another campaign.`, `Stopped the campaign "${c.campaign_name}"`);
        },
    },
};
