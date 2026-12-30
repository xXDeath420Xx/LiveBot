/**
 * Migration 664: Forms and tickets have two new kinds of question. "Pick One" shows every choice at once, and "Picture or File"
 * lets people send up to ten files, which are posted in the ticket or in the channel the answers go to.
 *
 * ticket_form_questions.question_type gains 'radio' and 'file' (core/form-questions.js, core/form-files.js). Values the column
 * already has stay as they are. Re-runnable.
 */
const NEW = ['radio', 'file'];

export async function up(db) {
    const [[column]] = await db.query("SHOW FULL COLUMNS FROM ticket_form_questions LIKE 'question_type'");
    if (!/^enum\(/i.test(column?.Type ?? '')) return;   // a plain text column takes any type already
    const have = [...column.Type.matchAll(/'([^']*)'/g)].map((m) => m[1]);
    const add = NEW.filter((type) => !have.includes(type));
    if (!add.length) return;
    const values = [...have, ...add].map((type) => `'${type}'`).join(', ');
    await db.query(`ALTER TABLE ticket_form_questions MODIFY question_type ENUM(${values})${column.Collation ? ` COLLATE ${column.Collation}` : ''} NOT NULL DEFAULT 'text'`);
}

/** The new values stay: a question that uses one would lose its type. */
export async function down() {}

export default { up, down };
