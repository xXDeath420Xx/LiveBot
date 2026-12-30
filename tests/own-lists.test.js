import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { G, HELPER, MANAGER, OWNER, close, db, world } from './fixtures/moderation-world.js';
import { openPage, viaApp } from './fixtures/page-dom.js';
import pool from '../utils/db.js';
import { changeLogMiddleware } from '../core/dashboard-changes.js';

/*
 * Two lists that only a command could change are on their pages (audit of 29 December 2026, MOD-19): the server's own message patterns on
 * AutoMod, and the short forms for reasons on Moderation (their command is not even in every server).
 */
let patterns = [], stats = new Map(), reasons = [];
const rest = pool.execute;
pool.execute = pool.query = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT COUNT\(\*\) AS count FROM automod_patterns/.test(q)) return [[{ count: patterns.length }], []];
    if (/^SELECT id FROM automod_patterns WHERE guild_id = \? AND target/.test(q)) return [patterns.filter((p) => p.pattern_type === params[1] && p.pattern === params[2]), []];
    if (/^SELECT id FROM automod_patterns WHERE id = \?/.test(q)) return [patterns.filter((p) => p.id === params[0]), []];
    if (/^SELECT p\.id/.test(q)) return [patterns.map((p) => ({ ...p, true_positives: 0, false_positives: 0, ...stats.get(p.id) })), []];
    if (/^INSERT INTO automod_patterns/.test(q)) { patterns.push({ id: patterns.length + 1, guild_id: params[0], pattern_type: params[1], pattern: params[2], action: params[3], reason: params[4], enabled: 1, disabled_reason: null }); return [{ insertId: patterns.length }, []]; }
    if (/^UPDATE automod_patterns SET enabled/.test(q)) { const p = patterns.find((x) => x.id === params[2]); if (p) Object.assign(p, { enabled: params[0], disabled_reason: params[1] }); return [{ affectedRows: p ? 1 : 0 }, []]; }
    if (/^DELETE FROM automod_patterns/.test(q)) { const n = patterns.length; patterns = patterns.filter((p) => p.id !== params[0]); return [{ affectedRows: n - patterns.length }, []]; }
    if (/^INSERT INTO spam_patterns_stats/.test(q)) { const s = stats.get(params[1]); stats.set(params[1], { true_positives: Math.max(0, (s?.true_positives ?? 0) - 1), false_positives: (s?.false_positives ?? 0) + 1 }); return [{}, []]; }
    if (/^SELECT alias, full_reason/.test(q)) return [reasons, []];
    if (/^INSERT INTO moderation_reason_aliases/.test(q)) { reasons = reasons.filter((r) => r.alias !== params[1]).concat({ alias: params[1], full_reason: params[2], uses: 0, last_used_at: null }); return [{}, []]; }
    if (/^DELETE FROM moderation_reason_aliases/.test(q)) { const n = reasons.length; reasons = reasons.filter((r) => r.alias !== params[1]); return [{ affectedRows: n - reasons.length }, []]; }
    return rest(sql, params);
};
let w = world();
const app = express();
app.use(express.json(), (req, _res, next) => { req.guildObject = w.guild; req.user = { id: req.get('x-as') || OWNER, username: 'session-name' }; next(); });
app.use(changeLogMiddleware());
app.use('/api/guilds/:guildId/message-patterns', (await import('../dashboard/routes/api/features/message-patterns.js')).default);
app.use('/api/guilds/:guildId/mod-reasons', (await import('../dashboard/routes/api/features/mod-reasons.js')).default);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(async () => { server.closeAllConnections?.(); server.close(); await close(); });
const origin = `http://127.0.0.1:${server.address().port}`;
const ask = async (method, path, body, as = OWNER) => { const r = await viaApp(origin, as)(method, `/api/guilds/${G}${path}`, body && JSON.stringify(body)); return [r.status, r.body]; };
const fresh = () => { w = world(); patterns = []; stats = new Map(); reasons = []; };
const settle = () => new Promise((r) => setTimeout(r, 40));

