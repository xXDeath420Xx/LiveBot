import test from 'node:test';
import assert from 'node:assert/strict';
import { isRealEdit } from '../events/messageUpdate.js';

// Non-edit updates (unfurls, pins, re-signed attachment URLs) go through the write buffer; only real edits are
// written at once for message_revisions.
test('an unfurl on a never-edited message is not an edit', () => {
    assert.equal(isRealEdit({ partial: false, editedTimestamp: null }, { editedTimestamp: null }), false);
});

test('a pin or unfurl on a message edited earlier keeps the same edit timestamp: not an edit', () => {
    assert.equal(isRealEdit({ partial: false, editedTimestamp: 1000 }, { editedTimestamp: 1000 }), false);
});

test('a new edit timestamp is a real edit', () => {
    assert.equal(isRealEdit({ partial: false, editedTimestamp: null }, { editedTimestamp: 2000 }), true);
    assert.equal(isRealEdit({ partial: false, editedTimestamp: 1000 }, { editedTimestamp: 2000 }), true);
});

test('when the old copy is unknown (partial or missing), an edited message is treated as an edit', () => {
    assert.equal(isRealEdit({ partial: true, editedTimestamp: null }, { editedTimestamp: 2000 }), true);
    assert.equal(isRealEdit(null, { editedTimestamp: 2000 }), true);
    assert.equal(isRealEdit(null, null), false);
});
