/*
 * A few tables in memory that answer the plain SQL our managers send, with what matters when two commands arrive together:
 * transactions that can be rolled back, and rows that stay locked for others until commit (SELECT ... FOR UPDATE, UPDATE, DELETE,
 * INSERT), with a deadlock error when two wait for each other. Every statement takes a turn of the event loop first, so calls
 * started together really interleave. No MySQL, no files.
 *
 *   const db = miniSql({ user_economy: { auto: 'id', unique: [['guild_id', 'user_id']], defaults: { wallet: 0 }, rows: [{...}] } });
 *   pool.execute = db.execute; pool.query = db.execute; pool.getConnection = db.getConnection;
 *   db.rows('user_economy')      copies of the committed rows
 *   db.on(/GROUP BY/, (params) => rows)   answers for statements it does not understand
 *   db.log                       every statement that writes, in order
 *
 * Understood: SELECT (columns, COUNT/SUM/MAX over all rows, [LEFT] JOIN ... ON, WHERE, ORDER BY, LIMIT, FOR UPDATE), INSERT [IGNORE]
 * ... [ON DUPLICATE KEY UPDATE], UPDATE, DELETE, with + - * / comparisons AND OR NOT IN IS NULL, CASE WHEN, and the functions in FN.
 */
const FN = {
    NOW: () => new Date(), CURRENT_TIMESTAMP: () => new Date(), UNIX_TIMESTAMP: (d) => (d ? Math.floor(new Date(d).getTime() / 1000) : null), CURDATE: () => new Date().toISOString().slice(0, 10),
    GREATEST: (...a) => (a.includes(null) ? null : Math.max(...a.map(Number))), LEAST: (...a) => (a.includes(null) ? null : Math.min(...a.map(Number))),
    DATE_FORMAT: (d, f) => (d ? f.replace('%Y-%m-%d', new Date(d).toISOString().slice(0, 10)) : null),
    COALESCE: (...a) => a.find((x) => x !== null && x !== undefined) ?? null, IFNULL: (a, b) => a ?? b,
    IF: (c, a, b) => (truthy(c) ? a : b), ABS: (a) => Math.abs(a), FLOOR: (a) => Math.floor(a), ROUND: (a) => Math.round(a), RAND: () => Math.random(), CONCAT: (...a) => a.join(''),
};
const truthy = (v) => v !== null && v !== undefined && Number(v) !== 0;
const cmp = (a, b) => { const x = a instanceof Date ? a.getTime() : a, y = b instanceof Date ? b.getTime() : b; if (typeof x === 'number' || typeof y === 'number') return Number(x) - Number(y); return x < y ? -1 : x > y ? 1 : 0; };

