/*
 * A page that asks Discord for one member after the other waits for all of them, and Discord slows it down: the Action log took 40
 * seconds for 50 rows. core/user-resolve.js asks once for everybody (resolvePeople, membersOf, ownersOf). This looks for new loops of
 * the old kind in the dashboard. A single lookup, for who is signed in or for an id somebody typed, is fine.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { askedOneByOne } from './fixtures/one-by-one.js';
import { codeOf, stringsOf } from './fixtures/js-strings.js';

const ROOT = path.join(import.meta.dirname, '..');

test('the check finds a lookup in a loop, in a .map() and through a helper, and leaves the others alone', () => {
    const found = {
        'for (const id of ids) { const m = await guild.members.fetch(id); }': [1],
        'for (const r of rows) {\n  try {\n    if (r.id) who = await client.users.fetch(r.id).catch(() => null);\n  } catch { /* no */ }\n}': [3],
        'for (const id of ids) names.push(await guild.members.fetch(id));': [1],
        'while (left.length) {\n  await guild?.members?.fetch(left.pop());\n}': [2],
        'await Promise.all(ids.map(async (id) => {\n  return guild.members.cache.get(id) || await guild.members.fetch(id);\n}));': [2],
        'const all = ids.map((id) => client.users.fetch(id));': [1],
        'async function row(guild, id) {\n  return guild.members.fetch(id);\n}\nrouter.get("/", async (req, res) => {\n  res.json(await Promise.all(rows.map(async (r) => ({ ...(await row(guild, r.id)) }))));\n});': [5],
        'const who = (id) => client.users.fetch(id);\nfor (const id of ids) {\n  out.push(await who(id));\n}': [3],
        'const who = async (id) => client.users.fetch(id);\nawait Promise.all(ids.map(who));': [2],
    };
    for (const [code, lines] of Object.entries(found)) assert.deepEqual(askedOneByOne(code), lines, code);
    const fine = [
        'router.get("/", async (req, res) => { const me = await guild.members.fetch(req.user.id); });',
        'for (let i = 0; i < ids.length; i += 100) { await guild.members.fetch({ user: ids.slice(i, i + 100) }); }',
        'for (const guild of guilds) { await guild.members.fetch(); }',
        'async function one(guild, id) { return guild.members.fetch(id); }\nconst m = await one(guild, id);\nfor (const x of list) { use(x, m); }',
        '// for (const id of ids) { guild.members.fetch(id) }\nconst s = "ids.map((id) => guild.members.fetch(id))";',
        'const x = await (async () => { return client.users.fetch(id); })();',
    ];
    for (const code of fine) assert.deepEqual(askedOneByOne(code), [], code);
});

test('no page of the dashboard asks for one after the other', () => {
    const files = fs.readdirSync(path.join(ROOT, 'dashboard'), { recursive: true }).map((f) => f.replaceAll('\\', '/'))
        .filter((f) => f.endsWith('.js') && !/(?:^|\/)(?:node_modules|public)\//.test(f));
    assert.ok(files.length > 200, `${files.length} files`);
    const found = files.flatMap((f) => askedOneByOne(fs.readFileSync(path.join(ROOT, 'dashboard', f), 'utf8')).map((line) => `dashboard/${f}:${line}`));
    assert.deepEqual(found, [], 'use resolvePeople or membersOf of core/user-resolve.js');
});

test('the scanner: code without texts keeps its place, and the code inside a template is still code', () => {
    const src = 'const a = `x ${b ? "}" : c(1)} y`; // z\nreturn /[/"]/.test(a);';
    assert.equal(codeOf(src).length, src.length);
    assert.equal(codeOf(src), 'const a = `  ${b ? " " : c(1)}  `;     \nreturn /    /.test(a);');
    assert.deepEqual(stringsOf(src).map((s) => s.text), ['}', 'x \u0000 y']);
});
