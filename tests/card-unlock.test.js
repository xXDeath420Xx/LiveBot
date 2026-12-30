import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { unlockCard } from '../utils/card-safety.js';

/*
 * A greeting card with a password could not be opened by anybody since the form sends the card's address (slug) and the
 * check looked for the share token only: the right password showed the lock again, without a word.
 */
const PASSWORD = 'cake';
const CARD = { id: 7, slug: 'happy-birthday-maple-abc123', share_token: 'aaaa-bbbb-aaaa', password_hash: crypto.createHash('sha256').update(PASSWORD).digest('hex') };
/** Answers like MySQL: only what the WHERE asks for. */
const db = {
    async execute(sql, params) {
        const byAddress = /slug = \?/.test(sql) && params.includes(CARD.slug);
        const byToken = /share_token = \?/.test(sql) && params.includes(CARD.share_token);
        return [byAddress || byToken ? [{ id: CARD.id, password_hash: CARD.password_hash }] : []];
    },
};

test('the right password opens the card from the address the page uses, and from an old link', async () => {
    for (const address of [CARD.slug, CARD.share_token]) {
        const session = {};
        assert.equal(await unlockCard(db, { address, password: PASSWORD, session }), `/card/${address}`);
        assert.equal(session.card_unlocked_7, true, address);
    }
});

test('a space typed around the password does not matter (it is cut off when the password is set)', async () => {
    const session = {};
    await unlockCard(db, { address: CARD.slug, password: ` ${PASSWORD} `, session });
    assert.equal(session.card_unlocked_7, true);
});

test('a wrong or missing password keeps the lock and says so', async () => {
    for (const password of ['wrong', '', undefined]) {
        const session = {};
        assert.equal(await unlockCard(db, { address: CARD.slug, password, session }), `/card/${CARD.slug}?error=wrong_password`);
        assert.deepEqual(session, {});
    }
});

test('an address without a card opens nothing', async () => {
    const session = {};
    assert.equal(await unlockCard(db, { address: 'nothing/here', password: PASSWORD, session }), '/card/nothing%2Fhere');
    assert.deepEqual(session, {});
});

test('the card page has words for every error the unlock route sends', () => {
    const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    const route = read('dashboard/server.js').split("app.post('/card/:shareToken/unlock'")[1].slice(0, 700);
    const page = read('dashboard/views/birthday-card.ejs');
    for (const [, code] of (route + read('utils/card-safety.js')).matchAll(/\?error=([a-z_]+)/g)) assert.match(page, new RegExp(`${code}:'`), code);
});
