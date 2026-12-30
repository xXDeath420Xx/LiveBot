import pool from '../../utils/db.js';

/** A database with the few tables these tools use. */
export function database() {
    const db = { zones: new Map(), reminders: [], language: null, words: [], alertsOn: [], usage: [], reads: [], spoken: new Map() };
    let id = 0;
    const run = async (sql, p = []) => {
        db.reads.push(sql.replace(/\s+/g, ' ').trim());
        if (/DELETE FROM tz_users/.test(sql)) { db.zones.delete(p[0]); return [{}]; }
        if (/FROM tz_users/.test(sql)) return [db.zones.has(p[0]) ? [db.zones.get(p[0])] : []];
        if (/INTO tz_users/.test(sql)) { db.zones.set(p[0], { time_format: '12', private_mode: 0, ...db.zones.get(p[0]), time_zone: p[1] }); return [{}]; }
        if (/UPDATE tz_users SET time_format/.test(sql)) { Object.assign(db.zones.get(p.at(-1)), { time_format: p[0] }, p.length > 2 ? { private_mode: p[1] } : {}); return [{ affectedRows: 1 }]; }
        if (/INTO reminders/.test(sql)) {
            db.reminders.push({ id: ++id, user_id: p[0], guild_id: p[1], channel_id: p[2], message: p[3], remind_at: p[4], is_dm: p[5], recurring_interval: p[6], recurring_count: p[7], occurrences_sent: 0 });
            return [{ insertId: id }];
        }
        if (/DELETE FROM reminders/.test(sql)) {
            const before = db.reminders.length;
            db.reminders = db.reminders.filter(r => !(r.id === p[0] && (p[1] === undefined || r.user_id === p[1])));
            return [{ affectedRows: before - db.reminders.length }];
        }
        if (/UPDATE reminders/.test(sql)) { Object.assign(db.reminders.find(r => r.id === p[3]), { remind_at: p[0], occurrences_sent: p[2] }); return [{}]; }
        if (/FROM reminders WHERE remind_at/.test(sql)) return [db.reminders.filter(r => r.remind_at <= db.now && r.guild_id === '')];
        if (/FROM reminders/.test(sql)) return [db.reminders.filter(r => r.user_id === p[0] && (p[1] === undefined || r.guild_id === p[1])).sort((a, b) => a.remind_at - b.remind_at)];
        if (/INTO translation_user_prefs/.test(sql)) { db.language = p[1]; return [{}]; }
        if (/FROM translation_user_prefs/.test(sql)) return [db.language ? [{ language: db.language, opted_out: 0 }] : []];
        if (/JSON_EXTRACT\(config/.test(sql)) return [db.alertsOn.filter(g => p[1].includes(g)).map(guild_id => ({ guild_id }))];
        if (/FROM guild_feature_config/.test(sql)) return [db.alertsOn.includes(p[0]) ? [{ config: '{"enabled":1}' }] : []];
        if (/INTO word_alerts/.test(sql)) { db.words.push({ id: ++id, guild_id: p[0], user_id: p[1], word: p[2] }); return [{}]; }
        if (/DELETE FROM word_alerts/.test(sql)) { db.words = db.words.filter(r => !(r.user_id === p[0] && p[1].includes(r.id))); return [{}]; }
        if (/FROM word_alerts/.test(sql)) return [db.words.filter(r => r.user_id === p[0] && (!p[1] || r.guild_id === p[1]))];
        if (/INTO voice_reader_user_voices/.test(sql)) { db.spoken.set(p[0], p[1]); return [{}]; }
        if (/^SELECT voice, spoken_name/.test(sql)) return [db.spoken.get(p[0]) ? [{ voice: null, spoken_name: db.spoken.get(p[0]) }] : []];
        if (/INTO command_usage/.test(sql)) { db.usage.push(...p[0]); return [{}]; }
        return [[]];
    };
    const real = [pool.execute, pool.query];
    pool.execute = run; pool.query = run;
    db.close = () => { [pool.execute, pool.query] = real; };
    return db;
}
