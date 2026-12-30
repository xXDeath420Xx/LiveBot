/*
 * Weather alerts: the direct message to a member whose saved place is in the area, with the last alert there was.
 */
import pool from '../../utils/db.js';
import WeatherManager from '../weather-manager.js';
import { caught } from './capture.js';
import { dayOf } from './when.js';

const EXAMPLE = {
    event: 'Winter Storm Warning', severity: 'Severe', headline: 'Winter Storm Warning until tomorrow evening', areaDesc: 'The county of the saved place',
    instruction: 'If you must travel, keep an extra flashlight, food and water in your vehicle.', link: 'https://www.weather.gov',
};

export default {
    word: 'Next alert',
    async settings({ guild, form }) {
        const [[saved]] = await pool.execute('SELECT enabled FROM weather_config WHERE guild_id = ?', [guild.id]);
        const [[{ n } = { n: 0 }]] = await pool.execute('SELECT COUNT(DISTINCT user_id) AS n FROM user_alert_zones WHERE guild_id = ?', [guild.id]);
        const [[last]] = await pool.execute('SELECT event, severity, headline, areas, description, instruction, expires_at, link FROM weather_alerts ORDER BY id DESC LIMIT 1');
        return { on: form.on('enabled', saved?.enabled), members: Number(n), last: last ?? null };
    },
    next: async (s) => {
        const missing = [...(s.on ? [] : ['switch the alerts on']), ...(s.members ? [] : ['a member saves a place with /weather check setlocation'])];
        return missing.length ? { missing } : `when the National Weather Service warns about a place a member saved, only to that member. ${s.members === 1 ? 'One member has' : `${s.members} members have`} saved one`;
    },
    async build(s, { user, now }) {
        const { event, ...alert } = s.last ? { ...s.last, areaDesc: s.last.areas, expires: s.last.expires_at } : { ...EXAMPLE, expires: new Date(now.getTime() + 86_400_000) };
        const [message] = await caught((channel) => new WeatherManager({ users: { fetch: async () => channel } }).sendAlertNotifications(event, alert, [user.id]));
        return { message, ...(s.last ? { from: `the last alert the bot saw${s.last.expires_at ? `, ${dayOf(s.last.expires_at)}` : ''}` } : { example: 'there was no alert yet' }) };
    },
};
