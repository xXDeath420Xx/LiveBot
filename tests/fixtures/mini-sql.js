/*
 * A pocket database for tests without one: it runs the plain statements a module sends (SELECT, INSERT, UPDATE and
 * DELETE on one table, with JOINs) against arrays, so a test checks what a query does instead of how it is spelled.
 *
 *   const db = miniDb({ subscriptions: [ {...} ], streamers: [ {...} ] });
 *   db.execute / db.query      like mysql2: [rows] or [{ affectedRows, insertId }]
 *   db.on(/regex/, (sql, params) => rows)   an answer for a query it cannot run (sub-selects, GROUP BY, reports)
 *   db.tables                  the arrays, changed in place
 *
 * WHERE, ON and SET understand AND, OR, NOT, brackets, = <> < > <= >= <=>, IN, IS NULL, LIKE-free comparisons, NOW(),
 * INTERVAL n DAY, IF, COALESCE, LOWER, LEAST and GREATEST. NULL is SQL's: a comparison with it is not true. A SELECT
 * gives whole rows (every joined column), whatever columns were asked for, and `IF(...) AS name` or `COALESCE(...) AS name`
 * besides; it knows DISTINCT, ORDER BY one column and LIMIT n. `ids: { table: 'column' }` numbers new rows; `keys: { table: ['a', 'b'] }` is a unique key, for INSERT
 * IGNORE and INSERT ... ON DUPLICATE KEY UPDATE; `defaults: { table: {...} }` is what the columns have when left out.
 * Anything else throws.
 */
const cmp = (f) => (a, b) => (a == null || b == null ? false : f(val(a), val(b)));
const val = (x) => (x instanceof Date ? x.getTime() : typeof x === 'boolean' ? Number(x) : x);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const num = (a, b) => (isNaN(a) || isNaN(b) ? [String(a), String(b)] : [Number(a), Number(b)]);

function helpers(now) {
    return {
        _eq: cmp(same), _ne: cmp((a, b) => !same(a, b)), _nse: (a, b) => (a == null || b == null ? a == b : same(val(a), val(b))),
        _lt: cmp((a, b) => { const [x, y] = num(a, b); return x < y; }), _gt: cmp((a, b) => { const [x, y] = num(a, b); return x > y; }),
        _le: cmp((a, b) => { const [x, y] = num(a, b); return x <= y; }), _ge: cmp((a, b) => { const [x, y] = num(a, b); return x >= y; }),
        _in: (a, list) => a != null && list.flat().some((b) => b != null && same(val(a), val(b))),
        NOW: () => now(), _ago: (d) => new Date(now().getTime() - d * 86_400_000),
        IF: (c, a, b) => (c ? a : b), COALESCE: (...a) => a.find((x) => x != null) ?? null, NULLIF: (a, b) => (a != null && b != null && same(val(a), val(b)) ? null : a), LOWER: (s) => (s == null ? null : String(s).toLowerCase()),
        LEAST: (...a) => Math.min(...a), GREATEST: (...a) => Math.max(...a), NULL: null, TRUE: 1, FALSE: 0,
    };
}

