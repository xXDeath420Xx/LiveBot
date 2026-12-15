// CAH (H-854): the built-in "CertiFried Base Set" deck holds adult cards but was marked safe (nsfw = 0), so it was
// listed as a safe deck and could be dealt in games with NSFW off. Mark it NSFW.
//
//   cah_decks.nsfw = 1  WHERE source = 'builtin' AND name = 'CertiFried Base Set'
//
// Found by source and name, never by id (it is id 1 on production, not necessarily elsewhere). No card is changed
// or deleted, and no other deck is touched. core/cah-deck-importer.js seedBuiltinDeck adds it as NSFW on a fresh
// install and never changes an existing deck, so a boot does not mark it safe again. A lobby without the NSFW option
// that already picked it drops it when the game starts (core/cah-manager.js _dropNsfwDecksIfSafe).
//
// Safe to re-run: up() only changes a row that is still marked safe. down() marks it safe again.
const WHERE = `source = 'builtin' AND name = ?`;
const NAME = 'CertiFried Base Set';

export async function up(db) {
  await db.execute(`UPDATE cah_decks SET nsfw = 1 WHERE ${WHERE} AND nsfw = 0`, [NAME]);
}

export async function down(db) {
  await db.execute(`UPDATE cah_decks SET nsfw = 0 WHERE ${WHERE} AND nsfw = 1`, [NAME]);
}

export default { up, down };
