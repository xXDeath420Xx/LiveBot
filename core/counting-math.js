/**
 * Counting: safe arithmetic for number messages ("1+1", "2*2", "(1+2)*3", "2^3").
 *
 * No eval, no Function: a small recursive-descent parser over a fixed character set. Precedence is
 * the usual one (PEMDAS):
 *
 *   expr    := term   (('+' | '-') term)*
 *   term    := unary  (('*' | '/') unary)*
 *   unary   := ('-' | '+') unary | power
 *   power   := primary ('^' unary)?          right-associative, so 2^3^2 = 2^9 and -2^2 = -4
 *   primary := integer | '(' expr ')'
 *
 * `**` means the same as `^`; the symbols × ÷ − are accepted as * / -.
 *
 * Arithmetic is exact: every value is a fraction of BigInts, so 1/3*3 is exactly 1 and 7/2 is never
 * rounded to a whole number. Only a result that is a whole number is a count. The work is capped
 * (message length, tokens, nesting, and the size of any intermediate value), so a hostile message such
 * as 9^9^9^9 is rejected immediately instead of being computed.
 *
 * evaluateCountExpression() returns the integer, or null for anything else: not an expression, bad
 * syntax, divide by zero, not a whole number, negative, or too big to be a count. Null means "treat the
 * message as ordinary chat", so a date like 12-25 or a stray "3 + a" never counts as a mistake.
 */

export const MAX_EXPRESSION_LENGTH = 64;
const MAX_TOKENS = 40;
const MAX_DEPTH = 12;
const MAX_BITS = 256;       // intermediate numerators / denominators
const MAX_EXPONENT = 64;

// Characters an expression may contain at all. Anything else is chat.
const ALLOWED = /^[0-9+\-*/^()\s×÷−]+$/;

function bits(n) {
    return (n < 0n ? -n : n).toString(2).length;
}

function gcd(a, b) {
    a = a < 0n ? -a : a;
    b = b < 0n ? -b : b;
    while (b) [a, b] = [b, a % b];
    return a;
}

class Reject extends Error {}

function frac(n, d = 1n) {
    if (d === 0n) throw new Reject('division by zero');
    if (d < 0n) { n = -n; d = -d; }
    const g = gcd(n, d) || 1n;
    n /= g; d /= g;
    if (bits(n) > MAX_BITS || bits(d) > MAX_BITS) throw new Reject('too large');
    return { n, d };
}

function tokenize(text) {
    const tokens = [];
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (ch >= '0' && ch <= '9') {
            let j = i;
            while (j < text.length && text[j] >= '0' && text[j] <= '9') j++;
            tokens.push({ t: 'num', v: BigInt(text.slice(i, j)) });
            i = j;
        } else if (ch === '*' && text[i + 1] === '*') {
            tokens.push({ t: '^' });
            i += 2;
        } else if (ch === '×') { tokens.push({ t: '*' }); i++; }
        else if (ch === '÷') { tokens.push({ t: '/' }); i++; }
        else if (ch === '−') { tokens.push({ t: '-' }); i++; }
        else { tokens.push({ t: ch }); i++; }   // + - * / ^ ( )
        if (tokens.length > MAX_TOKENS) throw new Reject('too long');
    }
    return tokens;
}

function parse(tokens) {
    let pos = 0;
    const peek = () => tokens[pos]?.t;

    function expr(depth) {
        let left = term(depth);
        while (peek() === '+' || peek() === '-') {
            const op = tokens[pos++].t;
            const right = term(depth);
            left = op === '+'
                ? frac(left.n * right.d + right.n * left.d, left.d * right.d)
                : frac(left.n * right.d - right.n * left.d, left.d * right.d);
        }
        return left;
    }

    function term(depth) {
        let left = unary(depth);
        while (peek() === '*' || peek() === '/') {
            const op = tokens[pos++].t;
            const right = unary(depth);
            left = op === '*'
                ? frac(left.n * right.n, left.d * right.d)
                : frac(left.n * right.d, left.d * right.n);
        }
        return left;
    }

    function unary(depth) {
        if (peek() === '-') { pos++; const v = unary(depth + 1); return frac(-v.n, v.d); }
        if (peek() === '+') { pos++; return unary(depth + 1); }
        return power(depth);
    }

    function power(depth) {
        const base = primary(depth);
        if (peek() !== '^') return base;
        pos++;
        const exp = unary(depth + 1);
        if (exp.d !== 1n) throw new Reject('fractional exponent');
        if (exp.n > BigInt(MAX_EXPONENT) || exp.n < -BigInt(MAX_EXPONENT)) throw new Reject('exponent too large');
        const e = Number(exp.n < 0n ? -exp.n : exp.n);
        // Check the size before computing it, so nothing huge is ever built.
        if (Math.max(bits(base.n), bits(base.d)) * e > MAX_BITS) throw new Reject('too large');
        const n = base.n ** BigInt(e);
        const d = base.d ** BigInt(e);
        return exp.n < 0n ? frac(d, n) : frac(n, d);
    }

    function primary(depth) {
        if (depth > MAX_DEPTH) throw new Reject('too deep');
        const tok = tokens[pos];
        if (!tok) throw new Reject('unexpected end');
        if (tok.t === 'num') { pos++; return frac(tok.v); }
        if (tok.t === '(') {
            pos++;
            const v = expr(depth + 1);
            if (peek() !== ')') throw new Reject('missing )');
            pos++;
            return v;
        }
        throw new Reject('unexpected token');
    }

    const value = expr(0);
    if (pos !== tokens.length) throw new Reject('trailing input');
    return value;
}

/** Does the text look like arithmetic at all (digits plus at least one operator or bracket)? */
export function looksLikeExpression(text) {
    const s = String(text ?? '').trim();
    if (!s || s.length > MAX_EXPRESSION_LENGTH) return false;
    if (!ALLOWED.test(s)) return false;
    if (!/[0-9]/.test(s)) return false;
    return /[+\-*/^()×÷−]/.test(s);
}

/**
 * The whole number a message evaluates to, or null (see the file header). A plain number such as "7"
 * is not handled here; the counting handler already treats those as counts.
 */
export function evaluateCountExpression(text) {
    if (!looksLikeExpression(text)) return null;
    try {
        const v = parse(tokenize(String(text).trim()));
        if (v.d !== 1n || v.n < 0n || v.n > BigInt(Number.MAX_SAFE_INTEGER)) return null;
        return Number(v.n);
    } catch (e) {
        if (e instanceof Reject) return null;
        throw e;
    }
}
