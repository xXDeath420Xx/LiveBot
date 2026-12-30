/*
 * Tables without a server id that belong to a row which has one: the members of an activity check, the votes of a poll, the
 * questions of a form. Whoever deletes such a row for good deletes these first; afterwards nothing leads to them any more and
 * they would stay for ever. Used when the bot has left a server (core/departed-guild-data-purge.js), by /privacy delete
 * (core/privacy-manager.js) and when a row is past its retention window (jobs/retention-sweeper.js: a ticket and its rating).
 *
 * A table with a foreign key ON DELETE CASCADE goes with its row by itself and is not listed here (suggestion_votes with
 * suggestions, competition_entries with grow_competitions). unlistedChildren() finds new ones: tests/child-tables.test.js asks it
 * about the migrations, tests/privacy-map-db.test.js about the migrated CI database. Pure data and SQL text, no database import.
 */

/** { table: [its column, the table of the row it belongs to, that table's key] } */
export const CHILD_TABLES = Object.freeze({
    activity_audit_members: ['audit_id', 'activity_audits', 'audit_id'],
    activity_audit_action_targets: ['action_id', 'activity_audit_actions', 'action_id'],
    steam_game_night_rsvps: ['night_id', 'steam_game_nights', 'id'],
    event_date_votes: ['poll_id', 'event_date_polls', 'id'],
    poll_votes: ['poll_id', 'polls', 'id'],
    emoji_hunt_guesses: ['hunt_id', 'emoji_hunts', 'id'],
    fishing_tournament_entries: ['tournament_id', 'fishing_tournaments', 'id'],
    ticket_feedback: ['ticket_id', 'tickets', 'id'],
    ticket_form_questions: ['form_id', 'ticket_forms', 'form_id'],
    reaction_role_mappings: ['panel_id', 'reaction_role_panels', 'id'],
    twitch_schedule_custom_days: ['sync_id', 'twitch_schedule_sync_config', 'id'],
    twitch_clip_seen: ['feed_id', 'twitch_clip_feeds', 'id'],
    voice_transcription_segments: ['session_id', 'voice_transcription_sessions', 'id'],
    dnd_campaign_locations: ['campaign_id', 'dnd_campaigns', 'campaign_id'],
    dnd_campaign_npcs: ['campaign_id', 'dnd_campaigns', 'campaign_id'],
    dnd_campaign_players: ['campaign_id', 'dnd_campaigns', 'campaign_id'],
    dnd_campaign_quests: ['campaign_id', 'dnd_campaigns', 'campaign_id'],
    dnd_sessions: ['campaign_id', 'dnd_campaigns', 'campaign_id'],
    dnd_world_state: ['campaign_id', 'dnd_campaigns', 'campaign_id'],
    dnd_character_achievements: ['character_id', 'dnd_characters', 'character_id'],
    dnd_character_quests: ['character_id', 'dnd_characters', 'character_id'],
    dnd_character_spells: ['character_id', 'dnd_characters', 'character_id'],
    dnd_class_resources: ['character_id', 'dnd_characters', 'character_id'],
    dnd_inventory: ['character_id', 'dnd_characters', 'character_id'],
    dnd_spell_slots: ['character_id', 'dnd_characters', 'character_id'],
    dnd_active_conditions: ['character_id', 'dnd_characters', 'character_id'],
    dnd_battles: ['character_id', 'dnd_characters', 'character_id'],
    dnd_party_members: ['party_id', 'dnd_parties', 'party_id'],
    dnd_party_invites: ['party_id', 'dnd_parties', 'party_id'],
});

/** Look like children by their names and are not, with why. */
export const NOT_CHILDREN = Object.freeze({
    cf_update_commits: 'update_id is a row of cf_updates, which belong to no server',
    dnd_character_skills: 'migration 125 makes it, nothing uses it, and the live database does not have it',
    dnd_combat_log: 'migration 125 makes it, nothing uses it, and the live database does not have it',
    dnd_combat_participants: 'migration 125 makes it, nothing uses it, and the live database does not have it',
    dnd_dm_encounters: 'migration 125 makes it, nothing uses it, and the live database does not have it',
    fourthwall_orphan_webhooks: 'webhooks still to be taken off at Fourthwall once the connection is gone',
    stream_bot_youtube_quota: 'belongs to a stream bot profile',
    tokes_session_logs: 'sign-ins on the website; session_id is not a toke session',
    tokes_web_sessions: 'sign-ins on the website; session_id is not a toke session',
});

/** The tables that belong to rows of `parent`. */
export const childrenOf = (parent) => Object.keys(CHILD_TABLES).filter((t) => CHILD_TABLES[t][1] === parent);

/** The rows of `child` whose parent row has `column` = ?, as `FROM ... WHERE ...` with c for the child. */
function ofParents(child, column) {
    const [key, parent, parentKey] = CHILD_TABLES[child];
    return `FROM \`${child}\` c JOIN \`${parent}\` p ON p.\`${parentKey}\` = c.\`${key}\` WHERE p.\`${column}\` = ?`;
}
export const deleteChildrenSql = (child, column = 'guild_id') => `DELETE c ${ofParents(child, column)}`;
export const countChildrenSql = (child, column = 'guild_id') => `SELECT COUNT(*) AS n ${ofParents(child, column)}`;

/** The rows of `child` that belong to the parent rows a condition picks (`where`: fixed SQL on the parent's own columns). */
export function deleteChildrenWhereSql(child, where) {
    const [key, parent, parentKey] = CHILD_TABLES[child];
    return `DELETE FROM \`${child}\` WHERE \`${key}\` IN (SELECT \`${parentKey}\` FROM \`${parent}\` WHERE ${where})`;
}

const singular = (word) => (word.endsWith('ies') ? `${word.slice(0, -3)}y` : word.replace(/s$/, ''));
/** Columns that name a person, a place or an account, not a row of ours. */
const OTHER_IDS = new Set(['user_id', 'guild_id', 'channel_id', 'message_id', 'broadcaster_id']);

/**
 * Tables that belong to a row of a server, as far as their names tell, and are in no list above. A child has no guild_id and no
 * cascading foreign key, begins like the parent (poll_votes, polls) and has a column named after it (poll_id) or like its own key
 * (audit_id). Columns of a table in their order; the first one is its key.
 * @param {{ columns: Record<string, string[]>, cascades: Set<string> }} schema
 */
export function unlistedChildren({ columns, cascades }) {
    const parents = Object.keys(columns).filter((t) => columns[t].includes('guild_id'));
    return Object.keys(columns).filter((t) => {
        if (columns[t].includes('guild_id') || cascades.has(t) || CHILD_TABLES[t] || NOT_CHILDREN[t]) return false;
        const first = singular(t.split('_')[0]);
        return columns[t].some((c) => c.endsWith('_id') && !OTHER_IDS.has(c) && parents.some((p) => {
            const words = p.split('_');
            return singular(words[0]) === first && (columns[p][0] === c || singular(words.at(-1)) === c.split('_').at(-2));
        }));
    }).sort();
}

export default { CHILD_TABLES, NOT_CHILDREN, childrenOf, deleteChildrenSql, deleteChildrenWhereSql, countChildrenSql, unlistedChildren };