/** One SQL expression as JavaScript. Values are kept apart ("\u0001n\u0001") so nothing inside a string is rewritten. */
function toJs(expr) {
    const texts = [];
    let s = ` ${expr} `.replace(/'((?:[^'\\]|\\.|'')*)'/g, (_, t) => `\u0001${texts.push(t.replace(/''/g, "'")) - 1}\u0001`);
    s = s.replace(/`/g, '').replace(/\bNOW\(\) - INTERVAL (\S+) DAY/gi, '_ago($1)').replace(/\bNOW\(\) \+ INTERVAL (\S+) DAY/gi, '_ago(-$1)').replace(/ COLLATE \w+/gi, '');
    const atom = String.raw`(?:[\w.]+\([^()]*\)|[\w.]+(?:\[\d+\])?|\u0001\d+\u0001)`;
    s = s.replace(new RegExp(`(${atom}) NOT IN \\(([^()]*)\\)`, 'gi'), '($1 != null && !_in($1, [$2]))')
        .replace(new RegExp(`(${atom}) IN \\(([^()]*)\\)`, 'gi'), '_in($1, [$2])')
        .replace(new RegExp(`(${atom}) IS NOT NULL`, 'gi'), '($1 != null)')
        .replace(new RegExp(`(${atom}) IS NULL`, 'gi'), '($1 == null)');
    s = s.replace(new RegExp(`(${atom}) <=> (${atom})`, 'g'), '_nse($1, $2)');
    for (const [op, f] of [['<>', '_ne'], ['<=', '_le'], ['>=', '_ge'], ['<', '_lt'], ['>', '_gt'], ['=', '_eq']]) {
        s = s.replace(new RegExp(`(${atom}) (?<![!=])${op}(?!=) (${atom})`, 'g'), `${f}($1, $2)`);
    }
    s = s.replace(/\bAND\b/gi, '&&').replace(/\bOR\b/gi, '||').replace(/\bNOT\b/gi, '!');
    return s.replace(/\u0001(\d+)\u0001/g, (_, i) => JSON.stringify(texts[i]));
}

function splitTop(s) {
    const out = [];
    let depth = 0, quoted = false, cur = '';
    for (const ch of s) {
        if (ch === "'") quoted = !quoted;
        if (!quoted && ch === '(') depth++;
        if (!quoted && ch === ')') depth--;
        if (ch === ',' && !depth && !quoted) { out.push(cur.trim()); cur = ''; } else cur += ch;
    }
    out.push(cur.trim());
    return out;
}

export function miniDb(tables, { now = () => new Date(), ids = {}, keys = {}, defaults = {} } = {}) {
    const fns = helpers(now);
    const answers = [];
    const log = [];
    let nextId = 1000;

    const evaluate = (expr, env) => {
        try { return new Function('env', `with (env) { return (${toJs(expr)}); }`)(env); }
        catch (e) { throw new Error(`mini-sql cannot run: ${expr}\n${toJs(expr)}\n${e.message}`); }
    };
    // A column some row of the table has is NULL in a row that leaves it out; a column no row has is a mistake.
    const full = (name, row) => Object.assign(Object.fromEntries(tables[name].flatMap(Object.keys).map((c) => [c, null])), row);
    const envOf = (sets, p) => {
        const env = { ...fns, p };
        const rows = sets.map(({ name, alias, row }) => ({ name, alias, row: full(name, row) }));
        for (const { row } of [...rows].reverse()) Object.assign(env, row);
        for (const { name, alias, row } of rows) { env[name] = row; if (alias) env[alias] = row; }
        return env;
    };
    const rowsOf = (from, p) => {
        const m = from.match(/^(\w+)(?: (?:AS )?(?!LEFT\b|INNER\b|JOIN\b)(\w+))?(.*)$/i);
        const table = (name) => { if (!tables[name]) throw new Error(`mini-sql: no table ${name}`); return tables[name]; };
        let sets = table(m[1]).map((row) => [{ name: m[1], alias: m[2], row }]);
        for (const j of m[3].matchAll(/ (LEFT |INNER )?JOIN (\w+)(?: (?:AS )?(?!ON\b)(\w+))? ON (.+?)(?= LEFT JOIN | INNER JOIN | JOIN |$)/gi)) {
            sets = sets.flatMap((set) => {
                const hits = table(j[2]).filter((row) => evaluate(j[4], envOf([...set, { name: j[2], alias: j[3], row }], p)));
                if (!hits.length && /LEFT/i.test(j[1] || '')) return [[...set, { name: j[2], alias: j[3], row: {} }]];
                return hits.map((row) => [...set, { name: j[2], alias: j[3], row }]);
            });
        }
        return sets;
    };

    const run = async (sqlIn, params = []) => {
        const sql = String(sqlIn).replace(/--[^\n]*\n/g, ' ').replace(/\/\*.*?\*\//gs, ' ').replace(/`/g, '').replace(/\s+/g, ' ').trim()
            .replace(/([\w)])(<=>|<>|<=|>=|=)(?=[?\w('])/g, '$1 $2 ');
        log.push({ sql, params });
        for (const [re, fn] of answers) if (re.test(sql)) { const r = await fn(sql, params); return Array.isArray(r) ? [r] : [r ?? {}]; }
        let i = 0;
        const text = sql.replace(/\?/g, () => `p[${i++}]`);
        let m;
        if ((m = text.match(/^INSERT (?:IGNORE )?INTO (\w+) \(([^)]*)\) VALUES \((.*?)\)(?: ON DUPLICATE KEY UPDATE (.+))?$/i))) {
            const cols = m[2].split(',').map((c) => c.trim());
            const values = splitTop(m[3]);
            const row = { ...defaults[m[1]], ...Object.fromEntries(cols.map((c, k) => [c, evaluate(values[k], { ...fns, p: params })])) };
            const there = keys[m[1]] && (tables[m[1]] || []).find((r) => keys[m[1]].every((c) => same(r[c], row[c])));
            if (there && !m[4]) {
                if (/^INSERT IGNORE/i.test(text)) return [{ insertId: 0, affectedRows: 0 }];
                throw Object.assign(new Error(`Duplicate entry in ${m[1]}`), { code: 'ER_DUP_ENTRY' });
            }
            if (there) {
                for (const part of splitTop(m[4])) {
                    const [, col, right] = part.match(/^(\w+) = (.+)$/);
                    there[col] = evaluate(right.replace(/\bVALUES\((\w+)\)/gi, '_new.$1'), { ...envOf([{ name: m[1], row: there }], params), _new: row });
                }
                return [{ insertId: 0, affectedRows: 2 }];
            }
            const insertId = nextId++;
            if (ids[m[1]]) row[ids[m[1]]] ??= insertId;
            (tables[m[1]] ||= []).push(row);
            return [{ insertId, affectedRows: 1 }];
        }
        if ((m = text.match(/^SELECT (?:DISTINCT )?(.+?) FROM (.+?)(?: WHERE (.+?))?(?: ORDER BY ([^)]+?))?(?: LIMIT (\S+))?$/i)) && !/\(\s*SELECT/i.test(text)) {
            const sets = rowsOf(m[2], params).filter((set) => !m[3] || evaluate(m[3], envOf(set, params)));
            const worked = splitTop(m[1]).map((c) => /^((?:IF|COALESCE|NULLIF)\(.+\)) AS (\w+)$/i.exec(c.trim())).filter(Boolean);
            let rows = sets.map((set) => Object.assign({}, ...[...set].reverse().map((x) => x.row), Object.fromEntries(worked.map(([, expr, as]) => [as, evaluate(expr, envOf(set, params))]))));
            const [, by, down] = /^(?:\w+\.)?(\w+)( DESC)?$/i.exec(m[4] || '') || [];
            if (by) rows.sort((a, b) => (val(a[by] ?? null) > val(b[by] ?? null) ? 1 : val(a[by] ?? null) < val(b[by] ?? null) ? -1 : 0) * (down ? -1 : 1));
            if (/^SELECT DISTINCT/i.test(text)) {
                const key = (r) => JSON.stringify(m[1].split(',').map((c) => r[c.trim().split('.').pop()] ?? null));
                rows = rows.filter((r, k) => rows.findIndex((x) => key(x) === key(r)) === k);
            }
            if (/^\d+$/.test(m[5] || '')) rows = rows.slice(0, Number(m[5]));
            return [/^COUNT\(\*\)/i.test(m[1]) ? [{ [m[1].match(/AS (\w+)/i)?.[1] || 'n']: rows.length }] : rows];
        }
        if ((m = text.match(/^UPDATE (.+?) SET (.+?)(?: WHERE (.+))?$/i))) {
            const sets = rowsOf(m[1], params).filter((set) => !m[3] || evaluate(m[3], envOf(set, params)));
            for (const set of sets) {
                for (const part of splitTop(m[2])) {
                    const [, left, right] = part.match(/^([\w.]+) = (.+)$/);
                    const [col, alias] = left.split('.').reverse();
                    const target = (alias ? set.find((x) => x.alias === alias || x.name === alias) : set[0]).row;
                    target[col] = evaluate(right, envOf(set, params));
                }
            }
            return [{ affectedRows: sets.length, changedRows: sets.length }];
        }
        if ((m = text.match(/^DELETE (?:\w+ )?FROM (.+?)(?: WHERE (.+))?$/i))) {
            const sets = rowsOf(m[1], params).filter((set) => !m[2] || evaluate(m[2], envOf(set, params)));
            const gone = new Set(sets.map((set) => set[0].row));
            const list = tables[sets[0]?.[0].name];
            if (list) list.splice(0, list.length, ...list.filter((row) => !gone.has(row)));
            return [{ affectedRows: gone.size }];
        }
        throw new Error(`mini-sql cannot run: ${sql}`);
    };
    return {
        tables, log, execute: run, query: run,
        on(re, fn) { answers.unshift([re, fn]); return this; },
        getConnection: async () => ({ execute: run, query: run, release() {}, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {} }),
    };
}
