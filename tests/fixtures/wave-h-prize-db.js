/* An in-memory tokes_giveaway_prize_keys for the Wave H prize tests (the SQL the prize store sends; checked for real in wave-h-db). */
export function prizeDb() {
    const rows = []; let id = 0;
    const q = async (sql, p = []) => {
        const s = sql.replace(/\s+/g, ' ');
        if (/^INSERT INTO/.test(s)) { id += 1; rows.push({ id, channel_id: p[0], pool: p[1], label: p[2], key_enc: p[3], status: 'ready', created_at: new Date() }); return [{ insertId: id, affectedRows: 1 }]; }
        if (/COUNT\(\*\) AS n .* status IN \('ready', 'assigned'\)/.test(s)) return [[{ n: rows.filter((r) => r.channel_id === p[0] && ['ready', 'assigned'].includes(r.status)).length }]];
        if (/COUNT\(\*\) AS n .* pool = \? AND status = 'ready'/.test(s)) return [[{ n: rows.filter((r) => r.channel_id === p[0] && r.pool === p[1] && r.status === 'ready').length }]];
        if (/COUNT\(\*\) AS n .* pool = \?/.test(s)) return [[{ n: rows.filter((r) => r.channel_id === p[0] && r.pool === p[1]).length }]];
        if (/^SELECT id, pool, label, status/.test(s)) return [rows.filter((r) => r.channel_id === p[0] && r.status !== 'void')];
        if (/SET status = 'void'/.test(s)) { const r = rows.find((x) => x.id === p[1] && x.channel_id === p[2] && x.status === 'ready'); if (r) { r.status = 'void'; r.key_enc = null; } return [{ affectedRows: r ? 1 : 0 }]; }
        if (/SET status = 'assigned'/.test(s)) {
            const r = rows.find((x) => x.channel_id === p[7] && x.pool === p[8] && x.status === 'ready');
            if (r) Object.assign(r, { status: 'assigned', giveaway_id: p[0], winner_platform: p[1], winner_user_id: p[2], winner_name: p[3], reveal_hash: p[4], assigned_at: p[5], reveal_until: p[6] });
            return [{ affectedRows: r ? 1 : 0 }];
        }
        if (/^SELECT id FROM .* WHERE reveal_hash = \?/.test(s)) return [[rows.find((r) => r.reveal_hash === p[0])].filter(Boolean)];
        if (/^SELECT id, label, status, winner_platform, winner_name/.test(s)) return [[rows.find((r) => r.reveal_hash === p[0])].filter(Boolean)];
        if (/^SELECT id, label, status, winner_platform, winner_user_id, key_enc/.test(s)) return [[rows.find((r) => r.reveal_hash === p[0])].filter(Boolean)];
        if (/SET status = 'revealed'/.test(s)) { const r = rows.find((x) => x.id === p[1] && x.status === 'assigned'); if (r) { r.status = 'revealed'; r.revealed_at = p[0]; } return [{ affectedRows: r ? 1 : 0 }]; }
        if (/SET status = 'ready', giveaway_id = NULL/.test(s)) { let n = 0; for (const r of rows) if (r.status === 'assigned' && r.reveal_until < p[0]) { Object.assign(r, { status: 'ready', winner_user_id: null, winner_platform: null, reveal_hash: null }); n += 1; } return [{ affectedRows: n }]; }
        if (/SET key_enc = NULL, wiped_at/.test(s)) { let n = 0; for (const r of rows) if (r.status === 'revealed' && r.key_enc && r.revealed_at < p[1]) { r.key_enc = null; r.reveal_hash = null; n += 1; } return [{ affectedRows: n }]; }
        throw new Error(`unexpected SQL: ${s}`);
    };
    return { query: q, rows };
}

