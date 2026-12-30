/*
 * THIRD_PARTY_NOTICES.md names what others made and CertiFried ships: every npm package a project asks for, and every font, icon,
 * sound, model, library and picture in the repository (scripts/publish/third-party-list.mjs). After a change:
 *   node scripts/publish/third-party-notices.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { HOSTED_SERVICE, IN_REPOSITORY, NOT_PUBLISHED, OUR_OWN, OWN_VOICE } from '../scripts/publish/third-party-list.mjs';
import { checkFiles, directDependencies, handWrittenPart, projects, repositoryFiles } from '../scripts/publish/third-party-notices.mjs';

const root = path.join(import.meta.dirname, '..');
const notices = fs.readFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8');
const files = repositoryFiles(root);

/** The packages an npm section names. Versions are not compared: an update of a package known already needs no new notice. */
function named(title) {
    const from = notices.indexOf(`\n### ${title}\n`);
    assert.ok(from > 0, `a section "${title}"`);
    const section = notices.slice(from + 5, notices.indexOf('\n### ', from + 5) < 0 ? undefined : notices.indexOf('\n### ', from + 5));
    return new Set([...section.matchAll(/^\| (\S+) \| /gm)].map((m) => m[1]));
}

test('every package a project asks for is in the notices', () => {
    const list = projects(root, files);
    assert.ok(list.length >= 8 && list[0].dir === '.', `${list.length} projects`);
    const missing = list.flatMap(({ dir, title }) => { const have = named(title); return directDependencies(root, dir).filter((d) => !have.has(d)).map((d) => `${dir}: ${d}`); });
    assert.deepEqual(missing, [], 'run node scripts/publish/third-party-notices.mjs');
    for (const dir of NOT_PUBLISHED) assert.ok(!list.some((p) => p.dir === dir), `${dir} is not published`);
});

test('the tables are those of the list', () => {
    assert.ok(handWrittenPart(notices) === notices.slice(0, notices.indexOf('<!-- generated:start -->')), 'run node scripts/publish/third-party-notices.mjs');
    for (const e of [...IN_REPOSITORY, ...OWN_VOICE, ...HOSTED_SERVICE]) {
        for (const k of ['origin', 'licence', 'notes']) assert.ok(e[k]?.trim(), `${e.what || e.files[0]}: ${k}`);
        assert.ok(!/\n/.test(e.origin + e.licence + e.notes), 'one line per cell');
    }
    for (const e of OUR_OWN) assert.ok(e.why.length > 10, e.files[0]);
});

test('every font, icon, sound, model, library and picture in the repository is explained, and nothing that is gone', () => {
    const { uncovered, unused } = checkFiles(files);
    assert.deepEqual(uncovered, [], 'say in scripts/publish/third-party-list.mjs whose these are and under which licence (or that we made them)');
    assert.deepEqual(unused, [], 'take these out of scripts/publish/third-party-list.mjs');
});

test('the check: a new font without an entry, an entry without files', () => {
    const list = [{ files: ['fonts/*.woff2', 'gone/**'] }, { files: ['private/*.dll'], published: false }];
    assert.deepEqual(checkFiles(['fonts/a.woff2', 'fonts/deep/b.woff2', 'sounds/horn.mp3', 'lib/x.min.js', 'app/vendor/y.js', 'core/a.js'], list),
        { uncovered: ['fonts/deep/b.woff2', 'sounds/horn.mp3', 'lib/x.min.js', 'app/vendor/y.js'], unused: ['gone/**'] });
});
