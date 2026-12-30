import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { parseCharacterPDF, convertToRPGCharacter, classNote } from '../utils/pdf-character-parser.js';
const { PDFDocument, PDFName, PDFHexString } = createRequire(import.meta.url)('pdf-lib');

/*
 * A D&D Beyond sheet with two classes was imported with the first one and its levels only, without a word. The sheets here
 * are made in the test: a page whose boxes carry a name and a value, as D&D Beyond writes them.
 */
async function sheet(classLine) {
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    const box = (name, value) => doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Widget', T: PDFHexString.fromText(name), V: PDFHexString.fromText(value) }));
    page.node.set(PDFName.of('Annots'), doc.context.obj([box('CharacterName', 'Tester'), box('CLASS  LEVEL', classLine), box('STR', '16')]));
    return parseCharacterPDF(Buffer.from(await doc.save()));
}

test('levels are added up, the class with the most levels is played, and the player is told', async () => {
    for (const [line, used, level] of [['Fighter 3 / Wizard 2', 'fighter', 5], ['Fighter 1 / Wizard 9', 'wizard', 10], ['Rogue 2 / Bard 2 / Cleric 2', 'rogue', 6]]) {
        const parsed = await sheet(line);
        assert.deepEqual([parsed.class, parsed.level], [used, level], line);
        const row = convertToRPGCharacter(parsed);
        assert.deepEqual([row.class, row.level], [used, level]);
        assert.equal(JSON.parse(row.multiclass).map((c) => `${c.class} ${c.level}`).join(' / '), line.toLowerCase());
        assert.ok(classNote(parsed).includes(line) && classNote(parsed).includes(`level ${level}`), classNote(parsed));
    }
});

test('one class stays as it was, without a note', async () => {
    const parsed = await sheet('Wizard 7');
    assert.deepEqual([parsed.class, parsed.level, classNote(parsed), convertToRPGCharacter(parsed).multiclass], ['wizard', 7, null, null]);
});

test('a class the game does not have is not turned into a fighter in silence', async () => {
    const parsed = await sheet('Blood Hunter 5');
    assert.deepEqual([parsed.class, parsed.level], ['fighter', 5]);
    assert.equal(classNote(parsed), 'This game has no Blood Hunter, so Fighter was used.');
    const both = await sheet('Blood Hunter 5 / Monk 1');
    assert.deepEqual([both.class, both.level], ['monk', 6]);
});
