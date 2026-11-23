/*
 * Migration 499 (2026-11-22): tables to utf8mb4_unicode_ci, keeping explicit *_bin columns (JSON columns, emoji keys)
 * exactly as they were. DB-free: the column-definition parser on SHOW CREATE TABLE text.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { binColumnDefs, TARGET } from '../migrations/499_utf8mb4_unicode.js';

const CREATE = `CREATE TABLE \`digimon_data\` (
  \`id\` int(11) NOT NULL,
  \`name\` varchar(100) NOT NULL,
  \`attributes\` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (json_valid(\`attributes\`)),
  \`emoji\` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  \`code\` char(8) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`idx_name\` (\`name\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci`;

test('binary-collated columns are put back with their exact definitions; others follow the table', () => {
    const defs = binColumnDefs(CREATE);
    assert.deepEqual(defs.map((d) => d.column), ['attributes', 'emoji', 'code']);
    assert.equal(defs[0].def, '`attributes` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (json_valid(`attributes`))');
    assert.equal(defs[2].def, '`code` char(8) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL');
    assert.equal(TARGET, 'utf8mb4_unicode_ci');
});

test("foreign keys are read back exactly so they can be dropped and re-added around the conversion", async () => {
    const { foreignKeyDefs } = await import("../migrations/499_utf8mb4_unicode.js");
    const sql = "CREATE TABLE `vault_share_links` (\n  `file_id` char(32) NOT NULL,\n  KEY `idx` (`file_id`),\n  CONSTRAINT `fk_vault_links_file` FOREIGN KEY (`file_id`) REFERENCES `vault_files` (`file_id`) ON DELETE CASCADE\n) ENGINE=InnoDB";
    assert.deepEqual(foreignKeyDefs(sql), [{ name: "fk_vault_links_file", def: "CONSTRAINT `fk_vault_links_file` FOREIGN KEY (`file_id`) REFERENCES `vault_files` (`file_id`) ON DELETE CASCADE" }]);
});