const TOKEN = /\s*(?:(\d+(?:\.\d+)?)|'((?:[^'\\]|\\.|'')*)'|"((?:[^"\\]|\\.)*)"|(`?[A-Za-z_][\w$]*`?(?:\.(?:`?[A-Za-z_][\w$]*`?|\*))?)|(<=>|<=|>=|<>|!=|[=<>+\-*/(),?]))/y;
function tokens(sql) {
    const out = [];
    TOKEN.lastIndex = 0;
    while (TOKEN.lastIndex < sql.length) {
        const at = TOKEN.lastIndex;
        const m = TOKEN.exec(sql);
        if (!m) { if (/^\s*;?\s*$/.test(sql.slice(at))) break; throw new Error(`mini-mysql: cannot read "${sql.slice(at, at + 40)}"`); }
        if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]) });
        else if (m[2] !== undefined || m[3] !== undefined) out.push({ t: 'str', v: (m[2] ?? m[3]).replace(/''/g, "'").replace(/\\(.)/g, '$1') });
        else if (m[4] !== undefined) out.push({ t: 'id', v: m[4].replace(/`/g, '') });
        else out.push({ t: 'op', v: m[5] });
    }
    return out;
}

/** Recursive descent over a token list; `p` counts the ? it meets, in order. */
class Parser {
    constructor(toks) { this.toks = toks; this.i = 0; this.q = 0; }
    peek(...words) { return words.every((w, k) => { const x = this.toks[this.i + k]; return x && x.t !== 'str' && String(x.v).toUpperCase() === w; }); }
    take(...words) { if (!this.peek(...words)) return false; this.i += words.length; return true; }
    need(...words) { if (!this.take(...words)) throw new Error(`mini-mysql: expected ${words.join(' ')} near ${this.toks.slice(this.i, this.i + 6).map((x) => x.v).join(' ')}`); }
    ident() { const x = this.toks[this.i++]; if (x?.t !== 'id') throw new Error(`mini-mysql: expected a name, got ${x?.v}`); return x.v; }
    list(one) { const out = [one()]; while (this.take(',')) out.push(one()); return out; }
    expr() { let a = this.and(); while (this.take('OR')) { const l = a, r = this.and(); a = (c) => (truthy(l(c)) || truthy(r(c)) ? 1 : 0); } return a; }
    and() { let a = this.not(); while (this.take('AND')) { const l = a, r = this.not(); a = (c) => (truthy(l(c)) && truthy(r(c)) ? 1 : 0); } return a; }
    not() { if (this.take('NOT')) { const a = this.not(); return (c) => (truthy(a(c)) ? 0 : 1); } return this.compare(); }
    compare() {
        const a = this.sum();
        if (this.take('IS', 'NOT', 'NULL')) return (c) => (a(c) ?? null) !== null ? 1 : 0;
        if (this.take('IS', 'NULL')) return (c) => (a(c) ?? null) === null ? 1 : 0;
        const neg = this.take('NOT');
        if (this.take('IN')) { this.need('('); const l = this.list(() => this.expr()); this.need(')'); return (c) => (l.some((x) => cmp(a(c), x(c)) === 0) !== neg ? 1 : 0); }
        const op = ['<=>', '=', '!=', '<>', '<=', '>=', '<', '>'].find((o) => this.take(o));
        if (!op) return a;
        const b = this.sum();
        return (c) => {
            const x = a(c) ?? null, y = b(c) ?? null;
            if (x === null || y === null) return op === '<=>' ? Number(x === y) : null;
            const d = cmp(x, y);
            return ({ '<=>': d === 0, '=': d === 0, '!=': d !== 0, '<>': d !== 0, '<=': d <= 0, '>=': d >= 0, '<': d < 0, '>': d > 0 })[op] ? 1 : 0;
        };
    }
    sum() {
        let a = this.product();
        for (;;) {
            const op = this.take('+') ? 1 : this.take('-') ? -1 : 0;
            if (!op) return a;
            const l = a;
            if (this.take('INTERVAL')) {
                const n = this.atom(), ms = { SECOND: 1e3, MINUTE: 6e4, HOUR: 36e5, DAY: 864e5 }[this.ident().toUpperCase()];
                a = (c) => new Date(new Date(l(c)).getTime() + op * Number(n(c)) * ms);
                continue;
            }
            const r = this.product();
            a = (c) => { const x = l(c), y = r(c); return x === null || y === null ? null : Number(x) + op * Number(y); };
        }
    }
    product() { let a = this.atom(); for (;;) { const op = this.take('*') ? '*' : this.take('/') ? '/' : null; if (!op) return a; const l = a, r = this.atom(); a = (c) => (op === '*' ? Number(l(c)) * Number(r(c)) : Number(l(c)) / Number(r(c))); } }
    atom() {
        if (this.take('(')) { const a = this.expr(); this.need(')'); return a; }
        if (this.take('-')) { const a = this.atom(); return (c) => -a(c); }
        if (this.take('?')) { const n = this.q++; return (c) => { if (n >= c.params.length || c.params[n] === undefined) throw new Error(`mini-mysql: parameter ${n + 1} is missing or undefined`); return c.params[n]; }; }
        const x = this.toks[this.i++];
        if (!x) throw new Error('mini-mysql: unexpected end');
        if (x.t === 'num' || x.t === 'str') return () => x.v;
        if (x.t !== 'id') throw new Error(`mini-mysql: unexpected ${x.v}`);
        const up = x.v.toUpperCase();
        if (up === 'NULL') return () => null;
        if (up === 'TRUE') return () => 1;
        if (up === 'FALSE') return () => 0;
        if (up === 'CASE') {
            const cases = [];
            while (this.take('WHEN')) { const when = this.expr(); this.need('THEN'); cases.push([when, this.expr()]); }
            const other = this.take('ELSE') ? this.expr() : () => null;
            this.need('END');
            return (c) => (cases.find(([when]) => truthy(when(c)))?.[1] ?? other)(c);
        }
        if (this.take('(')) {
            if (['COUNT', 'SUM', 'MAX', 'MIN'].includes(up)) {
                const star = this.take('*'); const a = star ? null : this.expr(); this.need(')');
                return Object.assign((c) => {
                    const v = c.group.map((g) => (star ? 1 : a({ ...c, row: g }))).filter((y) => y !== null && y !== undefined);
                    return up === 'COUNT' ? v.length : !v.length ? null : up === 'SUM' ? String(v.reduce((s, y) => s + Number(y), 0)) : v.reduce((m, y) => ((up === 'MAX' ? cmp(y, m) > 0 : cmp(y, m) < 0) ? y : m));
                }, { aggregate: true });
            }
            if (up === 'VALUES') { const col = this.ident(); this.need(')'); return (c) => c.incoming[col]; }
            const args = this.take(')') ? [] : this.list(() => this.expr());
            if (args.length) this.need(')');
            if (!FN[up]) throw new Error(`mini-mysql: unknown function ${up}`);
            return (c) => FN[up](...args.map((a) => a(c)));
        }
        const [t, col] = x.v.includes('.') ? x.v.split('.') : [null, x.v];
        return Object.assign((c) => {
            if (t) { if (!c.row[t]) throw new Error(`mini-mysql: unknown table ${t}`); return c.row[t][col] ?? null; }
            for (const r of Object.values(c.row)) if (r && col in r) return r[col] ?? null;
            return null;
        }, { column: col, table: t });
    }
}

const wait = () => new Promise((r) => setImmediate(r));

export function miniSql(spec) {
    const tables = {};
    for (const [name, t] of Object.entries(spec)) tables[name] = { auto: t.auto || null, unique: t.unique || [], defaults: t.defaults || {}, next: 1, recs: [] };
    const handlers = [];
    const log = [];
    let conns = 0;

    // A record: `now` is what the transaction that holds it sees, `done` the committed row (null: not there).
    const add = (t, row, owner = null) => {
        const full = { ...tables[t].defaults, ...row };
        if (tables[t].auto && !full[tables[t].auto]) full[tables[t].auto] = tables[t].next;
        if (tables[t].auto) tables[t].next = Math.max(tables[t].next, Number(full[tables[t].auto]) + 1);
        const rec = { now: full, done: owner ? null : { ...full }, owner, waiting: [] };
        tables[t].recs.push(rec);
        return rec;
    };
    for (const [name, t] of Object.entries(spec)) for (const r of t.rows || []) add(name, r);

    const seenBy = (rec, me) => (rec.owner === me ? rec.now : rec.done);
    async function lock(rec, me) {
        while (rec.owner && rec.owner !== me) {
            // Two that wait for each other: InnoDB refuses one of them at once.
            for (let o = rec.owner, seen = new Set(); o && !seen.has(o); o = o.waits?.owner) {
                if (o === me) throw Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), { code: 'ER_LOCK_DEADLOCK' });
                seen.add(o);
            }
            me.waits = rec;
            await new Promise((r) => rec.waiting.push(r));
            me.waits = null;
        }
        if (rec.owner === me) return;
        rec.owner = me; rec.now = rec.done ? { ...rec.done } : null; me.held.add(rec);
    }
    function release(me, keep) {
        for (const rec of me.held) {
            if (keep) rec.done = rec.now ? { ...rec.now } : null;
            rec.now = rec.done ? { ...rec.done } : null; rec.owner = null;
            for (const r of rec.waiting.splice(0)) r();
        }
        me.held.clear();
        for (const t of Object.values(tables)) t.recs = t.recs.filter((r) => r.owner || r.done);
    }
    // The versions of a row a write has to reckon with: the one it sees and, when somebody else holds the row, what they are making of it.
    const versions = (rec, me) => (rec.owner && rec.owner !== me ? [rec.now, rec.done] : [seenBy(rec, me)]).filter(Boolean);
    const keysOf = (t) => [...tables[t].unique, ...(tables[t].auto ? [[tables[t].auto]] : [])];
    const clash = (t, row, me) => tables[t].recs.find((rec) => versions(rec, me).some((v) => keysOf(t).some((u) => u.every((c) => row[c] !== null && row[c] !== undefined && cmp(v[c], row[c]) === 0))));

    async function statement(sql, params, me) {
        const q = new Parser(tokens(sql));
        const ctx = (row, extra) => ({ params, row, ...extra });
        if (q.take('SELECT')) {
            const cols = q.list(() => {
                if (q.take('*')) return { all: true };
                const x = q.toks[q.i];
                if (x?.t === 'id' && x.v.endsWith('.*')) { q.i++; return { all: x.v.slice(0, -2) }; }
                const e = q.expr(); q.take('AS');
                const name = q.toks[q.i]?.t === 'id' && !q.peek('FROM') ? q.ident() : e.column;
                return { e, name };
            });
            q.need('FROM');
            const ref = () => { const t = q.ident(); if (!tables[t]) throw new Error(`mini-mysql: no table ${t}`); q.take('AS'); const a = q.toks[q.i]?.t === 'id' && !['WHERE', 'JOIN', 'LEFT', 'INNER', 'ON', 'ORDER', 'LIMIT', 'FOR'].some((w) => q.peek(w)) ? q.ident() : t; return { t, a }; };
            const from = ref(); const joins = [];
            for (;;) { const left = q.take('LEFT'); q.take('INNER'); if (!q.take('JOIN')) break; const j = ref(); q.need('ON'); joins.push({ ...j, left, on: q.expr() }); }
            const where = q.take('WHERE') ? q.expr() : null;
            const order = q.take('ORDER', 'BY') ? q.list(() => { const e = q.expr(); const desc = q.take('DESC'); q.take('ASC'); return { e, desc }; }) : [];
            const limit = q.take('LIMIT') ? q.expr() : null;
            const locks = q.take('FOR', 'UPDATE');
            if (q.i < q.toks.length) throw new Error(`mini-mysql: did not expect ${q.toks[q.i].v}`);
            const find = () => {
                let found = tables[from.t].recs.map((rec) => ({ recs: [rec], row: { [from.a]: seenBy(rec, me) } })).filter((f) => f.row[from.a]);
                for (const j of joins) {
                    found = found.flatMap((f) => {
                        const hits = tables[j.t].recs.filter((rec) => seenBy(rec, me)).map((rec) => ({ recs: f.recs, row: { ...f.row, [j.a]: seenBy(rec, me) } })).filter((n) => truthy(j.on(ctx(n.row))));
                        return hits.length || !j.left ? hits : [{ recs: f.recs, row: { ...f.row, [j.a]: {} } }];
                    });
                }
                return where ? found.filter((f) => truthy(where(ctx(f.row)))) : found;
            };
            let found = find();
            if (locks) { for (const f of found) for (const rec of f.recs) await lock(rec, me); found = find(); }
            for (const o of [...order].reverse()) found.sort((a, b) => { const x = o.e(ctx(a.row)) ?? null, y = o.e(ctx(b.row)) ?? null; const d = x === null ? (y === null ? 0 : -1) : y === null ? 1 : cmp(x, y); return o.desc ? -d : d; });
            if (cols.some((c) => c.e?.aggregate)) return [[Object.fromEntries(cols.map((c, i) => [c.name || `c${i}`, c.e({ params, row: found[0]?.row || {}, group: found.map((f) => f.row) })]))]];
            if (limit) found = found.slice(0, Number(limit(ctx({}))));
            return [found.map((f) => {
                const out = {};
                for (const c of cols) { if (c.all) { for (const [a, r] of Object.entries(f.row)) if (c.all === true || c.all === a) Object.assign(out, r); } else out[c.name] = c.e(ctx(f.row)); }
                return out;
            })];
        }
        log.push(sql.replace(/\s+/g, ' ').trim());
        const assignments = () => q.list(() => { const col = q.ident().split('.').pop(); q.need('='); return [col, q.expr()]; });
        if (q.take('INSERT')) {
            const ignore = q.take('IGNORE'); q.need('INTO'); const t = q.ident(); if (!tables[t]) throw new Error(`mini-mysql: no table ${t}`);
            q.need('('); const names = q.list(() => q.ident()); q.need(')'); q.need('VALUES');
            const lines = q.list(() => { q.need('('); const v = q.list(() => q.expr()); q.need(')'); return v; });
            const dup = q.take('ON', 'DUPLICATE', 'KEY', 'UPDATE') ? assignments() : null;
            let affected = 0, id = 0;
            for (const v of lines) {
                const row = Object.fromEntries(names.map((n, i) => [n, v[i](ctx({}))]));
                const full = { ...tables[t].defaults, ...row };
                const other = clash(t, full, me);
                if (other) {
                    await lock(other, me);
                    if (other.now) {
                        if (ignore) continue;
                        if (!dup) throw Object.assign(new Error(`Duplicate entry for ${t}`), { code: 'ER_DUP_ENTRY' });
                        const cur = { ...other.now };
                        for (const [c, e] of dup) other.now[c] = e(ctx({ [t]: other.now }, { incoming: full }));
                        affected += JSON.stringify(cur) === JSON.stringify(other.now) ? 0 : 2; id = other.now[tables[t].auto] ?? 0;
                        continue;
                    }
                }
                const rec = add(t, row, me); me.held.add(rec); affected++; id = rec.now[tables[t].auto] ?? 0;
            }
            return [{ affectedRows: affected, insertId: id }];
        }
        const update = q.take('UPDATE');
        if (!update) q.need('DELETE', 'FROM');
        const t = q.ident(); if (!tables[t]) throw new Error(`mini-mysql: no table ${t}`);
        const alias = q.toks[q.i]?.t === 'id' && !q.peek('SET') && !q.peek('WHERE') ? q.ident() : t;
        let set = null;
        if (update) { q.need('SET'); set = assignments(); }
        const where = q.take('WHERE') ? q.expr() : null;
        const limit = q.take('LIMIT') ? q.expr() : null;
        if (q.i < q.toks.length) throw new Error(`mini-mysql: did not expect ${q.toks[q.i].v}`);
        let n = 0;
        for (const rec of [...tables[t].recs]) {
            if (limit && n >= Number(limit(ctx({})))) break;
            // Like InnoDB: wait for whoever holds the row, then judge it on its newest committed version.
            if (!versions(rec, me).some((v) => !where || truthy(where(ctx({ [alias]: v }))))) continue;
            await lock(rec, me);
            if (!rec.now || (where && !truthy(where(ctx({ [alias]: rec.now }))))) continue;
            n++;
            if (update) for (const [c, e] of set) rec.now[c] = e(ctx({ [alias]: rec.now }));   // left to right, as MySQL does
            else rec.now = null;
        }
        return [{ affectedRows: n, insertId: 0 }];
    }

    const answer = (sql, params) => handlers.find(([re]) => re.test(sql.replace(/\s+/g, ' ')))?.[1](params, sql);
    const execute = async (sql, params = []) => {
        await wait();
        const h = answer(sql, params);
        if (h !== undefined) return [h];
        const me = { held: new Set(), id: ++conns };
        try { const r = await statement(sql, params, me); release(me, true); return r; } catch (e) { release(me, false); throw e; }
    };
    async function getConnection() {
        await wait();
        const me = { held: new Set(), id: ++conns };
        let open = false;
        const run = async (sql, params = []) => {
            await wait();
            const h = answer(sql, params);
            if (h !== undefined) return [h];
            const r = await statement(sql, params, me);
            if (!open) release(me, true);
            return r;
        };
        return {
            execute: run, query: run,
            async beginTransaction() { await wait(); open = true; },
            async commit() { await wait(); release(me, true); open = false; },
            async rollback() { await wait(); release(me, false); open = false; },
            release() { release(me, false); },
        };
    }
    return {
        execute, query: execute, getConnection, log,
        on(re, fn) { handlers.push([re, fn]); },
        rows: (t) => tables[t].recs.filter((r) => r.done).map((r) => ({ ...r.done })),
        insert: (t, row) => ({ ...add(t, row).done }),
    };
}

/** The coin game's tables with their real defaults; pass rows or more tables. */
export function coinTables({ wallets = [], config = {}, more = {} } = {}) {
    return {
        user_economy: {
            auto: 'id', unique: [['guild_id', 'user_id']], rows: wallets,
            defaults: { wallet: 0, bank: 0, bank_capacity: 10000, total_earned: 0, total_spent: 0, last_daily: null, last_weekly: null, last_work: null, last_crime: null, last_rob: null, work_streak: 0, daily_streak: 0 },
        },
        economy_config: { unique: [['guild_id']], rows: config ? [{ guild_id: '100000000000000001', enabled: 1, currency_name: 'coins', currency_emoji: '$', starting_balance: 1000, daily_amount: 500, weekly_amount: 3500, work_min_amount: 100, work_max_amount: 100, work_cooldown: 3600, crime_min_amount: 200, crime_max_amount: 200, crime_success_rate: '0.60', crime_fine_multiplier: '0.50', rob_min_amount: 500, rob_max_amount: 500, rob_success_rate: '0.40', rob_fine_amount: 1000, allow_gifting: 1, allow_trading: 1, max_bank_capacity: null, ...config }] : [] },
        economy_transactions: { auto: 'id', defaults: { description: null, related_user_id: null, related_item_id: null } },
        user_privacy_settings: {},
        ...more,
    };
}