test('patterns: added, switched, counted as wrong, removed, and what cannot be stored is said', async () => {
    fresh();
    assert.deepEqual(await ask('POST', '/message-patterns/', { type: 'domain', pattern: 'https://www.Example.com/x', action: 'warn', reason: ' No shops ' }), [200, { message: 'Pattern #1 counts for new messages from now on.' }]);
    assert.deepEqual([patterns[0].pattern, patterns[0].action, patterns[0].reason], ['example.com', 'warn', 'No shops']);
    for (const [body, error] of [
        [{ type: 'contains', pattern: 'ab' }, /at least 3 characters/], [{ type: 'regex', pattern: '(a+)+' }, /can freeze the bot/], [{ type: 'regex', pattern: 'a*' }, /match every message/],
        [{ type: 'x', pattern: 'abc' }, /Unknown pattern type/], [{ type: 'contains', pattern: 'abc', action: 'explode' }, /Unknown action/], [{ type: 'domain', pattern: 'example.com' }, /already exists as #1/],
    ]) { const [status, d] = await ask('POST', '/message-patterns/', body); assert.equal(status, 400); assert.match(d.error, error); assert.doesNotMatch(d.error, /`/); }
    stats.set(1, { true_positives: 4, false_positives: 0 });
    assert.equal((await ask('POST', '/message-patterns/1/mistake'))[0], 200);
    assert.equal((await ask('POST', '/message-patterns/1/switch', { on: false }))[0], 200);
    assert.deepEqual((await ask('GET', '/message-patterns/'))[1].patterns, [{ id: 1, type: 'domain', pattern: 'example.com', action: 'warn', reason: 'No shops', on: false, why: 'Switched off by session-name', right: 3, wrong: 1, last: null }]);
    assert.equal((await ask('POST', '/message-patterns/', { type: 'contains', pattern: 'abc' }, HELPER))[0], 403);
    assert.equal((await ask('DELETE', '/message-patterns/1', null, HELPER))[0], 403);
    assert.equal((await ask('DELETE', '/message-patterns/1', null, MANAGER))[0], 200);
    assert.deepEqual(await ask('DELETE', '/message-patterns/1'), [404, { error: 'That pattern is gone already. Load the page again.' }]);
    await settle();
    assert.deepEqual(db.changes.map((c) => c.summary), ['Added message pattern #1 (domain): example.com', 'Counted a mistake of message pattern #1', 'Switched message pattern #1 off', 'Removed message pattern #1']);
});

test('the AutoMod page: add a pattern, switch it off, remove it', async () => {
    fresh();
    const p = await openPage('_own-patterns', { locals: { guild: { id: G } }, answer: viaApp(origin, OWNER) });
    assert.match(p.text('cfk-pattern-rows'), /No patterns of your own yet/);
    p.$('cfk-pattern-text').value = '<b>free nitro</b>';
    p.$('cfk-pattern-action').value = 'mute';
    await p.submit(p.$('cfk-pattern-form'));
    assert.deepEqual([patterns[0].pattern_type, patterns[0].pattern, patterns[0].action], ['contains', '<b>free nitro</b>', 'mute']);
    assert.match(p.text('cfk-pattern-rows'), /^Contains "<b>free nitro<\/b>"Pattern 1 · deleted, and a timeout of 10 minutes · 0 catchesSwitch offRemove$/);
    assert.match(p.text('cfk-pattern-form'), /Pattern #1 counts for new messages/);
    stats.set(1, { true_positives: 1, false_positives: 0 });
    await p.press('Switch off', '#cfk-pattern-rows');
    assert.match(p.text('cfk-pattern-rows'), /^Contains ".+"Off.+1 catch · Switched off by session-nameSwitch onWrong catchRemove$/);
    await p.press('Wrong catch', '#cfk-pattern-rows');
    assert.match(p.text('cfk-pattern-rows'), /0 catches, 1 by mistake/);
    await p.press('Remove', '#cfk-pattern-rows');
    assert.match(p.text('cfk-pattern-rows'), /No patterns of your own yet/);
    p.$('cfk-pattern-type').value = 'domain';
    p.$('cfk-pattern-type').dispatchEvent(new p.window.Event('change'));
    assert.match(p.text('cfk-pattern-text-hint'), /every address under it/);
    assert.deepEqual(p.unnamed(), []);
});

test('short reasons: on the page and for a moderation action', async () => {
    fresh();
    const p = await openPage('_short-reasons', { locals: { guild: { id: G } }, answer: viaApp(origin, OWNER) });
    await p.submit(p.$('cfk-reason-form'));
    assert.match(p.text('cfk-reason-form'), /Alias cannot be empty/);
    p.$('cfk-reason-alias').value = 'Spoil'; p.$('cfk-reason-text').value = 'Spoilers outside #spoilers (rule 4)';
    await p.submit(p.$('cfk-reason-form'));
    assert.deepEqual(reasons.map((r) => [r.alias, r.full_reason]), [['spoil', 'Spoilers outside #spoilers (rule 4)']]);
    assert.match(p.text('cfk-reason-rows'), /^spoilNot used yetSpoilers outside #spoilers \(rule 4\)EditRemove$/);
    reasons[0].uses = 1;
    await p.press('Edit', '#cfk-reason-rows');
    assert.deepEqual([p.$('cfk-reason-alias').value, p.$('cfk-reason-text').value], ['spoil', 'Spoilers outside #spoilers (rule 4)']);
    p.$('cfk-reason-text').value = 'Spoilers';
    await p.submit(p.$('cfk-reason-form'));
    assert.deepEqual(reasons.map((r) => r.full_reason), ['Spoilers'], 'the same short form, another text');
    await p.press('Remove', '#cfk-reason-rows');
    assert.equal(reasons.length, 0);
    assert.deepEqual(p.unnamed(), []);
    assert.equal((await ask('PUT', '/mod-reasons/', { alias: 'x', reason: 'y' }, HELPER))[0], 403);
    assert.match((await ask('PUT', '/mod-reasons/', { alias: 'a b!', reason: 'y' }))[1].error, /only contain letters/);
    assert.equal((await ask('DELETE', '/mod-reasons/nope'))[0], 404);
    await settle();
    assert.equal(db.changes[0].summary, 'The short reason "spoil" says: Spoilers outside #spoilers (rule 4)');
});
